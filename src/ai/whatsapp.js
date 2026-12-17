/**
 * whatsapp.js — send messages through the tenant's Meta WhatsApp Cloud API connection.
 *
 * IMPORTANT (Meta rule): free-form text / interactive buttons are only allowed within 24h of the
 * recipient's LAST message to your number. Outside that window ONLY pre-approved TEMPLATE messages
 * work. `sendSmart()` handles that choice; templates are configured with env vars (see
 * WHATSAPP_TEMPLATES.md).
 */
const MetaConnection = require('../models/MetaConnection.model');
const WaTemplate = require('../models/WaTemplate.model');

const GRAPH = () => `https://graph.facebook.com/${process.env.META_GRAPH_VERSION || 'v21.0'}`;
const WINDOW_MS = 23.5 * 60 * 60 * 1000;   // 24h minus a safety margin

const last10 = (v) => {
  const d = String(v || '').replace(/\D/g, '');
  return d.length >= 10 ? d.slice(-10) : '';
};
const toWaId = (phone10) => `91${last10(phone10)}`;
const inWindow = (lastInboundAt) => !!lastInboundAt && Date.now() - new Date(lastInboundAt).getTime() < WINDOW_MS;

async function graph(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(`${GRAPH()}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error(json?.error?.message || `Meta API error (${res.status})`);
    e.status = res.status;
    e.code = json?.error?.code;
    throw e;
  }
  return json;
}

/** Connection with secrets + a usable phoneNumberId (auto-discovered if missing). null if not connected. */
async function getConn(tenantId) {
  const conn = await MetaConnection.findOne({ tenantId, status: 'connected' }).select('+accessToken');
  if (!conn) return null;
  if (!conn.phoneNumberId) {
    try {
      const r = await graph(`/${conn.wabaId}/phone_numbers?fields=id`, { token: conn.accessToken });
      const id = r?.data?.[0]?.id;
      if (id) { conn.phoneNumberId = id; await MetaConnection.updateOne({ _id: conn._id }, { $set: { phoneNumberId: id } }); }
    } catch (e) { console.error('[whatsapp] phone number lookup failed:', e.message); }
  }
  return conn.phoneNumberId ? conn : null;
}

const post = (conn, payload) =>
  graph(`/${conn.phoneNumberId}/messages`, {
    method: 'POST', token: conn.accessToken,
    body: { messaging_product: 'whatsapp', recipient_type: 'individual', ...payload },
  });

const sendText = (conn, phone, text) =>
  post(conn, { to: toWaId(phone), type: 'text', text: { body: String(text).slice(0, 4000), preview_url: false } });

/** buttons: [{ id, title }] — max 3, title <= 20 chars. */
const sendButtons = (conn, phone, text, buttons) =>
  post(conn, {
    to: toWaId(phone), type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: String(text).slice(0, 1000) },
      action: { buttons: buttons.slice(0, 3).map((b) => ({ type: 'reply', reply: { id: b.id, title: String(b.title).slice(0, 20) } })) },
    },
  });

/** bodyParams: string[] -> {{1}}, {{2}}…  quickReplyPayloads: string[] -> one per quick-reply button (in order). */
const sendTemplate = (conn, phone, name, bodyParams = [], quickReplyPayloads = [], language) => {
  const components = [];
  if (bodyParams.length) {
    components.push({
      type: 'body',
      // Meta rejects newlines/tabs inside parameters
      parameters: bodyParams.map((t) => ({ type: 'text', text: String(t).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, 500) || '-' })),
    });
  }
  quickReplyPayloads.forEach((payload, index) => {
    components.push({ type: 'button', sub_type: 'quick_reply', index: String(index), parameters: [{ type: 'payload', payload }] });
  });
  return post(conn, {
    to: toWaId(phone), type: 'template',
    template: { name, language: { code: language || process.env.WA_TPL_LANG || 'hi' }, ...(components.length ? { components } : {}) },
  });
};

/**
 * Pick the right channel automatically.
 *   opts.text / opts.buttons  -> used when the 24h window is open
 *   opts.template = { name, params, quickReplies }  -> used when it is closed
 * Returns { ok, mode } or { ok:false, error }. Never throws.
 */
async function sendSmart(conn, phone, lastInboundAt, opts) {
  try {
    if (inWindow(lastInboundAt) && opts.text) {
      const r = opts.buttons?.length ? await sendButtons(conn, phone, opts.text, opts.buttons) : await sendText(conn, phone, opts.text);
      return { ok: true, mode: opts.buttons?.length ? 'buttons' : 'text', id: r?.messages?.[0]?.id || '' };
    }
    if (opts.template?.name) {
      const r = await sendTemplate(conn, phone, opts.template.name, opts.template.params || [], opts.template.quickReplies || [], opts.template.language);
      return { ok: true, mode: 'template', id: r?.messages?.[0]?.id || '' };
    }
    return { ok: false, error: 'WhatsApp 24h window is closed and no template is configured for this message' };
  } catch (e) {
    console.error('[whatsapp] send failed:', e.message);
    return { ok: false, error: e.message };
  }
}

const tpl = (envKey) => (process.env[envKey] || '').trim();

/**
 * Which approved template to use for an AI message ('visit_scheduled', 'visit_reminder' …).
 * 1) newest APPROVED template created in the app for that purpose  2) env WA_TPL_<PURPOSE> fallback.
 */
async function templateFor(tenantId, purpose) {
  const needButtons = { visit_reminder: 2, visit_ready: 2 }[purpose];     // old button-less versions are unusable
  const t = await WaTemplate.findOne({ tenantId, purpose, status: 'APPROVED', ...(needButtons ? { buttons: { $size: needButtons } } : {}) })
    .sort({ updatedAt: -1 }).lean();
  if (t) return { name: t.name, language: t.language };
  const envName = tpl(`WA_TPL_${purpose.toUpperCase()}`);
  return envName ? { name: envName, language: process.env.WA_TPL_LANG || 'hi' } : null;
}

module.exports = { graph, templateFor, last10, inWindow, getConn, sendText, sendButtons, sendTemplate, sendSmart, tpl };
