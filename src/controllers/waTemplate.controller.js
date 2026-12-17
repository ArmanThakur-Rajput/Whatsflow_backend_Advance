/**
 * WhatsApp templates: create in the app -> submitted to Meta for approval -> status tracked
 * (webhook + manual sync). The AI automatically uses the newest APPROVED template per purpose.
 */
const asyncHandler = require('../utils/asyncHandler');
const WaTemplate = require('../models/WaTemplate.model');
const MetaConnection = require('../models/MetaConnection.model');
const wa = require('../ai/whatsapp');
const { PURPOSES, SYSTEM_PURPOSES, varCount } = require('../ai/templatePurposes');
const { allTenantUsers, notifyUsers } = require('../ai/notify');

const NAME_RE = /^[a-z0-9_]{1,200}$/;
const LANG_RE = /^[a-z]{2}(_[A-Z]{2})?$/;
const LIVE = ['PENDING', 'APPROVED', 'PAUSED', 'FLAGGED'];   // statuses that "occupy" a purpose
// an old template with the wrong number of buttons (e.g. button-less visit_ready) does not count
const fits = (t, p) => (PURPOSES[p] ? t.buttons.length === PURPOSES[p].buttons : true);

async function connOrFail(req, res) {
  const conn = await MetaConnection.findOne({ tenantId: req.user.tenantId, status: 'connected' }).select('+accessToken');
  if (!conn) { res.status(400).json({ message: 'Connect WhatsApp first (Connectors screen).' }); return null; }
  return conn;
}

const metaStatus = (s) => ({ APPROVED: 'APPROVED', REINSTATED: 'APPROVED', PENDING: 'PENDING', IN_APPEAL: 'PENDING', REJECTED: 'REJECTED', PAUSED: 'PAUSED', DISABLED: 'DISABLED', FLAGGED: 'FLAGGED' }[String(s).toUpperCase()] || 'PENDING');

