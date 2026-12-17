const mongoose = require('mongoose');

/** One WhatsApp message with a lead (either direction) — powers the in-app chat inbox. */
const waMessageSchema = new mongoose.Schema({
  tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', required: true },
  leadId:   { type: mongoose.Schema.Types.ObjectId, ref: 'Lead', required: true },
  direction: { type: String, enum: ['in', 'out'], required: true },
  sender:   { type: String, enum: ['lead', 'ai', 'staff'], required: true },
  staffId:  { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  staffName: { type: String, default: '' },
  kind:     { type: String, enum: ['text', 'media', 'template', 'buttons'], default: 'text' },
  text:     { type: String, default: '' },
  waMessageId: { type: String, default: '' },
  failed:   { type: Boolean, default: false },
  error:    { type: String, default: '' },
}, { timestamps: { createdAt: true, updatedAt: false } });

waMessageSchema.index({ tenantId: 1, leadId: 1, createdAt: -1 });

module.exports = mongoose.models.WaMessage || mongoose.model('WaMessage', waMessageSchema);
