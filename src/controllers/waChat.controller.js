/**
 * WhatsApp chat inbox: admins see every conversation, telecallers see their own leads'.
 * Replying yourself switches the AI off for that lead (human takeover).
 */
const mongoose = require('mongoose');
const asyncHandler = require('../utils/asyncHandler');
const Lead = require('../models/Lead.model');
const WaMessage = require('../models/WaMessage.model');
const wa = require('../ai/whatsapp');
const { logMessage } = require('../ai/waLog');

const isSV = (u) => u.role === 'employee' && u.employeeType === 'site_visitor';

/** Lead the caller is allowed to chat with, or null (response already sent). */
async function accessibleLead(req, res) {
  if (isSV(req.user)) { res.status(403).json({ message: 'Not allowed' }); return null; }
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) { res.status(404).json({ message: 'Lead not found' }); return null; }
  const filter = { _id: req.params.id, tenantId: req.user.tenantId, isDeleted: { $ne: true } };
  if (req.user.role === 'employee') filter.assignedTo = req.user._id;
  const lead = await Lead.findOne(filter);
  if (!lead) { res.status(404).json({ message: 'Lead not found' }); return null; }
  return lead;
}

// GET /api/wa/conversations?search=&unread=1
exports.conversations = asyncHandler(async (req, res) => {
  if (isSV(req.user)) return res.status(403).json({ message: 'Not allowed' });
  const filter = { tenantId: req.user.tenantId, isDeleted: { $ne: true }, 'wa.lastMsgAt': { $ne: null } };
  if (req.user.role === 'employee') filter.assignedTo = req.user._id;
  if (req.query.unread === '1') filter['wa.unread'] = { $gt: 0 };
  const search = String(req.query.search || '').trim().slice(0, 50);
  if (search) {
    const re = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ name: re }, { phone: re }];
  }
  const leads = await Lead.find(filter)
    .select('name phone assignedTo wa.unread wa.lastMsgAt wa.lastMsgText wa.lastMsgDir wa.aiMode wa.lastInboundAt')
    .populate('assignedTo', 'name').sort({ 'wa.lastMsgAt': -1 }).limit(100).lean();

  const unreadAgg = leads.reduce((n, l) => n + (l.wa?.unread || 0), 0);
  res.json({
    totalUnread: unreadAgg,
    conversations: leads.map((l) => ({
      leadId: l._id, name: l.name, phone: l.phone, assignedTo: l.assignedTo?.name || '',
      unread: l.wa?.unread || 0, lastMsgAt: l.wa?.lastMsgAt, lastMsgText: l.wa?.lastMsgText || '',
      lastMsgDir: l.wa?.lastMsgDir || '', aiMode: l.wa?.aiMode || 'off',
      windowOpen: wa.inWindow(l.wa?.lastInboundAt),
    })),
  });
});

// GET /api/wa/leads/:id/messages  — also marks the chat as read
exports.messages = asyncHandler(async (req, res) => {
  const lead = await accessibleLead(req, res); if (!lead) return;
  const filter = { tenantId: lead.tenantId, leadId: lead._id };
  if (req.query.before && !Number.isNaN(Date.parse(req.query.before))) filter.createdAt = { $lt: new Date(req.query.before) };
  const rows = await WaMessage.find(filter).sort({ createdAt: -1 }).limit(100).lean();
  if (lead.wa?.unread) await Lead.updateOne({ _id: lead._id }, { $set: { 'wa.unread': 0 } });
  res.json({
    lead: { _id: lead._id, name: lead.name, phone: lead.phone },
    aiMode: lead.wa?.aiMode || 'off',
    windowOpen: wa.inWindow(lead.wa?.lastInboundAt),
    messages: rows.reverse(),
  });
});

// POST /api/wa/leads/:id/messages  { text }
exports.send = asyncHandler(async (req, res) => {
  const lead = await accessibleLead(req, res); if (!lead) return;
  const text = String(req.body.text || '').trim();
  if (!text) return res.status(400).json({ message: 'Message is empty' });
  if (text.length > 1000) return res.status(400).json({ message: 'Message is too long (max 1000 characters)' });

  if (!wa.inWindow(lead.wa?.lastInboundAt)) {
    return res.status(409).json({
      windowClosed: true,
      message: 'WhatsApp only allows free messages within 24 hours of the customer\'s last message. Call the lead, or wait for them to message first.',
    });
  }
  const conn = await wa.getConn(lead.tenantId);
  if (!conn) return res.status(400).json({ message: 'WhatsApp is not connected' });

  let sent;
  try { sent = await wa.sendText(conn, lead.phone, text); }
  catch (e) {
    await logMessage({ lead, direction: 'out', sender: 'staff', staff: req.user, text, failed: true, error: e.message });
    return res.status(502).json({ message: `WhatsApp could not send: ${e.message}` });
  }
  await logMessage({ lead, direction: 'out', sender: 'staff', staff: req.user, text, waMessageId: sent?.messages?.[0]?.id || '' });

  // A human is now talking -> the AI must not interrupt
  if (lead.wa?.aiMode === 'qualifying') {
    await Lead.updateOne({ _id: lead._id }, {
      $set: { 'wa.aiMode': 'off' },
      $push: { timeline: { type: 'ai_update', description: `${req.user.name} ne chat sambhal li — AI band` } },
    });
  }
  res.status(201).json({ ok: true });
});

// PATCH /api/wa/leads/:id/ai  { enabled: boolean }
exports.setAi = asyncHandler(async (req, res) => {
  const lead = await accessibleLead(req, res); if (!lead) return;
  const enabled = req.body.enabled === true;
  if (!enabled) {
    await Lead.updateOne({ _id: lead._id }, { $set: { 'wa.aiMode': 'off' } });
    return res.json({ aiMode: 'off' });
  }
  if (lead.visitorDate && (lead.visitStatus || 'upcoming') === 'upcoming') {
    return res.status(409).json({ message: 'A visit is already scheduled — the AI chat is not needed now.' });
  }
  const { startQualificationState } = require('../ai/qualify');
  const missing = await startQualificationState(lead);
  if (!missing) return res.status(409).json({ message: 'All custom fields are already filled.' });
  res.json({ aiMode: 'qualifying' });
});
