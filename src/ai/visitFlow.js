/**
 * visitFlow.js — everything that happens around a site visit:
 *
 *   1. onVisitScheduled()  -> AI messages the LEAD (Hindi) once the visit has a site visitor.
 *   2. sendVisitorPrompt() -> asks the SITE VISITOR "will you go?" (app popup/push + WhatsApp).
 *   3. confirmVisit()      -> YES: tells the lead to be ready + notifies everyone.
 *   4. askReason()/declineVisit() -> NO: asks reason, apologises to the lead, cancels the slot,
 *                                    notifies everyone so the team can reschedule.
 *
 * Every state change is an atomic findOneAndUpdate on the Lead, so a double tap, a Meta webhook retry
 * or two server instances can never send the same message twice.
 */
const Lead = require('../models/Lead.model');
const User = require('../models/User.model');
const groq = require('./groq');
const wa = require('./whatsapp');
const { allTenantUsers, adminsAndOwner, notifyUsers } = require('./notify');
const { logMessage } = require('./waLog');

const clip = (v, n) => String(v || '').trim().slice(0, n);
const slotKeyOf = (l) => [l.visitorDate || '', l.visitorTime || '', String(l.visitAssignedTo || '')].join('|');
const isActiveVisit = (l) => !!(l.visitorDate && l.visitAssignedTo && (l.visitStatus || 'upcoming') === 'upcoming');
const whenText = (l) => `${l.visitorDate}${l.visitorTime ? ` ${l.visitorTime}` : ''}`;

// ─── AI copy (Hindi) with safe static fallbacks ──────────────────────────────

const SYSTEM_LEAD_MSG = [
  'Tum ek company ke professional WhatsApp assistant ho. Customer ko HINDI (Devanagari) me chhota, vinamr aur professional message likho.',
  'Rules: 2 se 4 chhote vaakya. Sirf diye gaye facts use karo - koi nayi baat, vaada, price ya jagah mat banao.',
  'Customer ko "आप" kehkar address karo. Maximum 1 emoji. Koi link nahi. Khud ko AI/bot mat batao.',
  'Output: sirf message ka text, aur kuch nahi (koi quotes ya explanation nahi).',
].join('\n');

const FALLBACK = {
  scheduled: (c) => `नमस्ते ${c.lead} जी, आपका साइट विजिट ${c.date}${c.time ? ` को ${c.time}` : ''} के लिए शेड्यूल हो गया है। हमारे साइट विज़िटर ${c.sv} आपसे मिलेंगे। धन्यवाद!`,
  rescheduled: (c) => `नमस्ते ${c.lead} जी, आपका साइट विजिट अब ${c.date}${c.time ? ` को ${c.time}` : ''} के लिए शेड्यूल किया गया है। हमारे साइट विज़िटर ${c.sv} आपसे मिलेंगे। धन्यवाद!`,
  ready: (c) => `नमस्ते ${c.lead} जी, आपका साइट विजिट ${c.date}${c.time ? ` को ${c.time}` : ''} पर है। हमारे साइट विज़िटर ${c.sv} आपसे मिलने के लिए तैयार हैं, कृपया आप भी तैयार रहें। क्या आप विजिट के लिए आ रहे हैं?`,
  apology: (c) => `नमस्ते ${c.lead} जी, ${c.phrase || 'एक अपरिहार्य कारण'} के कारण हम तय समय पर आपका साइट विजिट नहीं कर पा रहे हैं। असुविधा के लिए हमें खेद है। हमारी टीम जल्द ही नए शेड्यूल के लिए आपसे संपर्क करेगी।`,
};

const KIND_HINT = {
  scheduled: 'Customer ka site visit schedule ho gaya hai. Unhe date, time aur site visitor ka naam batao.',
  rescheduled: 'Customer ka site visit naye date/time par schedule kiya gaya hai. Naya date, time aur site visitor ka naam batao.',
  ready: 'Site visitor ne visit confirm kar diya hai. Customer ko batao ki unka site visit hai aur unhe ready/tayyar rehna hai. Site visitor ka naam, date aur time batao. Aakhir me poochho ki kya wo visit ke liye aa rahe hain (Haan/Nahi ke buttons message ke neeche lage honge).',
};

