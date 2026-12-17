const mongoose = require('mongoose');

/** A WhatsApp message template created from the app and submitted to Meta for approval. */
const waTemplateSchema = new mongoose.Schema({
  tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', required: true, index: true },
  // Which AI message this template powers. 'custom' = not used by the AI automatically.
  purpose: {
    type: String, default: 'custom', index: true,
    enum: ['visit_scheduled', 'visit_rescheduled', 'visit_ready', 'visit_apology', 'visit_reminder', 'custom'],
  },
  name: { type: String, required: true, trim: true },          // Meta name: a-z 0-9 _
  language: { type: String, default: 'hi', trim: true },
  category: { type: String, default: 'UTILITY' },              // Meta may re-categorise on review
  body: { type: String, required: true },
  buttons: { type: [String], default: [] },                    // quick-reply labels
  examples: { type: [String], default: [] },                   // sample value for {{1}}, {{2}}…
  metaId: { type: String, default: '' },
  status: {
    type: String, default: 'PENDING',
    enum: ['PENDING', 'APPROVED', 'REJECTED', 'PAUSED', 'DISABLED', 'FLAGGED', 'DELETED'],
  },
  rejectedReason: { type: String, default: '' },
  lastSyncedAt: { type: Date, default: null },
}, { timestamps: true });

waTemplateSchema.index({ tenantId: 1, name: 1, language: 1 }, { unique: true });

module.exports = mongoose.models.WaTemplate || mongoose.model('WaTemplate', waTemplateSchema);
