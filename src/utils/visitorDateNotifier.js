/**
 * visitorDateNotifier.js
 *
 * Rule: notify only when someone must act, or when someone ELSE changed something.
 *
 * CRON JOBS
 *  1. EVE            — 8 PM IST daily        → everyone, "visit tomorrow"
 *  2. PRE-VISIT      — every 10 min          → everyone, ~1 hour before the visit
 *  3. OUTCOME PROMPT — every 10 min          → "Did the visit happen?"
 *        #1  visit time + PROMPT_DELAY_MIN
 *        #2  next day 10 AM IST
 *        #3  visit time + 48 h
 *     Max 3 prompts per visit. Quiet hours (9 PM – 8 AM IST) hold prompts until morning.
 *
 * EVENT HELPER (called from the visit controller, not from cron)
 *  notifyVisitChange() — cancelled / rescheduled / booked → everyone (never the person who did it)
 *
 * SPAM CONTROL
 *  - If one person gets more than DIGEST_AFTER notifications of the same kind in one run,
 *    they get ONE digest ("3 visits need your update") instead.
 *  - Every send is claimed atomically on the Lead document, so restarts / multiple server
 *    instances can never send the same reminder twice. (No setTimeout — nothing is lost on restart.)
 *
 * NEW Lead fields (all optional, add to the schema):
 *   visitEveSent: Boolean, visitReminderSent: Boolean, visitPromptSent: Boolean (already exists),
 *   visitPromptCount: Number, visitLastPromptAt: Date
 * On RESCHEDULE the controller must spread RESET_VISIT_FLAGS into its $set
 * (and $unset visitLastPromptAt) so the new slot gets a fresh set of reminders.
 *
 * Push/in-app payload is always { type, leadId }:
 *   visit_eve | visit_reminder | visit_outcome_prompt | visit_digest
 *   | visit_cancelled | visit_rescheduled | visit_booked
 */

const cron = require('node-cron');
const Lead = require('../models/Lead.model');
const User = require('../models/User.model');
const Notification = require('../models/Notification.model');
const sendPushNotification = require('./sendPushNotification');
const { visitAtUTC, PROMPT_DELAY_MIN } = require('./visitStatus');

// Completed / cancelled visits never trigger anything (also matches old leads with no visitStatus).
const ACTIVE_VISIT = { visitStatus: { $nin: ['completed', 'cancelled'] } };

// TEMPORARILY OFF: the "Did the visit happen?" / "awaiting update" prompts (outcome prompts).
// Set to true to turn them back on. Note: when re-enabled, any visit from the last 7 days
// that is still not Completed/Cancelled will get its prompt(s) at that time.
const OUTCOME_PROMPTS_ENABLED = false;

const IST_MS = 5.5 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const PRE_VISIT_MIN = 60;          // reminder this many minutes before the visit
const MAX_PROMPTS = 3;             // outcome prompts per visit
const DIGEST_AFTER = 3;            // >3 of the same kind for one person → one digest
const QUIET_FROM = 21;             // 9 PM IST
const QUIET_TO = 8;                // 8 AM IST
const PROMPT_GAP_MS = 6 * HOUR;    // min gap between two prompts of the same visit

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Fields the reschedule handler must reset so the new slot gets fresh reminders.
const RESET_VISIT_FLAGS = {
  visitEveSent: false,
  visitReminderSent: false,
  visitPromptSent: false,
  visitPromptCount: 0,
};

// ─── Date helpers (IST) ──────────────────────────────────────────────────────

/** "DD MMM YYYY" for today + n days, in IST. (Pure UTC maths — no locale surprises.) */
function daysFromNowFormatted(n) {
  const ist = new Date(Date.now() + IST_MS + n * 24 * HOUR);
  const dd = String(ist.getUTCDate()).padStart(2, '0');
  return `${dd} ${MONTH_NAMES[ist.getUTCMonth()]} ${ist.getUTCFullYear()}`;
}

/** The app may store "5 Aug 2026" or "05 Aug 2026" — match both. */
function dateVariants(n) {
  const s = daysFromNowFormatted(n);
  return s.startsWith('0') ? [s, s.slice(1)] : [s];
}

function istHour() {
  return new Date(Date.now() + IST_MS).getUTCHours();
}

function isQuietHours() {
  const h = istHour();
  return h >= QUIET_FROM || h < QUIET_TO;
}

/** 10:00 AM IST on the day after `at`, as a UTC ms timestamp. */
function nextDay10amIST(at) {
  const d = new Date(at.getTime() + IST_MS);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 10, 0, 0) - IST_MS;
}

