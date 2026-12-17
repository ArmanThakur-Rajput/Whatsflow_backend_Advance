/**
 * visitReminderCron.js — "visit se 2 ghante pehle, har 20 minute me" the site visitor gets asked
 * (app popup/push + WhatsApp) whether he will do the visit, until he answers or the visit starts.
 *
 *   T-120 min  prompt #1
 *   T-100      prompt #2  ... every 20 min ...
 *   T-60       prompt #4  -> if STILL unanswered, admins + telecaller are alerted once
 *   T-0        stops
 *
 * Runs every minute. Each prompt is claimed atomically on the Lead, so restarts / several server
 * instances never double-send. A visit created inside the last 2 hours starts prompting immediately.
 */
const cron = require('node-cron');
const Lead = require('../models/Lead.model');
const User = require('../models/User.model');
const wa = require('./whatsapp');
const { visitAtUTC } = require('../utils/visitStatus');
const { notifyUsers, adminsAndOwner } = require('./notify');
const { slotKeyOf, sendVisitorPrompt, chaseLead } = require('./visitFlow');

const IST_MS = 5.5 * 3600000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const START_BEFORE_MS = 120 * 60000;
const GAP_MIN = Math.max(5, parseInt(process.env.VISIT_PROMPT_GAP_MIN, 10) || 20);   // app popup / push gap
const GAP_MS = GAP_MIN * 60000;
const WA_EVERY_N = Math.max(1, parseInt(process.env.VISIT_WA_EVERY_N, 10) || 1);  // send WhatsApp on every Nth prompt (cost control)
const FIRST_PROMPT_DELAY_MS = 30 * 60000;   // don't ask right after the slot was booked
const GAP_TOLERANCE_MS = 30000;      // cron jitter
const ESCALATE_AT_PROMPT = 4;

const dateVariants = (offsetDays) => {
  const ist = new Date(Date.now() + IST_MS + offsetDays * 86400000);
  const dd = String(ist.getUTCDate()).padStart(2, '0');
  const s = `${dd} ${MONTHS[ist.getUTCMonth()]} ${ist.getUTCFullYear()}`;
  return s.startsWith('0') ? [s, s.slice(1)] : [s];
};

async function runOnce() {
  const now = Date.now();
  const leads = await Lead.find({
    visitorDate: { $in: [...dateVariants(0), ...dateVariants(1)] },   // tomorrow too: 12:30 AM visits
    visitorTime: { $nin: ['', null] },
    visitAssignedTo: { $ne: null },
    isDeleted: false,
    visitStatus: { $nin: ['completed', 'cancelled'] },
  }).lean();

  for (const lead of leads) {
    try {
      const at = visitAtUTC(lead.visitorDate, lead.visitorTime);
      if (!at) continue;
      const t = at.getTime();
      if (now >= t || now < t - START_BEFORE_MS) continue;

      const key = slotKeyOf(lead);
      let conf = lead.visitConf || {};

      // New / changed slot -> fresh confirmation cycle
      if (conf.slotKey !== key) {
        const reset = await Lead.findOneAndUpdate(
          { _id: lead._id, 'visitConf.slotKey': { $ne: key } },
          { $set: { visitConf: { slotKey: key, state: 'asking', promptCount: 0, lastPromptAt: null, escalatedAt: null, answeredAt: null, answerVia: '', reason: '' } } },
        );
        if (!reset) continue;               // another instance did it; next minute we continue
        conf = { slotKey: key, state: 'asking', promptCount: 0 };
      }
      if (conf.state === 'sv_confirmed') { await chaseLead(lead, t, now); continue; }   // visitor said yes, waiting for the lead
      if (conf.state !== 'asking') continue;   // confirmed / declined / awaiting_reason -> no more visitor prompts

      // Someone just booked this slot (often the visitor himself): let 30 minutes pass first,
      // unless the visit is almost here.
      if (lead.visitScheduledAt && now - new Date(lead.visitScheduledAt).getTime() < FIRST_PROMPT_DELAY_MS && t - now > 15 * 60000) continue;

      const claimed = await Lead.findOneAndUpdate(
        {
          _id: lead._id, 'visitConf.slotKey': key, 'visitConf.state': 'asking',
          $or: [{ 'visitConf.lastPromptAt': null }, { 'visitConf.lastPromptAt': { $lte: new Date(now - GAP_MS + GAP_TOLERANCE_MS) } }],
        },
        { $set: { 'visitConf.lastPromptAt': new Date(now) }, $inc: { 'visitConf.promptCount': 1 } },
        { new: true },
      ).lean();
      if (!claimed) continue;

      const sv = await User.findOne({ _id: lead.visitAssignedTo, tenantId: lead.tenantId, isActive: true })
        .select('name phone pushTokens waLastInboundAt').lean();
      if (!sv) continue;

      const conn = await wa.getConn(lead.tenantId);
      const res = await sendVisitorPrompt(claimed, sv, conn, { whatsapp: (claimed.visitConf.promptCount - 1) % WA_EVERY_N === 0 });
      if (!res.ok && claimed.visitConf.promptCount === 1) {
        console.warn(`[VisitReminder] WhatsApp prompt not sent for lead ${lead._id}: ${res.error}`);
      }

      // Still silent at prompt #4 (T-60) -> tell the team once
      if (claimed.visitConf.promptCount >= ESCALATE_AT_PROMPT && !claimed.visitConf.escalatedAt) {
        const esc = await Lead.findOneAndUpdate(
          { _id: lead._id, 'visitConf.escalatedAt': null, 'visitConf.state': 'asking' },
          { $set: { 'visitConf.escalatedAt': new Date() } },
        );
        if (esc) {
          await notifyUsers(lead.tenantId, await adminsAndOwner(lead), {
            title: '⏰ Site visitor ne jawab nahi diya',
            body: `${sv.name} ne ${lead.name} ke ${lead.visitorTime} wale visit ko abhi tak confirm nahi kiya.`,
            data: { type: 'visit_unconfirmed', leadId: String(lead._id) }, type: 'warning',
          });
        }
      }
    } catch (e) {
      console.error(`[VisitReminder] lead ${lead._id}:`, e.message);
    }
  }
}

function startVisitReminderCron() {
  cron.schedule('* * * * *', async () => {
    try { await runOnce(); } catch (e) { console.error('[VisitReminder] cron error:', e.message); }
  }, { timezone: 'UTC' });
  console.log('[VisitReminder] confirmation prompts (every minute, T-2h → every 20 min) registered');
}

module.exports = { startVisitReminderCron, runOnce };
