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
exports.Message = make('WaMessage', { tenantId: tenant, phone: String, wamid: String, direction: String, text: String },
  [{ wamid: 1 }, { unique: true, sparse: true }], [{ tenantId: 1, phone: 1, createdAt: -1 }]);
exports.Event = make('WaEvent', { tenantId: tenant, result: String, phone: String },
  [{ tenantId: 1, createdAt: -1 }]);
