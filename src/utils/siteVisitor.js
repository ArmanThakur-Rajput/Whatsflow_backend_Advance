const sendPushNotification = require('./sendPushNotification');
const User = require('../models/User.model');
const Notification = require('../models/Notification.model');

/**
 * Assign (or clear) the site visitor of a lead's visit.
 * The visitor's name + phone are SNAPSHOTTED on the lead so the number is always
 * stored with the assignment (even if the visitor account changes later).
 *
 * @returns {{ok:true}|{ok:false,status:number,message:string}}  (does NOT call lead.save())
 */
async function applySiteVisitor(lead, siteVisitorId, byUser) {
  if (!siteVisitorId) {
    lead.visitAssignedTo = null;
    lead.visitAssignedName = '';
    lead.visitAssignedPhone = '';
    lead.visitAssignedAt = null;
    lead.timeline.push({ type: 'visit_update', description: `Site visitor unassigned by ${byUser.name}` });
    return { ok: true, sv: null };
  }

  const sv = await User.findOne({
    _id: siteVisitorId, tenantId: lead.tenantId, role: 'employee', employeeType: 'site_visitor',
  }).select('_id name phone isActive pushTokens');
  if (!sv) return { ok: false, status: 404, message: 'Site visitor not found' };
  if (!sv.isActive) return { ok: false, status: 400, message: 'Cannot assign to an inactive site visitor' };
  if (!sv.phone || !String(sv.phone).trim()) {
    return { ok: false, status: 400, message: `${sv.name} has no phone number saved. Add it in Edit Employee first.` };
  }

  lead.visitAssignedTo = sv._id;
  lead.visitAssignedName = sv.name;
  lead.visitAssignedPhone = String(sv.phone).trim();
  lead.visitAssignedAt = new Date();
  lead.timeline.push({
    type: 'visit_update',
    description: `Site visit assigned to ${sv.name} (${lead.visitAssignedPhone}) by ${byUser.name}`,
  });
  return { ok: true, sv };
}

/** Best-effort push to the site visitor. Call AFTER lead.save(). */
async function notifySiteVisitor(sv, lead) {
  if (!sv) return;
  try {
    for (const t of sv.pushTokens || []) {
      await sendPushNotification(t, 'New site visit assigned',
        `${lead.name} — ${lead.visitorDate}${lead.visitorTime ? ' ' + lead.visitorTime : ''}`,
        { leadId: String(lead._id) });
    }
  } catch (e) { console.error('[siteVisitor] push failed:', e.message); }
}

/**
 * Tell everyone involved that a visit was rescheduled / cancelled:
 * all active admins of the tenant + the lead's telecaller + the assigned site visitor.
 * The person who did the action is skipped. Saves an in-app notification AND sends a push.
 * Never throws — a notification failure must not break the visit update.
 *
 * @param {'rescheduled'|'cancelled'} action
 * @param {string} detail  rescheduled -> "21 Aug 2026 10:30 AM",  cancelled -> reason
 */
async function notifyVisitChange(lead, action, actor, detail = '') {
  try {
    const ids = new Set();
    if (lead.assignedTo) ids.add(String(lead.assignedTo));
    if (lead.visitAssignedTo) ids.add(String(lead.visitAssignedTo));
    const admins = await User.find({ tenantId: lead.tenantId, role: 'admin', isActive: true }).select('_id');
    admins.forEach((a) => ids.add(String(a._id)));
    ids.delete(String(actor._id));
    if (!ids.size) return;

    const users = await User.find({ _id: { $in: [...ids] }, tenantId: lead.tenantId, isActive: true })
      .select('_id pushTokens');

    const who = actor.name || 'Someone';
    const title = action === 'rescheduled' ? 'Visit rescheduled' : 'Visit cancelled';
    const body = action === 'rescheduled'
      ? `${lead.name}'s visit moved to ${detail} by ${who}`
      : `${lead.name}'s visit cancelled by ${who}${detail ? ` — ${detail}` : ''}`;
    const data = { type: `visit_${action}`, leadId: String(lead._id) };

    await Notification.insertMany(users.map((u) => ({
      tenantId: lead.tenantId, user: u._id, title, message: body,
      type: action === 'cancelled' ? 'warning' : 'info',
      createdBy: actor._id, broadcast: false, data,
    })));

    const pushes = [];
    for (const u of users) for (const t of u.pushTokens || []) pushes.push(sendPushNotification(t, title, body, data));
    await Promise.allSettled(pushes);
  } catch (e) {
    console.error('[notifyVisitChange] failed:', e.message);
  }
}

/** A site visitor booked a visit on a lead -> tell admins + the lead's telecaller. Never throws. */
async function notifyVisitScheduledBySiteVisitor(lead, actor) {
  try {
    const { adminsAndOwner, notifyUsers } = require('../ai/notify');
    await notifyUsers(lead.tenantId, await adminsAndOwner(lead), {
      title: '🗓️ Site visit scheduled',
      body: `${actor.name} ne ${lead.name} ka site visit ${lead.visitorDate}${lead.visitorTime ? ' ' + lead.visitorTime : ''} par schedule kiya.`,
      data: { type: 'visit_scheduled', leadId: String(lead._id) },
      type: 'info', createdBy: actor._id, excludeId: actor._id,
    });
  } catch (e) { console.error('[siteVisitor] notifyVisitScheduledBySiteVisitor failed:', e.message); }
}

module.exports = { applySiteVisitor, notifySiteVisitor, notifyVisitChange, notifyVisitScheduledBySiteVisitor };
