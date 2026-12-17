/** waLog.js — record every WhatsApp message with a lead (feeds the inbox). Never throws. */
const Lead = require('../models/Lead.model');
const WaMessage = require('../models/WaMessage.model');

const preview = (t) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 120);

async function logMessage({ lead, direction, sender, text, kind = 'text', staff = null, waMessageId = '', failed = false, error = '' }) {
  try {
    await WaMessage.create({
      tenantId: lead.tenantId, leadId: lead._id, direction, sender, kind,
      text: String(text || '').slice(0, 4000), staffId: staff?._id || null, staffName: staff?.name || '',
      waMessageId, failed, error: String(error || '').slice(0, 300),
    });
    if (!failed) {
      await Lead.updateOne({ _id: lead._id }, {
        $set: { 'wa.lastMsgAt': new Date(), 'wa.lastMsgText': preview(text), 'wa.lastMsgDir': direction },
        ...(direction === 'in' ? { $inc: { 'wa.unread': 1 } } : {}),
      });
    }
  } catch (e) { console.error('[waLog] failed:', e.message); }
}

module.exports = { logMessage };