// ─── Recipients ──────────────────────────────────────────────────────────────

/** EVERY active user of the tenant (anyone who has the app) — admins, employees, all. */
async function getAllUsers(tenantId, cache) {
  const key = String(tenantId);
  if (!cache.has(key)) {
    cache.set(key, await User.find({ tenantId, isActive: true }).select('_id pushTokens').lean());
  }
  return cache.get(key);
}

const recipientsFor = (lead, cache) => getAllUsers(lead.tenantId, cache);

// ─── Delivery (in-app record + push) ─────────────────────────────────────────

/**
 * jobs: [{ tenantId, users: [user], title, body, data }]
 * digest: { type, title(n), body(jobs) } — used when one user has > DIGEST_AFTER jobs.
 */
async function deliver(jobs, digest) {
  if (!jobs.length) return;

  const buckets = new Map(); // userId → { user, tenantId, jobs[] }
  for (const job of jobs) {
    for (const u of job.users) {
      const k = String(u._id);
      if (!buckets.has(k)) buckets.set(k, { user: u, tenantId: job.tenantId, jobs: [] });
      buckets.get(k).jobs.push(job);
    }
  }

  const docs = [];
  const pushes = [];
  const add = (user, tenantId, title, body, data) => {
    docs.push({ tenantId, user: user._id, title, message: body, type: 'alert', broadcast: false, data });
    for (const t of user.pushTokens || []) pushes.push(sendPushNotification(t, title, body, data));
  };

  for (const { user, tenantId, jobs: list } of buckets.values()) {
    if (digest && list.length > DIGEST_AFTER) {
      add(user, tenantId, digest.title(list.length), digest.body(list), { type: digest.type });
    } else {
      for (const j of list) add(user, tenantId, j.title, j.body, j.data);
    }
  }

  if (docs.length) await Notification.insertMany(docs);
  await Promise.allSettled(pushes);
  console.log(`[VisitorNotifier] Delivered ${docs.length} notification(s) for ${jobs.length} job(s)`);
}

const namesPreview = (list) => {
  const names = [...new Set(list.map((j) => j.leadName))];
  return names.slice(0, 3).join(', ') + (names.length > 3 ? ` +${names.length - 3} more` : '');
};

// ─── 1. EVE — 8 PM IST, visit is tomorrow ────────────────────────────────────

async function sendEveNotifications() {
  const leads = await Lead.find({
    visitorDate: { $in: dateVariants(1) },
    isDeleted: false,
    visitEveSent: { $ne: true },
    ...ACTIVE_VISIT,
  }).select('_id name phone tenantId assignedTo visitorDate visitorTime').lean();

  if (!leads.length) return;
  const cache = new Map();
  const jobs = [];

  for (const lead of leads) {
    try {
      const claimed = await Lead.findOneAndUpdate(
        { _id: lead._id, visitEveSent: { $ne: true }, ...ACTIVE_VISIT },
        { $set: { visitEveSent: true } }
      );
      if (!claimed) continue;

      const timeLabel = lead.visitorTime ? ` at ${lead.visitorTime}` : '';
      jobs.push({
        tenantId: lead.tenantId,
        leadName: lead.name,
        users: await recipientsFor(lead, cache),
        title: `🔔 Visit tomorrow: ${lead.name}`,
        body: `${lead.name} (${lead.phone}) is scheduled to visit tomorrow${timeLabel}.`,
        data: { type: 'visit_eve', leadId: String(lead._id) },
      });
    } catch (err) {
      console.error(`[VisitorNotifier] Eve error for lead ${lead._id}:`, err.message);
    }
  }

  await deliver(jobs, {
    type: 'visit_digest',
    title: (n) => `🔔 ${n} visits tomorrow`,
    body: (list) => namesPreview(list),
  });
}

// ─── 2. PRE-VISIT — ~1 hour before (replaces the old setTimeout scheduler) ───

