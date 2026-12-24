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
const bot = require('../utils/waAiBot');
const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 16 * 1024 * 1024 } });
// chat attachments: WhatsApp allows up to 100 MB for documents; per-type limits are checked in sendChatMedia
const uploadChat = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024, files: 1 } });

// ---- private chat media in R2 (served only through our signed /media/:id link) ----
const r2 = new S3Client({ region: 'auto', endpoint: process.env.R2_ENDPOINT,
  credentials: { accessKeyId: process.env.R2_ACCESS_KEY_ID, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY } });
const R2_BUCKET = process.env.R2_BUCKET || 'whatsflow-properties';
const EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'video/mp4': '.mp4', 'video/3gpp': '.3gp',
  'audio/ogg': '.ogg', 'audio/mpeg': '.mp3', 'audio/mp4': '.m4a', 'audio/aac': '.aac', 'audio/amr': '.amr', 'application/pdf': '.pdf' };
async function putMedia(tenantId, buffer, mimeType, filename) {
  const ext = (require('path').extname(filename || '') || EXT[mimeType] || '').toLowerCase().slice(0, 10);
  const key = `wa-media/${tenantId}/${crypto.randomUUID()}${ext}`;
  await r2.send(new PutObjectCommand({ Bucket: R2_BUCKET, Key: key, Body: buffer, ContentType: mimeType || 'application/octet-stream' }));
  return key;
}
// Link the app opens without headers. exp is rounded to 6h steps so the URL stays stable between chat refreshes (image cache).
const STEP = 6 * 60 * 60 * 1000;
const mediaSig = (id, exp) => crypto.createHmac('sha256', process.env.JWT_SECRET).update(`wa-media.${id}.${exp}`).digest('hex');
const mediaLink = (id) => {
  const exp = (Math.floor(Date.now() / STEP) + 2) * STEP;
  const base = (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
  return `${base}/api/whatsapp/media/${id}?exp=${exp}&sig=${mediaSig(id, exp)}`;
};
const shape = (m) => {
  const o = m.toObject ? m.toObject() : m;
  const out = { _id: o._id, direction: o.direction, text: o.text || '', type: o.type || 'text', status: o.status,
    createdAt: o.createdAt, caption: o.caption || '' };
  if (o.media?.key) out.media = { url: mediaLink(o._id), mimeType: o.media.mimeType, filename: o.media.filename, size: o.media.size };
  if (o.location?.latitude != null) out.location = o.location;
  if (o.contacts?.length) out.contacts = o.contacts;
  return out;
};
const LABEL = { image: 'Photo', video: 'Video', audio: 'Voice message', document: 'Document', sticker: 'Sticker', location: 'Location', contacts: 'Contact' };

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
// send any Cloud API message body and store it
const sendRaw = async (cfg, phone, waId, body, doc) => {
  const r = await graph(`${cfg.phoneNumberId}/messages`, open(cfg.token), { messaging_product: 'whatsapp', to: waId, ...body });
  return Message.create({ tenantId: cfg.tenantId, phone, wamid: r.messages?.[0]?.id, direction: 'out', status: 'sent', ...doc });
};
const send = async (cfg, phone, waId, text, extra = {}) => {
  const r = await graph(`${cfg.phoneNumberId}/messages`, open(cfg.token),
    { messaging_product: 'whatsapp', to: waId, type: 'text', text: { body: text } });
  return Message.create({ tenantId: cfg.tenantId, phone, wamid: r.messages?.[0]?.id, direction: 'out', text, ...extra });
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

// Meta only sends a media id; the file link dies in ~5 minutes, so download and keep our own copy right away.
async function downloadMeta(cfg, mediaId) {
  const token = open(cfg.token);
  const meta = await graph(mediaId, token);
  if (meta.file_size && meta.file_size > 100 * 1024 * 1024) throw new Error('media too large');
  const r = await fetch(meta.url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error(`media download ${r.status}`);
  return { buffer: Buffer.from(await r.arrayBuffer()), mimeType: meta.mime_type || r.headers.get('content-type') };
}
// WhatsApp webhook message -> fields of our WaMessage
async function inboundDoc(cfg, m) {
  const t = m.type;
  if (t === 'text') return { type: 'text', text: m.text?.body || '' };
  if (t === 'button') return { type: 'text', text: m.button?.text || '' };
  if (t === 'interactive') {
    const rep = m.interactive?.list_reply || m.interactive?.button_reply;   // tapped row of our dropdown
    return { type: 'text', text: rep?.title || '', ...(rep?.id ? { pick: { id: String(rep.id).slice(0, 60) } } : {}) };
  }
  if (['image', 'video', 'audio', 'document', 'sticker'].includes(t)) {
    const x = m[t] || {};
    const doc = { type: t, caption: x.caption || '', text: x.caption || '',
      media: { mimeType: x.mime_type, filename: x.filename || '' } };
    try {
      const f = await downloadMeta(cfg, x.id);
      doc.media = { key: await putMedia(cfg.tenantId, f.buffer, f.mimeType || x.mime_type, x.filename), mimeType: f.mimeType || x.mime_type,
        filename: x.filename || '', size: f.buffer.length };
    } catch (err) { console.error('[WhatsApp] media', err.message); }   // message still shows, just without the file
    return doc;
  }
  if (t === 'location' && m.location)
    return { type: 'location', location: { latitude: m.location.latitude, longitude: m.location.longitude, name: m.location.name, address: m.location.address } };
  if (t === 'contacts')
    return { type: 'contacts', contacts: (m.contacts || []).map((c) => ({ name: c.name?.formatted_name || '', phones: (c.phones || []).map((p) => p.phone).filter(Boolean) })) };
  return { type: 'unsupported', text: '' };
}

async function inbound(cfg, m, name) {
  const { tenantId } = cfg;
  if (await Message.exists({ wamid: m.id })) return;
  const digits = String(m.from || '');
  const phone = digits.slice(-10);
  if (!/^(91)?[6-9]\d{9}$/.test(digits)) return Event.create({ tenantId, result: 'invalid', phone: digits });
  if (m.type === 'reaction') return;   // emoji reactions are not chat messages
  const doc = await inboundDoc(cfg, m);
  const text = doc.type === 'text' ? doc.text : doc.caption || `[${LABEL[doc.type] || m.type}]`;
  await Message.create({ tenantId, phone, wamid: m.id, direction: 'in', ...doc });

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
  const word = doc.type === 'text' ? text.trim().toUpperCase() : '';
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

  // chatbot: plain text and shared locations (answer to our "Send location" button), never for STOP / START
  if ((doc.type === 'text' || doc.type === 'location') && !('optedOut' in set) && text.trim())
    await bot.enqueue(cfg, phone).catch((err) => console.error('[WA-AI] enqueue', err.message));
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

// ---- Chat media (public, signed link; no Authorization header needed) ----
router.get('/media/:id', run(async (req, res) => {
  const { exp, sig } = req.query;
  const good = /^[a-f0-9]{64}$/.test(String(sig || '')) && Number(exp) > Date.now() &&
    crypto.timingSafeEqual(Buffer.from(String(sig)), Buffer.from(mediaSig(req.params.id, Number(exp))));
  if (!good) return res.sendStatus(403);
  const msg = await Message.findById(req.params.id).select('media').lean();
  if (!msg?.media?.key) return res.sendStatus(404);
  const range = req.headers.range;
  const obj = await r2.send(new GetObjectCommand({ Bucket: R2_BUCKET, Key: msg.media.key, ...(range ? { Range: range } : {}) }));
  res.status(range && obj.ContentRange ? 206 : 200);
  res.set({ 'Content-Type': msg.media.mimeType || obj.ContentType || 'application/octet-stream', 'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': `inline; filename="${encodeURIComponent(msg.media.filename || 'file')}"` });
  if (obj.ContentLength != null) res.set('Content-Length', String(obj.ContentLength));
  if (obj.ContentRange) res.set('Content-Range', obj.ContentRange);
  obj.Body.on('error', () => res.destroy()).pipe(res);
}));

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
  res.json({ messages: messages.reverse().map(shape), name: req.lead.name, phone: req.lead.phone, windowOpen: req.windowOpen,
    windowEndsAt: req.contact?.lastInboundAt ? new Date(req.contact.lastInboundAt.getTime() + DAY) : null,
    optedOut: !!req.contact?.optedOut });
}));
router.post('/chat/:leadId', access, run(async (req, res) => {
  if (!req.windowOpen) return res.status(409).json({ message: '24 hour window is closed. Send a template.' });
  const cfg = await Config.findOne({ tenantId: req.user.tenantId });
  if (!cfg) return res.status(409).json({ message: 'WhatsApp is not connected' });
  if (req.body.type === 'location') {
    const { latitude, longitude, name, address } = req.body.location || {};
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180)
      return res.status(400).json({ message: 'Invalid location' });
    const loc = { latitude, longitude, name: String(name || '').slice(0, 100), address: String(address || '').slice(0, 300) };
    return res.json(shape(await sendRaw(cfg, req.lead.phone, req.contact.waId, { type: 'location', location: loc }, { type: 'location', location: loc })));
  }
  const text = String(req.body.text || '').trim();
  if (!text) return res.status(400).json({ message: 'Message is empty' });
  res.json(shape(await send(cfg, req.lead.phone, req.contact.waId, text)));
}));


