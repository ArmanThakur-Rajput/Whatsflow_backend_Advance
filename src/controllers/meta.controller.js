const crypto = require('crypto');
const MetaConnection = require('../models/MetaConnection.model');
const Lead = require('../models/Lead.model');
const User = require('../models/User.model');
const asyncHandler = require('../utils/asyncHandler');
const sendPushNotification = require('../utils/sendPushNotification');
const inbound = require('../ai/inbound');

const GRAPH = `https://graph.facebook.com/${process.env.META_GRAPH_VERSION || 'v21.0'}`;

const publicBase = () => String(process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
const callbackUrlFor = (conn) => `${publicBase()}/api/webhooks/meta/${conn.webhookKey}`;

const safeView = (conn) => conn && ({
  connected: conn.status === 'connected',
  status: conn.status,
  wabaId: conn.wabaId,
  lastError: conn.lastError,
  connectedAt: conn.connectedAt,
  lastLeadAt: conn.lastLeadAt,
  leadsCount: conn.leadsCount,
  duplicateCount: conn.duplicateCount || 0,
  invalidCount: conn.invalidCount || 0,
});

async function graph(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(`${GRAPH}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = json?.error?.message || `Meta API error (${res.status})`;
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  return json;
}

// Registers THIS backend as the webhook for the WABA (webhook override).
// Called automatically on connect — admin never enters a URL or verify token.
async function registerOverride(conn, accessToken, verifyToken) {
  await graph(`/${conn.wabaId}/subscribed_apps`, {
    method: 'POST',
    token: accessToken,
    body: { override_callback_uri: callbackUrlFor(conn), verify_token: verifyToken },
  });
}

// ── GET /api/admin/meta ──────────────────────────────────────────────────────
exports.getConnection = asyncHandler(async (req, res) => {
  const conn = await MetaConnection.findOne({ tenantId: req.user.tenantId });
  res.json(conn ? safeView(conn) : { connected: false });
});

// ── POST /api/admin/meta/connect  { accessToken, wabaId, appSecret } ─────────
exports.connect = asyncHandler(async (req, res) => {
  const { tenantId } = req.user;
  const accessToken = String(req.body.accessToken || '').trim();
  const wabaId = String(req.body.wabaId || '').trim();
  const appSecret = String(req.body.appSecret || '').trim();

  if (!accessToken || !wabaId || !appSecret) {
    return res.status(400).json({ message: 'Access token, WhatsApp Business Account ID and App secret are required' });
  }
  if (!/^\d{5,25}$/.test(wabaId)) {
    return res.status(400).json({ message: 'WhatsApp Business Account ID should contain digits only' });
  }
  if (!publicBase()) {
    return res.status(500).json({ message: 'Server is missing PUBLIC_BASE_URL' });
  }

  // One WABA can belong to only one tenant — otherwise webhooks would be ambiguous.
  const taken = await MetaConnection.findOne({ wabaId, tenantId: { $ne: tenantId } }).select('_id');
  if (taken) {
    return res.status(409).json({ message: 'This WhatsApp account is already connected to another organization' });
  }

  // 1) Validate token + WABA id
  try {
    await graph(`/${wabaId}?fields=id,name`, { token: accessToken });
  } catch (e) {
    return res.status(400).json({ message: `Meta rejected these credentials: ${e.message}` });
  }

  // 2) Upsert connection (keeps the same webhookKey/verifyToken on reconnect)
  let conn = await MetaConnection.findOne({ tenantId }).select('+verifyToken');
  if (!conn) conn = new MetaConnection({ tenantId, wabaId, accessToken, appSecret });
  conn.wabaId = wabaId;
  conn.accessToken = accessToken;
  conn.appSecret = appSecret;

  // 2b) Sending number (needed for AI replies). Non-fatal: the first webhook also fills it in.
  try {
    const nums = await graph(`/${wabaId}/phone_numbers?fields=id`, { token: accessToken });
    if (nums?.data?.[0]?.id) conn.phoneNumberId = nums.data[0].id;
  } catch (e) {
    console.warn('[meta] phone number lookup failed (will learn from webhook):', e.message);
  }

  // 3) Webhook override — handled by backend
  try {
    await registerOverride(conn, accessToken, conn.verifyToken);
    conn.status = 'connected';
    conn.lastError = '';
  } catch (e) {
    return res.status(502).json({ message: `Could not register webhook with Meta: ${e.message}` });
  }
  conn.connectedAt = new Date();
  await conn.save();

  res.json({ message: 'WhatsApp connected', ...safeView(conn) });
});

// ── DELETE /api/admin/meta ───────────────────────────────────────────────────
exports.disconnect = asyncHandler(async (req, res) => {
  const conn = await MetaConnection.findOne({ tenantId: req.user.tenantId }).select('+accessToken');
  if (!conn) return res.json({ message: 'Not connected' });
  try {
    await graph(`/${conn.wabaId}/subscribed_apps`, { method: 'DELETE', token: conn.accessToken });
  } catch (e) {
    console.warn('[meta] unsubscribe failed (continuing):', e.message);
  }
  await conn.deleteOne();
  res.json({ message: 'WhatsApp disconnected' });
});

// ═════════════════════════ PUBLIC WEBHOOK ═══════════════════════════════════

// GET /api/webhooks/meta/:key  — Meta's verification handshake
exports.verify = asyncHandler(async (req, res) => {
  const conn = await MetaConnection.findOne({ webhookKey: req.params.key }).select('+verifyToken');
  const mode = req.query['hub.mode'];
  const token = String(req.query['hub.verify_token'] || '');
  const challenge = req.query['hub.challenge'];

  if (!conn || mode !== 'subscribe') return res.sendStatus(403);
  const a = Buffer.from(token);
  const b = Buffer.from(conn.verifyToken);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.sendStatus(403);
  res.status(200).send(String(challenge));
});

const last10 = (waId) => {
  const d = String(waId || '').replace(/\D/g, '');
  return d.length >= 10 ? d.slice(-10) : '';
};

// POST /api/webhooks/meta/:key — incoming WhatsApp events
exports.receive = asyncHandler(async (req, res) => {
  const conn = await MetaConnection.findOne({ webhookKey: req.params.key }).select('+appSecret');
  if (!conn) return res.sendStatus(404);

  // Verify X-Hub-Signature-256 against the raw body using this tenant's app secret
  const sig = String(req.headers['x-hub-signature-256'] || '');
  const expected = 'sha256=' + crypto.createHmac('sha256', conn.appSecret)
    .update(req.rawBody || Buffer.from('')).digest('hex');
  const sa = Buffer.from(sig);
  const sb = Buffer.from(expected);
  if (sa.length !== sb.length || !crypto.timingSafeEqual(sa, sb)) {
    return res.sendStatus(401);
  }

  // Ack immediately — Meta retries aggressively on slow responses
  res.sendStatus(200);

  try {
    for (const entry of req.body?.entry || []) {
      if (String(entry.id) !== String(conn.wabaId)) continue;
      for (const change of entry.changes || []) {
        if (change.field === 'message_template_status_update') {
          await require('./waTemplate.controller').applyStatusUpdate(conn.tenantId, change.value || {});
          continue;
        }
        if (change.field !== 'messages') continue;
        const value = change.value || {};
        // Learn the sending number's id from the webhook itself (needed to REPLY)
        const phoneNumberId = String(value.metadata?.phone_number_id || '');
        if (phoneNumberId && conn.phoneNumberId !== phoneNumberId) {
          await MetaConnection.updateOne({ _id: conn._id }, { $set: { phoneNumberId } });
          conn.phoneNumberId = phoneNumberId;
        }
        for (const msg of value.messages || []) {
          try {
            // Routes to: staff handler (site visitor Yes/No/reason) OR lead handler (create lead + AI chat)
            await inbound.handleMessage(conn, value, msg);
          } catch (e) {
            console.error('[meta webhook] message failed:', e.message);
          }
        }
      }
    }
  } catch (err) {
    console.error('[meta webhook] processing error:', err.message);
  }
});