async function sendPreVisitReminders() {
  const leads = await Lead.find({
    visitorDate: { $in: [...dateVariants(0), ...dateVariants(1)] }, // tomorrow too: 12:30 AM visits
    visitorTime: { $nin: ['', null] },
    isDeleted: false,
    visitReminderSent: { $ne: true },
    ...ACTIVE_VISIT,
  }).select('_id name phone tenantId assignedTo visitorDate visitorTime').lean();

  if (!leads.length) return;
  const now = Date.now();
  const cache = new Map();
  const jobs = [];

  for (const lead of leads) {
    try {
      const at = visitAtUTC(lead.visitorDate, lead.visitorTime);
      if (!at) continue;
      const t = at.getTime();
      if (now >= t || now < t - PRE_VISIT_MIN * 60 * 1000) continue; // only inside the last hour

      const claimed = await Lead.findOneAndUpdate(
        { _id: lead._id, visitReminderSent: { $ne: true }, ...ACTIVE_VISIT },
        { $set: { visitReminderSent: true } }
      );
      if (!claimed) continue;

      jobs.push({
        tenantId: lead.tenantId,
        leadName: lead.name,
        users: await recipientsFor(lead, cache),
        title: `🗓️ Visit in 1 hour: ${lead.name}`,
        body: `${lead.name} (${lead.phone}) is visiting at ${lead.visitorTime} today.`,
        data: { type: 'visit_reminder', leadId: String(lead._id) },
      });
    } catch (err) {
      console.error(`[VisitorNotifier] Pre-visit error for lead ${lead._id}:`, err.message);
    }
  }

  // Time-critical → no quiet hours, no digest (each one matters).
  await deliver(jobs, null);
}

// ─── 3. OUTCOME PROMPT — "Did the visit happen?" (max 3 + escalation) ────────

function stageDue(count, at, lastAt, now) {
  const t = at.getTime();
  const gapOk = !lastAt || now - new Date(lastAt).getTime() >= PROMPT_GAP_MS;
  if (count === 0) return now >= t + PROMPT_DELAY_MIN * 60 * 1000;
  if (count === 1) return now >= nextDay10amIST(at) && gapOk;
  if (count === 2) return now >= t + 48 * HOUR && gapOk;
  return false;
}

/** Atomic claim of prompt #(count+1). Also understands old docs that only have visitPromptSent. */
function claimFilter(id, count) {
  const f = { _id: id, ...ACTIVE_VISIT };
  if (count === 0) return { ...f, visitPromptSent: { $ne: true }, visitPromptCount: { $in: [0, null] } };
  if (count === 1) {
    return { ...f, $or: [{ visitPromptCount: 1 }, { visitPromptCount: { $in: [0, null] }, visitPromptSent: true }] };
  }
  return { ...f, visitPromptCount: count };
}

function promptCopy(n, lead) {
  const when = `${lead.visitorDate}${lead.visitorTime ? ` (${lead.visitorTime})` : ''}`;
  if (n === 1) {
    return {
      title: `📍 Visit update needed: ${lead.name}`,
      body: `Did ${lead.name}'s visit on ${when} happen? Mark it Completed, Reschedule or Cancelled.`,
    };
  }
  if (n === 2) {
    return {
      title: `⏰ Still pending: ${lead.name}`,
      body: `${lead.name}'s visit on ${when} still needs an update.`,
    };
  }
  return {
    title: `🚨 Last reminder: ${lead.name}`,
    body: `${lead.name}'s visit on ${when} has had no update for 48 hours. Please update it now.`,
  };
}

async function sendVisitOutcomePrompts() {
  if (!OUTCOME_PROMPTS_ENABLED) return; // temporarily disabled
  if (isQuietHours()) return; // held until 8 AM IST; the 10-min cron picks them up then

  const dates = [];
  for (let i = 0; i <= 7; i++) dates.push(...dateVariants(-i)); // 7-day look-back survives outages

  const leads = await Lead.find({
    visitorDate: { $in: dates },
    isDeleted: false,
    ...ACTIVE_VISIT,
    $or: [{ visitPromptCount: { $exists: false } }, { visitPromptCount: { $lt: MAX_PROMPTS } }],
  }).select(
    '_id name phone tenantId assignedTo visitorDate visitorTime ' +
    'visitPromptCount visitPromptSent visitLastPromptAt'
  ).lean();

  if (!leads.length) return;

  const now = Date.now();
  const cache = new Map();
  const promptJobs = [];

  for (const lead of leads) {
    try {
      const at = visitAtUTC(lead.visitorDate, lead.visitorTime); // no time → 6 PM IST (visitStatus.js)
      if (!at) continue;

      const count = lead.visitPromptCount ?? (lead.visitPromptSent ? 1 : 0);
      if (count >= MAX_PROMPTS || !stageDue(count, at, lead.visitLastPromptAt, now)) continue;

      const claimed = await Lead.findOneAndUpdate(claimFilter(lead._id, count), {
        $set: { visitPromptCount: count + 1, visitLastPromptAt: new Date(now), visitPromptSent: true },
      });
      if (!claimed) continue;

      const n = count + 1;
      const users = await recipientsFor(lead, cache);
      const copy = promptCopy(n, lead);
      promptJobs.push({
        tenantId: lead.tenantId,
        leadName: lead.name,
        users,
        ...copy,
        data: { type: 'visit_outcome_prompt', leadId: String(lead._id) },
      });

    } catch (err) {
      console.error(`[VisitorNotifier] Outcome prompt error for lead ${lead._id}:`, err.message);
    }
  }

  await deliver(promptJobs, {
    type: 'visit_digest',
    title: (k) => `📍 ${k} visits need your update`,
    body: (list) => namesPreview(list),
  });
}

