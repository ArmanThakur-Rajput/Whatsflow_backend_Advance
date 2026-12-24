const { Schema, model } = require('mongoose');
const tenant = { type: Schema.Types.ObjectId, ref: 'Account', required: true };
const make = (name, fields, ...indexes) => {
  const s = new Schema(fields, { timestamps: true });
  indexes.forEach(([i, o]) => s.index(i, o));
  return model(name, s);
};
exports.Config = make('WaConfig', { tenantId: { ...tenant, unique: true }, wabaId: String,
  phoneNumberId: { type: String, unique: true }, token: String, previousUrl: String,
  aiEnabled: { type: Boolean, default: true } });   // chatbot that fills empty custom fields
exports.Contact = make('WaContact', { tenantId: tenant, phone: String, waId: String,
  leadId: { type: Schema.Types.ObjectId, ref: 'Lead' }, lastInboundAt: Date, lastPushAt: Date,
  optedOut: { type: Boolean, default: false } }, [{ tenantId: 1, phone: 1 }, { unique: true }]);
exports.Message = make('WaMessage', { tenantId: tenant, phone: String, wamid: String, direction: String, text: String,
  // chat media: text | image | video | audio | document | sticker | location | contacts | unsupported
  type: { type: String, default: 'text' }, caption: String,
  media: { key: String, mimeType: String, filename: String, size: Number },   // key = private R2 object key
  location: { latitude: Number, longitude: Number, name: String, address: String },
  contacts: [{ _id: false, name: String, phones: [String] }],
  status: String, broadcastId: { type: Schema.Types.ObjectId, ref: 'WaBroadcast' },
  pick: { _id: false, id: String },          // id of the list row / button the customer tapped (interactive reply)
  ai: { type: Boolean, default: false } },   // true = sent by the chatbot
  [{ wamid: 1 }, { unique: true, sparse: true }], [{ tenantId: 1, phone: 1, createdAt: -1 }]);
exports.Event = make('WaEvent', { tenantId: tenant, result: String, phone: String },
  [{ tenantId: 1, createdAt: -1 }]);
exports.Broadcast = make('WaBroadcast', { tenantId: tenant, name: String, templateName: String, language: String,
  total: { type: Number, default: 0 }, sent: { type: Number, default: 0 }, delivered: { type: Number, default: 0 },
  read: { type: Number, default: 0 }, failed: { type: Number, default: 0 },
  status: { type: String, default: 'sending' }, error: String }, [{ tenantId: 1, createdAt: -1 }]);

// ---- WhatsApp chatbot (fills empty custom fields) ----
// One per customer chat: what the bot filled, what it is waiting for, and how it is going.
const sess = new Schema({
  tenantId: tenant, phone: String, leadId: { type: Schema.Types.ObjectId, ref: 'Lead' },
  status: { type: String, enum: ['active', 'completed', 'stalled'], default: 'active' },
  // agent state: qualify -> offered (property proposed) -> visit_asked (link sent) -> visit_booked | closed
  // intent (are you looking for a property?) -> qualify (type, budget, location) -> closed (closing message sent; the bot still answers normal messages)
  // offered / visit_asked / visit_booked belong to the old property-offer flow and are treated as closed
  stage: { type: String, enum: ['intent', 'qualify', 'offered', 'visit_asked', 'visit_booked', 'closed'], default: 'intent' },
  intentAsked: { type: Boolean, default: false },              // "are you looking for a property?" was asked
  introduced: { type: Boolean, default: false },
  wants: Schema.Types.Mixed,                                   // { location, type, bhk, intent, max_budget } as the customer told us
  offeredProperty: Schema.Types.ObjectId,
  visitProperty: Schema.Types.ObjectId,                        // the property the customer got the link for (the visit is booked for it)
  candidates: [Schema.Types.ObjectId],                         // other matches, offered one by one if the customer says no
  declined: [Schema.Types.ObjectId],
  shared: [{ _id: false, propertyId: Schema.Types.ObjectId, label: String, at: Date }],   // links sent
  visitDate: String,                                           // ISO date the customer gave while we still wait for the time
  visit: { _id: false, date: String, time: String, label: String },                      // the booked site visit
  lang: { type: String, default: 'en' },   // en | hinglish: language the customer writes in
  pendingKey: String,                 // custom-field key we asked for last
  pendingRole: String,                // type | budget | location: what we asked last when no CRM field is behind the question
  budgetCustom: { type: Boolean, default: false },   // customer tapped "type my own budget": ask the budget as plain text
  budgetAsked: { type: Boolean, default: false },   // budget question was asked once (a customer who ignores it still gets offers)
  visitRequested: { type: Boolean, default: false },   // the customer asked for a site visit (booking does not wait for a link)
  searchKey: String,                  // requirement snapshot of the last property search, so the same search is not repeated
  asks: { type: Number, default: 0 }, // times in a row we asked for pendingKey without an answer
  lastAskedAt: Date,
  lastProcessedMsg: Schema.Types.ObjectId,   // _id of the newest customer message the bot has already read
  lastActivityAt: { type: Date, default: Date.now },
  total: { type: Number, default: 0 }, done: { type: Number, default: 0 },
  filled: [{ _id: false, key: String, label: String, value: Schema.Types.Mixed, at: Date }],
}, { timestamps: true });
sess.index({ tenantId: 1, phone: 1 }, { unique: true });
sess.index({ tenantId: 1, lastActivityAt: -1 });
exports.AiSession = model('WaAiSession', sess);

// Durable queue: survives restarts and Groq rate limits (the worker retries until it goes through).
const job = new Schema({
  tenantId: tenant, phone: String,
  status: { type: String, enum: ['pending', 'running', 'done', 'skipped', 'failed'], default: 'pending' },
  stage: { type: String, enum: ['extract', 'send'], default: 'extract' },
  runAt: { type: Date, default: Date.now }, lockedAt: Date,
  attempts: { type: Number, default: 0 }, lastError: String, note: String,
  replyText: String, replyUi: String, nextKey: String, closing: Boolean, notifyTitle: String, notifyMsg: String,   // saved between the "think" step and the "send" step
}, { timestamps: true });
job.index({ status: 1, runAt: 1 });
job.index({ tenantId: 1, phone: 1, status: 1 });
job.index({ createdAt: 1 }, { expireAfterSeconds: 3 * 24 * 3600 });
exports.AiJob = model('WaAiJob', job);
