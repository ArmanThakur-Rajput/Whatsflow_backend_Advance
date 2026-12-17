/** notify.js — in-app notification record + FCM push, in one call. Never throws. */
const User = require('../models/User.model');
const Notification = require('../models/Notification.model');
const sendPushNotification = require('../utils/sendPushNotification');

/** Every active user of the tenant (admins + telecallers + site visitors). */
const allTenantUsers = (tenantId) =>
  User.find({ tenantId, isActive: true }).select('_id name role employeeType pushTokens').lean();

/** Admins of the tenant + the telecaller who owns the lead. */
async function adminsAndOwner(lead) {
  const ids = new Set(lead.assignedTo ? [String(lead.assignedTo)] : []);
  const admins = await User.find({ tenantId: lead.tenantId, role: 'admin', isActive: true }).select('_id');
  admins.forEach((a) => ids.add(String(a._id)));
  return User.find({ _id: { $in: [...ids] }, tenantId: lead.tenantId, isActive: true }).select('_id pushTokens').lean();
}

async function notifyUsers(tenantId, users, { title, body, data = {}, type = 'info', createdBy = null, excludeId = null }) {
  try {
    const list = users.filter((u) => !excludeId || String(u._id) !== String(excludeId));
    if (!list.length) return;
    await Notification.insertMany(list.map((u) => ({
      tenantId, user: u._id, title, message: body, type, createdBy, broadcast: false, data,
    })));
    const pushes = [];
    for (const u of list) for (const t of u.pushTokens || []) pushes.push(sendPushNotification(t, title, body, data));
    await Promise.allSettled(pushes);
  } catch (e) {
    console.error('[notify] failed:', e.message);
  }
}

module.exports = { allTenantUsers, adminsAndOwner, notifyUsers };
