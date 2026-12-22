const router = require('express').Router();
const crypto = require('crypto');
const auth = require('../middleware/auth');
const adminOnly = require('../middleware/adminOnly');
const run = require('../utils/asyncHandler');
const push = require('../utils/sendPushNotification');
const { startOfDay, endOfDay } = require('../utils/dateRange');
const Lead = require('../models/Lead.model');
const User = require('../models/User.model');
const { Config, Contact, Message, Event } = require('../models/WhatsApp.model');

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
const graph = async (path, token, body) => {
  const r = await fetch(`https://graph.facebook.com/${process.env.WHATSAPP_API_VERSION || 'v26.0'}/${path}`, {
    method: body ? 'POST' : 'GET',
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
  } else if (!known) await Event.create({ tenantId, result: 'duplicate', phone });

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
      const cfg = value?.messages && await Config.findOne({ phoneNumberId: value.metadata?.phone_number_id });
      if (!cfg) continue;
      for (const m of value.messages) {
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
  res.json({ messages: messages.reverse(), windowOpen: req.windowOpen, optedOut: !!req.contact?.optedOut });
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
module.exports = router;
