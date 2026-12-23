const { Schema, model } = require('mongoose');
const tenant = { type: Schema.Types.ObjectId, ref: 'Account', required: true };
const make = (name, fields, ...indexes) => {
  const s = new Schema(fields, { timestamps: true });
  indexes.forEach(([i, o]) => s.index(i, o));
  return model(name, s);
};
exports.Config = make('WaConfig', { tenantId: { ...tenant, unique: true }, wabaId: String,
  phoneNumberId: { type: String, unique: true }, token: String, previousUrl: String });
exports.Contact = make('WaContact', { tenantId: tenant, phone: String, waId: String,
  leadId: { type: Schema.Types.ObjectId, ref: 'Lead' }, lastInboundAt: Date, lastPushAt: Date,
  optedOut: { type: Boolean, default: false } }, [{ tenantId: 1, phone: 1 }, { unique: true }]);
exports.Message = make('WaMessage', { tenantId: tenant, phone: String, wamid: String, direction: String, text: String,
  // chat media: text | image | video | audio | document | sticker | location | contacts | unsupported
  type: { type: String, default: 'text' }, caption: String,
  media: { key: String, mimeType: String, filename: String, size: Number },   // key = private R2 object key
  location: { latitude: Number, longitude: Number, name: String, address: String },
  contacts: [{ _id: false, name: String, phones: [String] }],
  status: String, broadcastId: { type: Schema.Types.ObjectId, ref: 'WaBroadcast' } },
  [{ wamid: 1 }, { unique: true, sparse: true }], [{ tenantId: 1, phone: 1, createdAt: -1 }]);
exports.Event = make('WaEvent', { tenantId: tenant, result: String, phone: String },
  [{ tenantId: 1, createdAt: -1 }]);
exports.Broadcast = make('WaBroadcast', { tenantId: tenant, name: String, templateName: String, language: String,
  total: { type: Number, default: 0 }, sent: { type: Number, default: 0 }, delivered: { type: Number, default: 0 },
  read: { type: Number, default: 0 }, failed: { type: Number, default: 0 },
  status: { type: String, default: 'sending' }, error: String }, [{ tenantId: 1, createdAt: -1 }]);