// Attachments: multipart { file, type, caption? }. Sends to Meta, keeps our own copy in R2 for the chat history.
const MAX_MB = { image: 5, video: 16, audio: 16, document: 100 };
const OK_MIME = { image: /^image\/(jpeg|png)$/, video: /^video\/(mp4|3gpp)$/, audio: /^audio\/(aac|mp4|mpeg|amr|ogg)/ };
router.post('/chat/:leadId/media', access, (req, res, next) => uploadChat.single('file')(req, res, (err) => {
  if (!err) return next();
  res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ message: err.code === 'LIMIT_FILE_SIZE' ? 'File is too large (max 100 MB)' : err.message });
}), run(async (req, res) => {
  if (!req.file) return res.status(400).json({ message: 'File is required' });
  if (!req.windowOpen) return res.status(409).json({ message: '24 hour window is closed. Send a template.' });
  if (/\.(exe|bat|cmd|com|msi|apk|sh|js|jar|vbs|ps1|scr|dll)$/i.test(req.file.originalname || ''))
    return res.status(400).json({ message: 'This file type is not allowed' });
  const cfg = await Config.findOne({ tenantId: req.user.tenantId });
  if (!cfg) return res.status(409).json({ message: 'WhatsApp is not connected' });

  const mime = String(req.file.mimetype || 'application/octet-stream').toLowerCase();
  let type = ['image', 'video', 'audio', 'document'].includes(req.body.type) ? req.body.type : 'document';
  if (type !== 'document' && !OK_MIME[type].test(mime)) type = 'document';   // e.g. HEIC/WebP photo or MKV video: send as a file instead
  const mb = req.file.size / 1024 / 1024;
  if (mb > MAX_MB[type]) return res.status(413).json({ message: `${type[0].toUpperCase()}${type.slice(1)} must be under ${MAX_MB[type]} MB` });
  const caption = type === 'audio' ? '' : String(req.body.caption || '').trim().slice(0, 1024);
  const filename = String(req.file.originalname || 'file').slice(0, 120);

  try {
    const id = await uploadMedia(cfg, { buffer: req.file.buffer, mimetype: mime, originalname: filename });
    const key = await putMedia(cfg.tenantId, req.file.buffer, mime, filename);
    const payload = { id, ...(caption ? { caption } : {}), ...(type === 'document' ? { filename } : {}) };
    const msg = await sendRaw(cfg, req.lead.phone, req.contact.waId, { type, [type]: payload },
      { type, caption, text: caption, media: { key, mimeType: mime, filename, size: req.file.size } });
    res.json(shape(msg));
  } catch (err) {
    if (err.meta) return res.status(400).json({ message: err.message });
    throw err;
  }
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

// ---- Chatbot activity (admin) ----
router.get('/chatbot', run(async (req, res) => res.json(await bot.overview(req.user.tenantId))));
router.patch('/chatbot/settings', run(async (req, res) => {
  const c = await Config.findOneAndUpdate({ tenantId: req.user.tenantId }, { aiEnabled: !!req.body.enabled }, { new: true });
  if (!c) return res.status(409).json({ message: 'WhatsApp is not connected' });
  res.json({ enabled: c.aiEnabled !== false });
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
    { $sort: { createdAt: -1 } }, { $group: { _id: '$phone', text: { $first: '$text' }, type: { $first: '$type' }, dir: { $first: '$direction' }, at: { $first: '$createdAt' } } }]);
  const lastBy = new Map(last.map((m) => [m._id, m]));
  const chats = contacts.filter((c) => byLead.has(String(c.leadId))).map((c) => {
    const l = byLead.get(String(c.leadId)), m = lastBy.get(c.phone);
    const ends = c.lastInboundAt ? new Date(c.lastInboundAt.getTime() + DAY) : null;
    return { leadId: String(c.leadId), name: l.name || c.phone, phone: c.phone, lastText: m?.text || '', lastType: m?.type || 'text', lastDir: m?.dir || '',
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

bot.configure({ send, sendRaw });
bot.start();

module.exports = router;