// ─── 4. EVENT NOTIFICATIONS — call from the outcome controller ───────────────

/**
 * Call after PATCH /visitors/:id/outcome succeeds. Never notifies the person who made the change.
 *
 *   await notifyVisitChange({
 *     lead,                       // { _id, name, tenantId, assignedTo }
 *     action,                     // 'cancelled' | 'rescheduled' | 'completed'
 *     actorId: req.user._id,
 *     reason, details,            // cancelled → reason, completed → details
 *     visitorDate, visitorTime,   // rescheduled → the NEW slot
 *   });
 *
 * Everything goes to ALL active users of the tenant (everyone with the app),
 * except the person who made the change.
 * cancelled → with reason | rescheduled → new slot | completed → ONLY if outcome says "Booked"
 */
async function notifyVisitChange({ lead, action, actorId, reason, details, visitorDate, visitorTime }) {
  try {
    const cache = new Map();
    const leadId = String(lead._id);
    let title, body, type;

    if (action === 'cancelled') {
      type = 'visit_cancelled';
      title = `❌ Visit cancelled: ${lead.name}`;
      body = reason ? `${lead.name}'s visit was cancelled — ${reason}` : `${lead.name}'s visit was cancelled.`;
    } else if (action === 'rescheduled') {
      type = 'visit_rescheduled';
      title = `🔁 Visit rescheduled: ${lead.name}`;
      body = `${lead.name}'s visit moved to ${visitorDate}${visitorTime ? ` · ${visitorTime}` : ''}.`;
    } else if (action === 'completed' && /booked/i.test(details || '')) {
      type = 'visit_booked';
      title = `🎉 Booked: ${lead.name}`;
      body = `${lead.name} booked after the visit.`;
    } else {
      return; // other completions: no push, they show up in the Done tab
    }

    let users = await getAllUsers(lead.tenantId, cache);
    const seen = new Set();
    users = users.filter((u) => {
      const k = String(u._id);
      if (seen.has(k) || (actorId && k === String(actorId))) return false;
      seen.add(k);
      return true;
    });
    if (!users.length) return;

    await deliver([{ tenantId: lead.tenantId, leadName: lead.name, users, title, body, data: { type, leadId } }], null);
  } catch (err) {
    // A notification failure must never fail the visit update itself.
    console.error('[VisitorNotifier] notifyVisitChange error:', err.message);
  }
}

// ─── Cron registration ───────────────────────────────────────────────────────

function startVisitorDateNotifier() {
  // 1. Eve — 8 PM IST = 14:30 UTC
  cron.schedule('30 14 * * *', async () => {
    try { await sendEveNotifications(); } catch (e) { console.error('[VisitorNotifier] Eve cron error:', e.message); }
  }, { timezone: 'UTC' });

  // 2. Pre-visit (1 hour before) — every 10 minutes
  cron.schedule('*/10 * * * *', async () => {
    try { await sendPreVisitReminders(); } catch (e) { console.error('[VisitorNotifier] Pre-visit cron error:', e.message); }
  }, { timezone: 'UTC' });

  // 3. Outcome prompts + escalation — every 10 minutes (temporarily disabled, see OUTCOME_PROMPTS_ENABLED)
  if (OUTCOME_PROMPTS_ENABLED) {
    cron.schedule('*/10 * * * *', async () => {
      try { await sendVisitOutcomePrompts(); } catch (e) { console.error('[VisitorNotifier] Outcome cron error:', e.message); }
    }, { timezone: 'UTC' });
  }

  console.log(`[VisitorNotifier] Eve (8 PM IST) & Pre-visit (1h before) crons registered. Outcome prompts: ${OUTCOME_PROMPTS_ENABLED ? 'ON' : 'OFF (temporarily disabled)'}`);
}

module.exports = {
  startVisitorDateNotifier,
  sendEveNotifications,
  sendPreVisitReminders,
  scheduleDayOfNotifications: sendPreVisitReminders, // old name kept so existing imports don't break
  sendVisitOutcomePrompts,
  notifyVisitChange,
  RESET_VISIT_FLAGS,
};
