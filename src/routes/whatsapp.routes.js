const router = require('express').Router();
const crypto = require('crypto');
const auth = require('../middleware/auth');
const adminOnly = require('../middleware/adminOnly');
const run = require('../utils/asyncHandler');
const push = require('../utils/sendPushNotification');
const { startOfDay, endOfDay } = require('../utils/dateRange');
const Lead = require('../models/Lead.model');
const User = require('../models/User.model');
const multer = require('multer');
const { Config, Contact, Message, Event, Broadcast } = require('../models/WhatsApp.model');
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 16 * 1024 * 1024 } });

const DAY = 24 * 60 * 60 * 1000;
const key = () => {
  if (!process.env.WHATSAPP_ENC_KEY) throw new Error('WHATSAPP_ENC_KEY missing');
  return crypto.createHash('sha256').update(process.env.WHATSAPP_ENC_KEY).digest();
};
const seal = (text) => {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(text), c.final()]);
  return [iv, c.getAuthTag(), data].map((b) => b.toString('base64')).join('.');
};
const open = (sealed) => {
  const [iv, tag, data] = sealed.split('.').map((s) => Buffer.from(s, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString();
};
const VER = () => process.env.WHATSAPP_API_VERSION || 'v26.0';
const graph = async (path, token, body, method) => {
  const r = await fetch(`https://graph.facebook.com/${VER()}/${path}`, {
    method: method || (body ? 'POST' : 'GET'),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const json = await r.json();
  if (!r.ok) throw Object.assign(new Error(json.error?.message || 'Meta request failed'), { meta: true });
  return json;
};
const send = async (cfg, phone, waId, text) => {
  const r = await graph(`${cfg.phoneNumberId}/messages`, open(cfg.token),
    { messaging_product: 'whatsapp', to: waId, type: 'text', text: { body: text } });
  return Message.create({ tenantId: cfg.tenantId, phone, wamid: r.messages?.[0]?.id, direction: 'out', text });
};

// delivery receipts: sent -> delivered -> read (counted once per message)
const RANK = { sent: 1, delivered: 2, read: 3, failed: 4 };
async function applyStatus(st) {
  const next = st.status;
  if (!RANK[next] || !st.id) return;
  const msg = await Message.findOne({ wamid: st.id }).select('status broadcastId');
  if (!msg || (RANK[msg.status] || 0) >= RANK[next]) return;
  const prev = RANK[msg.status] || 0;
  msg.status = next; await msg.save();
  if (!msg.broadcastId) return;
  const inc = {};
  if (next === 'delivered') inc.delivered = 1;
  if (next === 'read') { inc.read = 1; if (prev < 2) inc.delivered = 1; }
  if (next === 'failed') inc.failed = 1;
  if (Object.keys(inc).length) await Broadcast.updateOne({ _id: msg.broadcastId }, { $inc: inc });
}

async function notify(tenantId, lead, text) {
  const users = await User.find({ tenantId, isActive: true,
    $or: [{ role: 'admin' }, { _id: lead.assignedTo }] }).select('pushTokens');
  await Promise.all(users.flatMap((u) => u.pushTokens).map((t) =>
    push(t, `WhatsApp: ${lead.name}`, text.slice(0, 100), { type: 'whatsapp', leadId: lead._id })));
}

async function inbound(cfg, m, name) {
  const { tenantId } = cfg;
  if (await Message.exists({ wamid: m.id })) return;
  const digits = String(m.from || '');
  const phone = digits.slice(-10);
  if (!/^(91)?[6-9]\d{9}$/.test(digits)) return Event.create({ tenantId, result: 'invalid', phone: digits });
  const text = m.text?.body || m.button?.text || m.interactive?.button_reply?.title || `[${m.type}]`;
  await Message.create({ tenantId, phone, wamid: m.id, direction: 'in', text });

  let lead = await Lead.findOne({ tenantId, $or: [{ phone }, { secondaryPhone: phone }] });
  const known = await Contact.exists({ tenantId, phone });
  if (!lead) {
    const created = await Lead.create({ tenantId, phone, name: name || phone, source: 'WhatsApp (Auto)',
      message: text.slice(0, 500), timeline: [{ type: 'created', description: 'Lead from WhatsApp (Auto)' }] });
    lead = await Lead.findById(created._id);
    await Event.create({ tenantId, result: 'new', phone });
  } else {
    // An existing lead wrote to us. Count it as a duplicate when this starts a fresh conversation
    // (first ever message, or the 24h window had closed), not on every reply inside one chat.
    const contact = known ? await Contact.findOne({ tenantId, phone }).select('lastInboundAt') : null;
    if (!contact?.lastInboundAt || Date.now() - contact.lastInboundAt.getTime() >= DAY)
      await Event.create({ tenantId, result: 'duplicate', phone });
  }

  const set = { waId: digits, leadId: lead._id, lastInboundAt: new Date() };
  const word = text.trim().toUpperCase();
  if (word === 'STOP' || word === 'START') set.optedOut = word === 'STOP';
  await Contact.updateOne({ tenantId, phone }, set, { upsert: true });
  if ('optedOut' in set) {
    await send(cfg, phone, digits, set.optedOut
      ? 'Thank you. You will not receive our promotional messages. Reply START to subscribe again.'
      : 'Thank you. You are subscribed again.');
  }
  // at most one push per lead every 10 minutes
  const claimed = await Contact.findOneAndUpdate({ tenantId, phone,
    $or: [{ lastPushAt: null }, { lastPushAt: { $lt: new Date(Date.now() - 600000) } }] },
    { lastPushAt: new Date() });
  if (claimed) await notify(tenantId, lead, text);
}

// ---- Meta webhook (public) ----
router.get('/webhook', (req, res) => {
  const t = process.env.WHATSAPP_VERIFY_TOKEN;
  if (t && req.query['hub.verify_token'] === t) return res.send(String(req.query['hub.challenge']).replace(/\D/g, ''));
  res.sendStatus(403);
});
router.post('/webhook', (req, res) => {
  const secret = process.env.WHATSAPP_APP_SECRET;
  const got = Buffer.from(req.get('x-hub-signature-256') || '');
  const want = Buffer.from('sha256=' + crypto.createHmac('sha256', secret || '').update(req.rawBody || '').digest('hex'));
  if (!secret || got.length !== want.length || !crypto.timingSafeEqual(got, want)) return res.sendStatus(401);
  res.sendStatus(200);
  (async () => {
    for (const { value } of (req.body.entry || []).flatMap((e) => e.changes || [])) {
      const cfg = (value?.messages || value?.statuses) && await Config.findOne({ phoneNumberId: value.metadata?.phone_number_id });
      if (!cfg) continue;
      for (const st of value.statuses || []) await applyStatus(st).catch((err) => console.error('[WhatsApp]', err.message));
      for (const m of value.messages || []) {
        const name = value.contacts?.find((c) => c.wa_id === m.from)?.profile?.name;
        await inbound(cfg, m, name).catch(async (err) => {
          console.error('[WhatsApp]', err.message);
          await Event.create({ tenantId: cfg.tenantId, result: 'failed', phone: m.from });
        });
      }
    }
  })().catch((err) => console.error('[WhatsApp]', err.message));
});

router.use(auth);

// ---- Chat in lead detail ----
const access = run(async (req, res, next) => {
  const q = { _id: req.params.leadId, tenantId: req.user.tenantId };
  if (req.user.role !== 'admin') q.assignedTo = req.user._id;
  req.lead = await Lead.findOne(q);
  if (!req.lead) return res.status(404).json({ message: 'Lead not found' });
  req.contact = await Contact.findOne({ tenantId: q.tenantId, phone: req.lead.phone });
  req.windowOpen = Date.now() - (req.contact?.lastInboundAt || 0) < DAY;
  next();
});
router.get('/chat/:leadId', access, run(async (req, res) => {
  const messages = await Message.find({ tenantId: req.user.tenantId, phone: req.lead.phone })
    .sort({ createdAt: -1 }).limit(100);
  res.json({ messages: messages.reverse(), name: req.lead.name, phone: req.lead.phone, windowOpen: req.windowOpen,
    windowEndsAt: req.contact?.lastInboundAt ? new Date(req.contact.lastInboundAt.getTime() + DAY) : null,
    optedOut: !!req.contact?.optedOut });
}));
router.post('/chat/:leadId', access, run(async (req, res) => {
  const text = String(req.body.text || '').trim();
  if (!text) return res.status(400).json({ message: 'Message is empty' });
  if (!req.windowOpen) return res.status(409).json({ message: '24 hour window is closed. Send a template.' });
  const cfg = await Config.findOne({ tenantId: req.user.tenantId });
  if (!cfg) return res.status(409).json({ message: 'WhatsApp is not connected' });
  res.json(await send(cfg, req.lead.phone, req.contact.waId, text));
}));

// ---- Admin settings ----
router.use(adminOnly);
const setOverride = (phoneId, token, url) => graph(phoneId, token, { webhook_configuration:
  url ? { override_callback_uri: url, verify_token: process.env.WHATSAPP_VERIFY_TOKEN } : { override_callback_uri: '' } });

router.get('/config', run(async (req, res) => {
  const c = await Config.findOne({ tenantId: req.user.tenantId });
  res.json({ connected: !!c, wabaId: c?.wabaId, phoneNumberId: c?.phoneNumberId });
}));
router.post('/connect', run(async (req, res) => {
  const { token, wabaId, phoneNumberId } = req.body;
  const { tenantId } = req.user;
  if (!token || !/^\d+$/.test(wabaId) || !/^\d+$/.test(phoneNumberId))
    return res.status(400).json({ message: 'Token, WABA ID and Phone number ID are required' });
  if (await Config.exists({ tenantId })) return res.status(409).json({ message: 'Disconnect the current number first' });
  if (await Config.exists({ phoneNumberId })) return res.status(409).json({ message: 'This number is already connected' });
  const base = process.env.PUBLIC_BASE_URL;
  if (!base || !process.env.WHATSAPP_VERIFY_TOKEN) return res.status(503).json({ message: 'Server WhatsApp env is missing' });
  const sealed = seal(token);
  try {
    const list = await graph(`${wabaId}/phone_numbers`, token);
    if (!list.data?.some((p) => p.id === phoneNumberId))
      return res.status(400).json({ message: 'Phone number ID does not belong to this WABA' });
    const subs = await graph(`${wabaId}/subscribed_apps`, token);
    const appId = process.env.WHATSAPP_APP_ID;
    // an empty POST clears a WABA level override, so only do it when we are not subscribed
    if (!subs.data?.some((a) => !appId || a.whatsapp_business_api_data?.id === appId))
      await graph(`${wabaId}/subscribed_apps`, token, {});
    const before = await graph(`${phoneNumberId}?fields=webhook_configuration`, token);
    await setOverride(phoneNumberId, token, `${base.replace(/\/$/, '')}/api/whatsapp/webhook`);
    await Config.create({ tenantId, wabaId, phoneNumberId, token: sealed,
      previousUrl: before.webhook_configuration?.phone_number || '' });
    res.json({ connected: true });
  } catch (err) {
    if (!err.meta) throw err;
    res.status(400).json({ message: err.message });
  }
}));
router.delete('/connect', run(async (req, res) => {
  const c = await Config.findOne({ tenantId: req.user.tenantId });
  if (!c) return res.json({ connected: false });
  try { await setOverride(c.phoneNumberId, open(c.token), c.previousUrl); }
  catch (err) { return res.status(400).json({ message: `Webhook restore failed: ${err.message}` }); }
  await c.deleteOne();
  res.json({ connected: false });
}));
router.get('/stats', run(async (req, res) => {
  const createdAt = { $gte: startOfDay(), $lte: endOfDay() };
  const rows = await Event.aggregate([{ $match: { tenantId: req.user.tenantId, createdAt } },
    { $group: { _id: '$result', n: { $sum: 1 } } }]);
  res.json({ new: 0, invalid: 0, failed: 0, duplicate: 0, ...Object.fromEntries(rows.map((r) => [r._id, r.n])) });
}));

// ---- helpers for templates / broadcasts ----
const wa = (fn) => run(async (req, res) => {
  try { await fn(req, res); } catch (err) { if (err.meta) return res.status(400).json({ message: err.message }); throw err; }
});
const needCfg = async (req, res) => {
  const cfg = await Config.findOne({ tenantId: req.user.tenantId });
  if (!cfg) res.status(409).json({ message: 'WhatsApp is not connected' });
  return cfg;
};
const metaFail = (msg) => Object.assign(new Error(msg), { meta: true });

// Meta resumable upload: gives the header_handle that template review needs
async function sampleHandle(cfg, file) {
  const appId = process.env.WHATSAPP_APP_ID;
  if (!appId) throw metaFail('WHATSAPP_APP_ID is missing on the server');
  const token = open(cfg.token);
  const s = await graph(`${appId}/uploads?file_length=${file.size}&file_type=${encodeURIComponent(file.mimetype)}&file_name=${encodeURIComponent(file.originalname)}`, token, {});
  const r = await fetch(`https://graph.facebook.com/${VER()}/${s.id}`, {
    method: 'POST', headers: { Authorization: `OAuth ${token}`, file_offset: '0' }, body: file.buffer, signal: AbortSignal.timeout(60000),
  });
  const j = await r.json();
  if (!r.ok || !j.h) throw metaFail(j.error?.message || 'Sample upload to Meta failed');
  return j.h;
}

// Media for sending (stays valid ~30 days on Meta)
async function uploadMedia(cfg, file) {
  const fd = new FormData();
  fd.append('messaging_product', 'whatsapp');
  fd.append('type', file.mimetype);
  fd.append('file', new Blob([file.buffer], { type: file.mimetype }), file.originalname);
  const r = await fetch(`https://graph.facebook.com/${VER()}/${cfg.phoneNumberId}/media`, {
    method: 'POST', headers: { Authorization: `Bearer ${open(cfg.token)}` }, body: fd, signal: AbortSignal.timeout(60000),
  });
  const j = await r.json();
  if (!r.ok || !j.id) throw metaFail(j.error?.message || 'Media upload failed');
  return j.id;
}

const shapeTemplate = (t) => {
  const part = (type) => (t.components || []).find((c) => c.type === type);
  const h = part('HEADER');
  return {
    id: t.id, name: t.name, language: t.language, category: t.category, status: t.status,
    rejectedReason: t.rejected_reason && t.rejected_reason !== 'NONE' ? t.rejected_reason : '',
    headerFormat: h?.format || '', header: h?.format === 'TEXT' ? h.text || '' : '',
    body: part('BODY')?.text || '', footer: part('FOOTER')?.text || '',
    buttons: (part('BUTTONS')?.buttons || []).map((b) => ({ type: b.type, text: b.text, url: b.url || '' })),
  };
};
const listTemplates = async (cfg, extra = '') => {
  const r = await graph(`${cfg.wabaId}/message_templates?limit=200&fields=name,language,category,status,components,rejected_reason${extra}`, open(cfg.token));
  return (r.data || []).map(shapeTemplate);
};

// ---- Chats list (inbox) ----
router.get('/chats', run(async (req, res) => {
  const { tenantId } = req.user;
  const contacts = await Contact.find({ tenantId, leadId: { $exists: true } }).lean();
  const leads = await Lead.find({ _id: { $in: contacts.map((c) => c.leadId) }, tenantId }).select('name phone').lean();
  const byLead = new Map(leads.map((l) => [String(l._id), l]));
  const last = await Message.aggregate([{ $match: { tenantId, phone: { $in: contacts.map((c) => c.phone) } } },
    { $sort: { createdAt: -1 } }, { $group: { _id: '$phone', text: { $first: '$text' }, dir: { $first: '$direction' }, at: { $first: '$createdAt' } } }]);
  const lastBy = new Map(last.map((m) => [m._id, m]));
  const chats = contacts.filter((c) => byLead.has(String(c.leadId))).map((c) => {
    const l = byLead.get(String(c.leadId)), m = lastBy.get(c.phone);
    const ends = c.lastInboundAt ? new Date(c.lastInboundAt.getTime() + DAY) : null;
    return { leadId: String(c.leadId), name: l.name || c.phone, phone: c.phone, lastText: m?.text || '', lastDir: m?.dir || '',
      lastAt: m?.at || c.lastInboundAt, windowOpen: !!ends && ends.getTime() > Date.now(), windowEndsAt: ends, optedOut: !!c.optedOut };
  }).sort((a, b) => new Date(b.lastAt || 0) - new Date(a.lastAt || 0));
  res.json(chats);
}));
router.patch('/contacts/:leadId/opt', run(async (req, res) => {
  const lead = await Lead.findOne({ _id: req.params.leadId, tenantId: req.user.tenantId }).select('phone');
  if (!lead) return res.status(404).json({ message: 'Lead not found' });
  await Contact.updateOne({ tenantId: req.user.tenantId, phone: lead.phone }, { optedOut: !!req.body.optedOut });
  res.json({ optedOut: !!req.body.optedOut });
}));

// ---- Templates ----
const sendTemplates = wa(async (req, res) => {
  const cfg = await needCfg(req, res); if (!cfg) return;
  const templates = await listTemplates(cfg);
  const count = (s) => templates.filter((t) => t.status === s).length;
  res.json({ templates, summary: { total: templates.length, approved: count('APPROVED'), pending: count('PENDING'), rejected: count('REJECTED') } });
});
router.get('/templates/all', sendTemplates);
router.get('/templates', wa(async (req, res) => {
  const cfg = await needCfg(req, res); if (!cfg) return;
  res.json(await listTemplates(cfg));
}));

router.post('/templates', upload.single('file'), wa(async (req, res) => {
  const cfg = await needCfg(req, res); if (!cfg) return;
  const d = typeof req.body.data === 'string' ? JSON.parse(req.body.data) : req.body;
  const name = String(d.name || '').trim();
  const body = String(d.body || '').trim();
  if (!/^[a-z0-9_]{1,512}$/.test(name)) return res.status(400).json({ message: 'Name: lowercase letters, numbers and underscore only' });
  if (!body) return res.status(400).json({ message: 'Message body is required' });
  const category = d.category === 'UTILITY' ? 'UTILITY' : 'MARKETING';

  const components = [];
  const ht = d.headerType;
  if (ht === 'TEXT' && d.header) {
    const c = { type: 'HEADER', format: 'TEXT', text: d.header };
    if (/\{\{1\}\}/.test(d.header)) c.example = { header_text: [d.headerSample || 'Sample'] };
    components.push(c);
  } else if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(ht)) {
    if (!req.file) return res.status(400).json({ message: 'Choose a sample file for the header' });
    components.push({ type: 'HEADER', format: ht, example: { header_handle: [await sampleHandle(cfg, req.file)] } });
  }
  const bodyC = { type: 'BODY', text: body };
  const n = new Set(body.match(/\{\{\d+\}\}/g) || []).size;
  if (n) bodyC.example = { body_text: [Array.from({ length: n }, (_v, i) => d.samples?.[i] || 'Sample')] };
  components.push(bodyC);
  if (d.footer) components.push({ type: 'FOOTER', text: d.footer });
  const buttons = (d.buttons || []).slice(0, 10).map((b) => {
    if (b.type === 'URL') return { type: 'URL', text: b.text, url: b.value, ...(b.value.includes('{{1}}') ? { example: [b.sample || 'sample'] } : {}) };
    if (b.type === 'PHONE_NUMBER') return { type: 'PHONE_NUMBER', text: b.text, phone_number: b.value };
    return { type: 'QUICK_REPLY', text: b.text };
  });
  if (buttons.length) components.push({ type: 'BUTTONS', buttons });

  const r = await graph(`${cfg.wabaId}/message_templates`, open(cfg.token), { name, language: d.language || 'en_US', category, components });
  res.json({ id: r.id, status: r.status });
}));
router.delete('/templates/:name', wa(async (req, res) => {
  const cfg = await needCfg(req, res); if (!cfg) return;
  await graph(`${cfg.wabaId}/message_templates?name=${encodeURIComponent(req.params.name)}`, open(cfg.token), undefined, 'DELETE');
  res.json({ deleted: true });
}));

// ---- Media for broadcast headers ----
router.post('/media', upload.single('file'), wa(async (req, res) => {
  const cfg = await needCfg(req, res); if (!cfg) return;
  if (!req.file) return res.status(400).json({ message: 'File is required' });
  res.json({ mediaId: await uploadMedia(cfg, req.file) });
}));

// ---- Broadcasts ----
router.get('/broadcasts', run(async (req, res) => {
  const { tenantId } = req.user;
  const broadcasts = await Broadcast.find({ tenantId }).sort({ createdAt: -1 }).limit(50).lean();
  const optedIn = await Contact.countDocuments({ tenantId, optedOut: { $ne: true }, waId: { $exists: true } });
  const totals = broadcasts.reduce((a, b) => ({ sent: a.sent + b.sent, delivered: a.delivered + b.delivered, read: a.read + b.read, failed: a.failed + b.failed }),
    { sent: 0, delivered: 0, read: 0, failed: 0 });
  res.json({ optedIn, totals, broadcasts });
}));

const clean = (v) => String(v || '').replace(/[\n\r\t]+/g, ' ').replace(/ {4,}/g, '   ').trim();

router.post('/broadcasts', wa(async (req, res) => {
  const cfg = await needCfg(req, res); if (!cfg) return;
  const { tenantId } = req.user;
  const { name, templateName, language, params = [], headerValue, urlValue, mediaId, leadIds = [] } = req.body;
  if (!templateName || !String(name || '').trim()) return res.status(400).json({ message: 'Campaign name and template are required' });

  const [tpl] = await listTemplates(cfg, `&name=${encodeURIComponent(templateName)}`).then((a) => a.filter((t) => t.language === language && t.status === 'APPROVED'));
  if (!tpl) return res.status(400).json({ message: 'Template is not approved' });
  if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(tpl.headerFormat) && !mediaId) return res.status(400).json({ message: 'Upload the header file first' });

  const q = { tenantId, optedOut: { $ne: true }, waId: { $exists: true } };
  if (leadIds.length) q.leadId = { $in: leadIds };
  const contacts = await Contact.find(q).lean();
  if (!contacts.length) return res.status(400).json({ message: 'No opted-in contacts to send to' });
  const leads = await Lead.find({ _id: { $in: contacts.map((c) => c.leadId) }, tenantId }).select('name').lean();
  const nameOf = new Map(leads.map((l) => [String(l._id), l.name]));

  const job = await Broadcast.create({ tenantId, name: String(name).trim(), templateName, language, total: contacts.length });
  res.json({ message: `Broadcast started for ${contacts.length} contact(s)`, id: job._id });

  // runs after the response; one message at a time keeps us inside Meta's rate limits
  (async () => {
    const token = open(cfg.token);
    const kind = tpl.headerFormat.toLowerCase();
    for (const c of contacts) {
      const first = clean(String(nameOf.get(String(c.leadId)) || '').split(' ')[0]) || 'there';
      const components = [];
      if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(tpl.headerFormat))
        components.push({ type: 'header', parameters: [{ type: kind, [kind]: { id: mediaId } }] });
      else if (tpl.headerFormat === 'TEXT' && /\{\{1\}\}/.test(tpl.header))
        components.push({ type: 'header', parameters: [{ type: 'text', text: clean(headerValue) || first }] });
      if (params.length)
        components.push({ type: 'body', parameters: params.map((p) => ({ type: 'text', text: clean(String(p).replace(/\{\{name\}\}/gi, first)) || '-' })) });
      tpl.buttons.forEach((b, i) => {
        if (b.type === 'URL' && b.url.includes('{{1}}'))
          components.push({ type: 'button', sub_type: 'url', index: String(i), parameters: [{ type: 'text', text: clean(urlValue) }] });
      });
      try {
        const r = await graph(`${cfg.phoneNumberId}/messages`, token, { messaging_product: 'whatsapp', to: c.waId, type: 'template',
          template: { name: templateName, language: { code: language }, components } });
        await Message.create({ tenantId, phone: c.phone, wamid: r.messages?.[0]?.id, direction: 'out', status: 'sent',
          broadcastId: job._id, text: `[Template] ${tpl.body.replace(/\{\{(\d+)\}\}/g, (m, n) => params[n - 1] || m).replace(/\{\{name\}\}/gi, first)}` });
        await Broadcast.updateOne({ _id: job._id }, { $inc: { sent: 1 } });
      } catch (err) {
        await Broadcast.updateOne({ _id: job._id }, { $inc: { failed: 1 }, error: err.message });
      }
      await new Promise((r) => setTimeout(r, 60));
    }
    await Broadcast.updateOne({ _id: job._id }, { status: 'completed' });
  })().catch((err) => Broadcast.updateOne({ _id: job._id }, { status: 'failed', error: err.message }).catch(() => {}));
}));

module.exports = router;