async function composeLeadText(kind, ctx) {
  const fallback = FALLBACK[kind](ctx);
  if (!groq.isConfigured()) return fallback;
  try {
    const user = [
      KIND_HINT[kind],
      `Customer ka naam: ${ctx.lead}`,
      `Site visitor ka naam: ${ctx.sv}`,
      `Date: ${ctx.date}`,
      ctx.time ? `Time: ${ctx.time}` : 'Time: (abhi tay nahi)',
    ].join('\n');
    const text = await groq.chat(
      [{ role: 'system', content: SYSTEM_LEAD_MSG }, { role: 'user', content: user }],
      { temperature: 0.5, maxTokens: 250 },
    );
    const clean = text.replace(/^["'`]+|["'`]+$/g, '').trim();
    // Guard: must be sane and must actually mention the visitor's name (that is the whole point)
    if (clean.length < 20 || clean.length > 700 || clean.includes('{') || !clean.includes(ctx.sv)) return fallback;
    return clean;
  } catch (e) {
    console.error('[visitFlow] Groq compose failed, using fallback:', e.message);
    return fallback;
  }
}

/** Raw reason from the visitor -> polite, non-revealing apology (+ short phrase for the approved template). */
async function beautifyReason(reason, leadName) {
  const fb = { phrase: 'एक अपरिहार्य कारण', message: FALLBACK.apology({ lead: leadName }) };
  if (!groq.isConfigured()) return fb;
  try {
    const out = await groq.chatJSON([
      {
        role: 'system',
        content: [
          'Tum ek company ke professional WhatsApp assistant ho. Site visitor apna visit nahi kar paa raha. Uska asli kaaran (reason) diya jayega.',
          'Reason ko customer ke liye ek vinamr, professional HINDI (Devanagari) maafi-message me badlo.',
          'Rules: Reason ko thoda saaf-suthra aur sammanjanak banao, lekin personal/sensitive details ya kisi ko doshi mat thehrao. Koi naya jhooth mat gadho.',
          'Kisi specific nayi date/time ka vaada mat karo. Message me ye zaroor ho: "hamari team jaldi hi naye schedule ke liye aapse sampark karegi" (Hindi me). Customer ko "आप" kaho.',
          'JSON do: {"phrase": "...", "message": "..."}',
          '"phrase" = reason ka chhota noun-phrase (max 7 shabd, Devanagari), jo is vaakya me fit ho: "<phrase> के कारण हम visit nahi kar paa rahe". Jaise "अचानक आई एक आवश्यक परिस्थिति".',
          '"message" = poora 2-3 vaakya ka maafi message, customer ka naam shuru me.',
        ].join('\n'),
      },
      { role: 'user', content: `Customer ka naam: ${leadName}\nSite visitor ka reason: ${clip(reason, 400)}` },
    ], { temperature: 0.4, maxTokens: 350 });
    const phrase = clip(out?.phrase, 60).replace(/[\r\n\t]+/g, ' ');
    const message = clip(out?.message, 700);
    return {
      phrase: phrase.length >= 3 ? phrase : fb.phrase,
      message: message.length >= 30 && !message.includes('{') ? message : fb.message,
    };
  } catch (e) {
    console.error('[visitFlow] Groq beautify failed, using fallback:', e.message);
    return fb;
  }
}

// ─── Messaging the lead ──────────────────────────────────────────────────────

/** Sends the AI message to the lead. On failure the team is told, so nothing fails silently. */
async function sendLeadMessage(conn, lead, kind, ctx, aiText, extra = {}) {
  let tplInfo = await wa.templateFor(lead.tenantId, `visit_${kind}`);
  if (!tplInfo && kind === 'rescheduled') tplInfo = await wa.templateFor(lead.tenantId, 'visit_scheduled');
  const params = kind === 'apology'
    ? [ctx.lead, ctx.phrase || 'एक अपरिहार्य कारण']
    : [ctx.lead, ctx.sv, ctx.date, ctx.time || '-'];

  const res = await wa.sendSmart(conn, lead.phone, lead.wa?.lastInboundAt, {
    text: aiText,
    buttons: extra.buttons,
    template: tplInfo ? { name: tplInfo.name, language: tplInfo.language, params, quickReplies: extra.quickReplies } : null,
  });

  await logMessage({
    lead, direction: 'out', sender: 'ai', kind: res.ok ? (res.mode === 'template' ? 'template' : res.mode === 'buttons' ? 'buttons' : 'text') : 'text',
    text: res.ok && res.mode === 'template' ? `[Template] ${aiText}` : aiText, waMessageId: res.id || '', failed: !res.ok, error: res.error || '',
  });
  if (res.ok) {
    await Lead.updateOne({ _id: lead._id }, {
      $set: { 'wa.lastAiVisitMsgAt': new Date() },
      $push: {
        'wa.convo': { $each: [{ role: 'ai', text: aiText, at: new Date() }], $slice: -20 },
        timeline: { type: 'ai_update', description: `AI ne lead ko WhatsApp par ${kind} message bheja (${res.mode === 'template' ? 'template' : 'chat'})` },
      },
    });
  } else {
    await notifyUsers(lead.tenantId, await adminsAndOwner(lead), {
      title: '⚠️ WhatsApp message nahi gaya',
      body: `${lead.name} ko visit ka message nahi bhej paye: ${res.error}. Kripya call karke bata dein.`,
      data: { type: 'wa_failed', leadId: String(lead._id) }, type: 'warning',
    });
  }
  return res;
}

/**
 * Call after a visit date/time is saved OR a site visitor is (re)assigned. Safe to call many times:
 * the lead is messaged once per (date|time|visitor) slot, and only once a visitor is assigned.
 */
async function onVisitScheduled(leadId) {
  try {
    const lead = await Lead.findById(leadId).lean();
    if (!lead || lead.isDeleted || !isActiveVisit(lead)) return;

    const key = slotKeyOf(lead);
    if (lead.visitLeadMsgKey === key) return;
    const claimed = await Lead.findOneAndUpdate(
      { _id: lead._id, visitLeadMsgKey: { $ne: key } },
      { $set: { visitLeadMsgKey: key } },
    );
    if (!claimed) return;

    // The visit is fixed -> the qualification chat is over ("AI band")
    if (lead.wa?.aiMode === 'qualifying') {
      await Lead.updateOne({ _id: lead._id }, { $set: { 'wa.aiMode': 'off' } });
    }

    const conn = await wa.getConn(lead.tenantId);
    if (!conn) return;                                   // WhatsApp not connected for this tenant

    const sv = await User.findOne({ _id: lead.visitAssignedTo, tenantId: lead.tenantId }).select('name').lean();
    if (!sv) return;

    const kind = lead.visitLeadMsgKey ? 'rescheduled' : 'scheduled';
    const ctx = { lead: lead.name, sv: sv.name, date: lead.visitorDate, time: lead.visitorTime || '' };
    const text = await composeLeadText(kind, ctx);
    await sendLeadMessage(conn, lead, kind, ctx, text);
  } catch (e) {
    console.error('[visitFlow] onVisitScheduled failed:', e.message);
  }
}

/**
 * A visit was cancelled by staff (My Visits / admin). If the lead had been told about it, apologise
 * (once per slot) with the cleaned-up reason. Safe to call repeatedly.
 */
async function onVisitCancelled(leadId, rawReason) {
  try {
    const lead = await Lead.findById(leadId).lean();
    if (!lead || lead.isDeleted || !lead.visitLeadMsgKey || lead.visitCancelMsgKey === lead.visitLeadMsgKey) return;
    const claimed = await Lead.findOneAndUpdate(
      { _id: lead._id, visitCancelMsgKey: { $ne: lead.visitLeadMsgKey } },
      { $set: { visitCancelMsgKey: lead.visitLeadMsgKey } },
    );
    if (!claimed) return;
    const conn = await wa.getConn(lead.tenantId);
    if (!conn) return;
    const { phrase, message } = await beautifyReason(rawReason || 'koi zaroori kaaran', lead.name);
    await sendLeadMessage(conn, lead, 'apology', { lead: lead.name, sv: lead.visitAssignedName || '', phrase }, message);
  } catch (e) { console.error('[visitFlow] onVisitCancelled failed:', e.message); }
}

// ─── Asking the site visitor ─────────────────────────────────────────────────

async function sendVisitorPrompt(lead, sv, conn, { whatsapp = true } = {}) {
  const id = String(lead._id);
  const title = '📍 Site visit confirm karein';
  const body = `${lead.name} ke saath ${whenText(lead)} par site visit hai. Kya aap visit karenge?`;

  await notifyUsers(lead.tenantId, [sv], {
    title, body, type: 'alert',
    data: { type: 'visit_confirm_prompt', leadId: id },
  });

  if (!whatsapp) return { ok: true, skipped: true };
  if (!conn || !sv.phone) return { ok: false, error: 'no whatsapp connection or visitor phone' };
  const t = await wa.templateFor(lead.tenantId, 'visit_reminder');
  return wa.sendSmart(conn, sv.phone, sv.waLastInboundAt, {
    text: `नमस्ते ${sv.name} जी, ${lead.name} के साथ आपका साइट विजिट ${whenText(lead)} पर है। क्या आप विजिट करेंगे?`,
    buttons: [{ id: `VISIT_YES:${id}`, title: 'हाँ, जाऊँगा' }, { id: `VISIT_NO:${id}`, title: 'नहीं जा पाऊँगा' }],
    template: t
      ? {
        name: t.name, language: t.language,
        params: [sv.name, lead.name, lead.visitorDate, lead.visitorTime || '-'],
        quickReplies: [`VISIT_YES:${id}`, `VISIT_NO:${id}`],
      }
      : null,
  });
}

// ─── Answers ─────────────────────────────────────────────────────────────────

const ownVisit = (leadId, userId) => ({
  _id: leadId, visitAssignedTo: userId, isDeleted: false, visitStatus: { $nin: ['completed', 'cancelled'] },
});

/** Ask the LEAD "are you coming? Yes / No" (WhatsApp buttons or approved template). */
async function askLeadToConfirm(conn, lead, svName) {
  const id = String(lead._id);
  const ctx = { lead: lead.name, sv: svName, date: lead.visitorDate, time: lead.visitorTime || '' };
  return sendLeadMessage(conn, lead, 'ready', ctx, await composeLeadText('ready', ctx), {
    buttons: [{ id: `LEAD_YES:${id}`, title: 'हाँ, आऊँगा' }, { id: `LEAD_NO:${id}`, title: 'नहीं आ पाऊँगा' }],
    quickReplies: [`LEAD_YES:${id}`, `LEAD_NO:${id}`],
  });
}

/** SITE VISITOR said YES. Now the lead is asked. Returns { ok, already?, code? } */
async function confirmVisit(leadId, userId, via) {
  const lead = await Lead.findOne(ownVisit(leadId, userId)).lean();
  if (!lead) return { ok: false, code: 'not_found' };
  const key = slotKeyOf(lead);
  if (lead.visitConf?.slotKey === key && ['sv_confirmed', 'confirmed'].includes(lead.visitConf.state)) return { ok: true, already: true, lead };
  if (lead.visitConf?.slotKey !== key) return { ok: false, code: 'not_asking' };

  const now = new Date();
  const upd = await Lead.findOneAndUpdate(
    { _id: lead._id, 'visitConf.slotKey': key, 'visitConf.state': { $in: ['asking', 'awaiting_reason'] } },
    {
      $set: {
        'visitConf.state': 'sv_confirmed', 'visitConf.answeredAt': now, 'visitConf.answerVia': via, 'visitConf.reason': '',
        'visitConf.leadPromptCount': 1, 'visitConf.lastLeadPromptAt': now,
      },
      $push: { timeline: { type: 'visit_update', description: `Site visitor ${lead.visitAssignedName} ne visit confirm kiya (${via}) — lead ka confirmation baaki` } },
    },
    { new: true },
  ).lean();
  if (!upd) return { ok: true, already: true, lead };

  const sv = await User.findById(userId).select('name').lean();
  const svName = sv?.name || lead.visitAssignedName;

  // Team gets a light heads-up; the big "confirmed" notification waits for BOTH sides.
  await notifyUsers(lead.tenantId, await adminsAndOwner(lead), {
    title: '👍 Site visitor ne confirm kiya',
    body: `${svName} ready hai (${lead.name}, ${whenText(lead)}). Ab lead ka confirmation maanga ja raha hai.`,
    data: { type: 'visit_sv_confirmed', leadId: String(lead._id) }, type: 'info', excludeId: userId,
  });

  // Ask the lead
  try {
    const conn = await wa.getConn(lead.tenantId);
    if (conn) await askLeadToConfirm(conn, lead, svName);
  } catch (e) { console.error('[visitFlow] lead confirm-ask failed:', e.message); }

  return { ok: true, lead: upd };
}

const leadSlotQuery = (leadId) => ({ _id: leadId, isDeleted: false, visitStatus: { $nin: ['completed', 'cancelled'] } });

/** LEAD said YES -> both sides confirmed -> everyone is notified. */
async function leadConfirm(leadId, via = 'whatsapp') {
  const lead = await Lead.findOne(leadSlotQuery(leadId)).lean();
  if (!lead || lead.visitConf?.slotKey !== slotKeyOf(lead)) return { ok: false, code: 'not_found' };
  if (lead.visitConf.state === 'confirmed') return { ok: true, already: true, lead };
  const upd = await Lead.findOneAndUpdate(
    { _id: lead._id, 'visitConf.slotKey': lead.visitConf.slotKey, 'visitConf.state': 'sv_confirmed' },
    {
      $set: { 'visitConf.state': 'confirmed', 'visitConf.leadAnsweredAt': new Date() },
      $push: { timeline: { type: 'visit_update', description: `Lead ne visit confirm kiya (${via}) — dono taraf se confirmed` } },
    },
    { new: true },
  ).lean();
  if (!upd) return { ok: false, code: 'not_waiting' };

  await notifyUsers(lead.tenantId, await allTenantUsers(lead.tenantId), {
    title: '✅ Site visit confirmed (dono taraf se)',
    body: `Site visitor ${lead.visitAssignedName} ↔ Lead ${lead.name} — ${whenText(lead)}`,
    data: { type: 'visit_confirmed', leadId: String(lead._id) }, type: 'success',
  });
  return { ok: true, lead: upd };
}

/** LEAD said NO -> visit cancelled, everyone told, team reschedules. */
async function leadDecline(leadId, via = 'whatsapp') {
  const lead = await Lead.findOne(leadSlotQuery(leadId)).lean();
  if (!lead || lead.visitConf?.slotKey !== slotKeyOf(lead)) return { ok: false, code: 'not_found' };
  const upd = await Lead.findOneAndUpdate(
    { _id: lead._id, 'visitConf.slotKey': lead.visitConf.slotKey, 'visitConf.state': { $in: ['sv_confirmed', 'confirmed'] } },
    {
      $set: {
        'visitConf.state': 'declined', 'visitConf.leadAnsweredAt': new Date(), 'visitConf.reason': 'Lead ne visit se mana kiya',
        visitStatus: 'cancelled', visitCancelMsgKey: lead.visitLeadMsgKey || '',
        visitOutcome: { details: '', cancelReason: 'Lead declined the visit', closedAt: new Date() },
      },
      $push: {
        visitHistory: { action: 'cancelled', date: lead.visitorDate, time: lead.visitorTime || '', note: `Lead declined the visit (${via})`, byName: lead.name },
        timeline: { type: 'visit_update', description: `Lead ne visit se mana kiya (${via})` },
      },
    },
    { new: true },
  ).lean();
  if (!upd) return { ok: false, code: 'not_waiting' };

  await notifyUsers(lead.tenantId, await allTenantUsers(lead.tenantId), {
    title: '❌ Lead ne site visit se mana kiya',
    body: `${lead.name} visit (${whenText(lead)}) ke liye nahi aa paayenge. ${lead.visitAssignedName} ko ab jaane ki zaroorat nahi — naya schedule banayein.`,
    data: { type: 'visit_declined_by_lead', leadId: String(lead._id) }, type: 'warning',
  });
  return { ok: true, lead: upd };
}

/**
 * Cron helper for a lead who has not answered yet (state sv_confirmed):
 *   T-60 min  -> ask once more      T-30 min -> alert admins + telecaller
 */
async function chaseLead(lead, visitMs, nowMs) {
  const c = lead.visitConf || {};
  const key = c.slotKey;
  if (nowMs >= visitMs - 60 * 60000 && (c.leadPromptCount || 0) < 2) {
    const claimed = await Lead.findOneAndUpdate(
      {
        _id: lead._id, 'visitConf.slotKey': key, 'visitConf.state': 'sv_confirmed', 'visitConf.leadPromptCount': { $lt: 2 },
        $or: [{ 'visitConf.lastLeadPromptAt': null }, { 'visitConf.lastLeadPromptAt': { $lte: new Date(nowMs - 25 * 60000) } }],
      },
      { $set: { 'visitConf.lastLeadPromptAt': new Date(nowMs) }, $inc: { 'visitConf.leadPromptCount': 1 } },
      { new: true },
    ).lean();
    if (claimed) {
      const conn = await wa.getConn(lead.tenantId);
      if (conn) await askLeadToConfirm(conn, claimed, claimed.visitAssignedName);
    }
  }
  if (nowMs >= visitMs - 30 * 60000 && !c.leadEscalatedAt) {
    const esc = await Lead.findOneAndUpdate(
      { _id: lead._id, 'visitConf.slotKey': key, 'visitConf.state': 'sv_confirmed', 'visitConf.leadEscalatedAt': null },
      { $set: { 'visitConf.leadEscalatedAt': new Date() } },
    );
    if (esc) {
      await notifyUsers(lead.tenantId, await adminsAndOwner(lead), {
        title: '⏰ Lead ne confirm nahi kiya',
        body: `${lead.name} ne ${lead.visitorTime} ke visit par abhi tak jawab nahi diya. Ek baar call kar lein.`,
        data: { type: 'lead_unconfirmed', leadId: String(lead._id) }, type: 'warning',
      });
    }
  }
}

/** NO (step 1): remember that the next thing the visitor sends is the reason. */
async function askReason(leadId, userId) {
  const lead = await Lead.findOne(ownVisit(leadId, userId)).lean();
  if (!lead) return { ok: false, code: 'not_found' };
  const key = slotKeyOf(lead);
  if (lead.visitConf?.slotKey !== key) return { ok: false, code: 'not_asking' };
  if (lead.visitConf.state === 'awaiting_reason') return { ok: true, lead };
  const upd = await Lead.findOneAndUpdate(
    { _id: lead._id, 'visitConf.slotKey': key, 'visitConf.state': 'asking' },
    { $set: { 'visitConf.state': 'awaiting_reason' } },
    { new: true },
  ).lean();
  return upd ? { ok: true, lead: upd } : { ok: false, code: 'not_asking' };
}

/** NO (step 2): reason received -> cancel slot, apologise to lead, tell everyone. */
async function declineVisit(leadId, userId, rawReason, via) {
  const reason = clip(rawReason, 500);
  if (reason.length < 3) return { ok: false, code: 'reason_required' };

  const lead = await Lead.findOne(ownVisit(leadId, userId)).lean();
  if (!lead) return { ok: false, code: 'not_found' };
  const key = slotKeyOf(lead);
  if (lead.visitConf?.slotKey !== key) return { ok: false, code: 'not_asking' };

  const sv = await User.findById(userId).select('name').lean();
  const svName = sv?.name || lead.visitAssignedName;

  const upd = await Lead.findOneAndUpdate(
    { _id: lead._id, 'visitConf.slotKey': key, 'visitConf.state': { $in: ['asking', 'awaiting_reason'] } },
    {
      $set: {
        'visitConf.state': 'declined', 'visitConf.answeredAt': new Date(), 'visitConf.answerVia': via, 'visitConf.reason': reason,
        visitStatus: 'cancelled', visitCancelMsgKey: lead.visitLeadMsgKey || '',
        visitOutcome: { details: '', cancelReason: `Site visitor declined: ${reason}`, closedAt: new Date(), closedBy: userId },
      },
      $push: {
        visitHistory: { action: 'cancelled', date: lead.visitorDate, time: lead.visitorTime || '', note: `Site visitor declined: ${reason}`, by: userId, byName: svName },
        timeline: { type: 'visit_update', description: `Site visitor ${svName} ne visit decline kiya — ${reason}` },
      },
    },
    { new: true },
  ).lean();
  if (!upd) return { ok: true, already: true };

  await notifyUsers(lead.tenantId, await allTenantUsers(lead.tenantId), {
    title: '❌ Site visit declined',
    body: `${svName} ne ${lead.name} ka visit decline kiya — ${reason}. Naya schedule banana hai.`,
    data: { type: 'visit_declined', leadId: String(lead._id) }, type: 'warning', excludeId: userId,
  });

  try {
    const conn = await wa.getConn(lead.tenantId);
    if (conn) {
      const { phrase, message } = await beautifyReason(reason, lead.name);
      await sendLeadMessage(conn, lead, 'apology', { lead: lead.name, sv: svName, phrase }, message);
    }
  } catch (e) { console.error('[visitFlow] apology failed:', e.message); }

  return { ok: true, lead: upd };
}

module.exports = {
  slotKeyOf, isActiveVisit, whenText,
  onVisitScheduled, onVisitCancelled, sendVisitorPrompt, confirmVisit, askReason, declineVisit,
  leadConfirm, leadDecline, chaseLead, askLeadToConfirm,
};