/** Returns an error string or null. */
function validate({ purpose, name, body, buttons, examples, language }) {
  if (!NAME_RE.test(name || '')) return 'Name may only contain lowercase letters, numbers and underscores.';
  if (!LANG_RE.test(language || '')) return 'Invalid language code (e.g. hi, en, en_US).';
  const text = String(body || '').trim();
  if (text.length < 10 || text.length > 1024) return 'Body must be 10–1024 characters.';
  const nums = [...text.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
  const n = nums.length ? Math.max(...nums) : 0;
  for (let i = 1; i <= n; i++) if (!nums.includes(i)) return 'Variables must be numbered in order: {{1}}, {{2}}, {{3}}…';
  if (/^\s*\{\{/.test(text) || /\}\}\s*[.!?।]?\s*$/.test(text)) return 'Body cannot start or end with a variable — add some words around it.';
  if (/\{\{\d+\}\}\s*\{\{\d+\}\}/.test(text)) return 'Two variables cannot be side by side.';
  if (n > 0 && (examples || []).filter((e) => String(e).trim()).length < n) return `Provide a sample value for each of the ${n} variables.`;
  if ((buttons || []).length > 3) return 'At most 3 quick-reply buttons.';
  if ((buttons || []).some((b) => !String(b).trim() || String(b).length > 25)) return 'Button text must be 1–25 characters.';
  const spec = PURPOSES[purpose];
  if (spec) {
    if (n !== spec.legend.length) return `This purpose needs exactly ${spec.legend.length} variables: ${spec.legend.map((l, i) => `{{${i + 1}}}=${l}`).join(', ')}.`;
    if ((buttons || []).length !== spec.buttons) return spec.buttons ? `This purpose needs exactly ${spec.buttons} quick-reply buttons (Yes / No).` : 'This purpose does not use buttons.';
  }
  return null;
}

async function submitToMeta(conn, t) {
  const components = [{ type: 'BODY', text: t.body, ...(varCount(t.body) ? { example: { body_text: [t.examples.slice(0, varCount(t.body))] } } : {}) }];
  if (t.buttons.length) components.push({ type: 'BUTTONS', buttons: t.buttons.map((text) => ({ type: 'QUICK_REPLY', text })) });
  return wa.graph(`/${conn.wabaId}/message_templates`, {
    method: 'POST', token: conn.accessToken,
    body: { name: t.name, language: t.language, category: t.category, components },
  });
}

async function createOne(conn, tenantId, data) {
  const doc = {
    tenantId, purpose: data.purpose || 'custom', name: String(data.name).trim(), language: String(data.language || 'hi').trim(),
    category: data.purpose && PURPOSES[data.purpose] ? 'UTILITY' : (data.category === 'MARKETING' ? 'MARKETING' : 'UTILITY'),
    body: String(data.body).trim(), buttons: (data.buttons || []).map((b) => String(b).trim()),
    examples: (data.examples || []).map((e) => String(e).trim()),
  };
  const err = validate(doc);
  if (err) { const e = new Error(err); e.status = 400; throw e; }
  if (await WaTemplate.exists({ tenantId, name: doc.name, language: doc.language })) {
    const e = new Error(`A template named "${doc.name}" (${doc.language}) already exists. Use another name.`); e.status = 409; throw e;
  }
  let meta;
  try { meta = await submitToMeta(conn, doc); }
  catch (m) { const e = new Error(`Meta rejected the request: ${m.message}`); e.status = 400; throw e; }
  return WaTemplate.create({ ...doc, metaId: String(meta.id || ''), status: metaStatus(meta.status), category: meta.category || doc.category, lastSyncedAt: new Date() });
}

/** Pull statuses from Meta and import templates that were created outside the app. */
async function syncFromMeta(conn, tenantId) {
  const remote = [];
  let path = `/${conn.wabaId}/message_templates?fields=id,name,status,category,language,components,rejected_reason&limit=100`;
  for (let i = 0; i < 5 && path; i++) {
    const r = await wa.graph(path, { token: conn.accessToken });
    remote.push(...(r.data || []));
    const next = r.paging?.next;
    path = next ? next.replace(/^https:\/\/graph\.facebook\.com\/[^/]+/, '') : null;
  }
  const seen = new Set();
  for (const r of remote) {
    const bodyC = (r.components || []).find((c) => c.type === 'BODY');
    const btns = ((r.components || []).find((c) => c.type === 'BUTTONS')?.buttons || []).filter((b) => b.type === 'QUICK_REPLY').map((b) => b.text);
    const set = { metaId: String(r.id), status: metaStatus(r.status), category: r.category, rejectedReason: r.status === 'REJECTED' ? (r.rejected_reason && r.rejected_reason !== 'NONE' ? r.rejected_reason : 'Rejected by Meta') : '', lastSyncedAt: new Date() };
    const found = await WaTemplate.findOneAndUpdate({ tenantId, name: r.name, language: r.language }, { $set: set });
    seen.add(`${r.name}|${r.language}`);
    if (!found && bodyC?.text) {
      await WaTemplate.create({ tenantId, purpose: 'custom', name: r.name, language: r.language, body: bodyC.text, buttons: btns, ...set }).catch(() => {});
    }
  }
  // Present locally with a metaId but gone on Meta -> deleted there
  const local = await WaTemplate.find({ tenantId, metaId: { $ne: '' }, status: { $ne: 'DELETED' } });
  for (const t of local) if (!seen.has(`${t.name}|${t.language}`)) { t.status = 'DELETED'; await t.save(); }
}

// ── GET /api/admin/wa-templates?sync=1 ──────────────────────────────────────
exports.list = asyncHandler(async (req, res) => {
  const tenantId = req.user.tenantId;
  const conn = await MetaConnection.findOne({ tenantId, status: 'connected' }).select('+accessToken');
  let syncError = '';
  if (conn && req.query.sync === '1') {
    try { await syncFromMeta(conn, tenantId); } catch (e) { syncError = e.message; }
  }
  const templates = await WaTemplate.find({ tenantId, status: { $ne: 'DELETED' } }).sort({ createdAt: -1 }).lean();
  const missing = SYSTEM_PURPOSES.filter((p) => !templates.some((t) => t.purpose === p && ['PENDING', 'APPROVED'].includes(t.status) && fits(t, p)));
  const inUse = {};
  for (const p of SYSTEM_PURPOSES) inUse[p] = templates.find((t) => t.purpose === p && t.status === 'APPROVED' && fits(t, p))?._id || null;
  res.json({ connected: !!conn, templates, purposes: PURPOSES, missing, inUse, syncError });
});

// ── POST /api/admin/wa-templates ────────────────────────────────────────────
exports.create = asyncHandler(async (req, res) => {
  const conn = await connOrFail(req, res); if (!conn) return;
  try {
    const t = await createOne(conn, req.user.tenantId, req.body || {});
    res.status(201).json(t);
  } catch (e) { res.status(e.status || 500).json({ message: e.message }); }
});

// ── POST /api/admin/wa-templates/defaults — create all missing standard templates ──
exports.createDefaults = asyncHandler(async (req, res) => {
  const conn = await connOrFail(req, res); if (!conn) return;
  const tenantId = req.user.tenantId;
  const existing = await WaTemplate.find({ tenantId, status: { $ne: 'DELETED' } }).lean();
  const results = [];
  for (const p of SYSTEM_PURPOSES) {
    if (existing.some((t) => t.purpose === p && LIVE.includes(t.status) && fits(t, p))) { results.push({ purpose: p, skipped: true }); continue; }
    const spec = PURPOSES[p];
    let name = spec.name, v = 1;
    while (existing.some((t) => t.name === name && t.language === 'hi') || await WaTemplate.exists({ tenantId, name, language: 'hi' })) name = `${spec.name}_v${++v}`;
    try {
      await createOne(conn, tenantId, { purpose: p, name, language: 'hi', body: spec.body, examples: spec.examples, buttons: spec.buttonTexts || [] });
      results.push({ purpose: p, ok: true, name });
    } catch (e) { results.push({ purpose: p, ok: false, error: e.message }); }
  }
  res.json({ results });
});

// ── PATCH /api/admin/wa-templates/:id  { purpose } — use an approved template for an AI message ──
exports.setPurpose = asyncHandler(async (req, res) => {
  const t = await WaTemplate.findOne({ _id: req.params.id, tenantId: req.user.tenantId });
  if (!t) return res.status(404).json({ message: 'Template not found' });
  const purpose = String(req.body.purpose || '');
  if (!['custom', ...SYSTEM_PURPOSES].includes(purpose)) return res.status(400).json({ message: 'Invalid purpose' });
  const err = purpose === 'custom' ? null : validate({ purpose, name: t.name, language: t.language, body: t.body, buttons: t.buttons, examples: t.examples.length ? t.examples : Array(varCount(t.body)).fill('x') });
  if (err) return res.status(400).json({ message: err });
  t.purpose = purpose; await t.save();
  res.json(t);
});

// ── DELETE /api/admin/wa-templates/:id ──────────────────────────────────────
exports.remove = asyncHandler(async (req, res) => {
  const t = await WaTemplate.findOne({ _id: req.params.id, tenantId: req.user.tenantId });
  if (!t) return res.status(404).json({ message: 'Template not found' });
  const conn = await MetaConnection.findOne({ tenantId: req.user.tenantId, status: 'connected' }).select('+accessToken');
  if (conn && t.metaId) {
    try {
      await wa.graph(`/${conn.wabaId}/message_templates?hsm_id=${encodeURIComponent(t.metaId)}&name=${encodeURIComponent(t.name)}`, { method: 'DELETE', token: conn.accessToken });
    } catch (e) {
      if (!/does not exist|not found|invalid/i.test(e.message)) return res.status(400).json({ message: `Meta: ${e.message}` });
    }
  }
  await t.deleteOne();
  res.json({ message: 'Template deleted' });
});

/** Webhook: message_template_status_update. Called from meta.controller.receive. */
exports.applyStatusUpdate = async (tenantId, v) => {
  try {
    const status = metaStatus(v.event);
    const reason = status === 'REJECTED' ? (v.reason && v.reason !== 'NONE' ? v.reason : 'Rejected by Meta') : '';
    const t = await WaTemplate.findOneAndUpdate(
      { tenantId, $or: [{ metaId: String(v.message_template_id || '') }, { name: v.message_template_name, language: v.message_template_language }] },
      { $set: { status, rejectedReason: reason, lastSyncedAt: new Date() } }, { new: true },
    );
    if (!t || !['APPROVED', 'REJECTED', 'PAUSED', 'DISABLED'].includes(status)) return;
    const icon = status === 'APPROVED' ? '✅' : '⚠️';
    await notifyUsers(tenantId, (await allTenantUsers(tenantId)).filter((u) => u.role === 'admin'), {
      title: `${icon} WhatsApp template ${status.toLowerCase()}`,
      body: `"${t.name}" ${status === 'REJECTED' ? `rejected: ${reason}` : `is now ${status.toLowerCase()}`}`,
      data: { type: 'wa_template' }, type: status === 'APPROVED' ? 'success' : 'warning',
    });
  } catch (e) { console.error('[waTemplate] status update failed:', e.message); }
};
