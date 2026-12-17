const mongoose = require('mongoose');
const Lead = require('../models/Lead.model');
const asyncHandler = require('../utils/asyncHandler');
const {
  normalizeVisitorDate,
  parseDateParts,
  parseTimeParts,
  visitAtUTC,
  deriveVisitState,
} = require('../utils/visitStatus');
const { notifyVisitChange } = require('../utils/siteVisitor');
const visitFlow = require('../ai/visitFlow');

const isSiteVisitorUser = (u) => u.role === 'employee' && u.employeeType === 'site_visitor';

const VALID_FILTERS = ['all', 'awaiting', 'upcoming', 'completed', 'cancelled'];
const MAX_TEXT = 1000;

// ── GET /api/visitors?status=all|awaiting|upcoming|completed|cancelled ──────
// Admin  → every visitor lead of the tenant.
// Employee → only visitor leads assigned to them.
//
// Response:
// {
//   leads: [{ ...lead, visitState, visitAt }],   // visitState = awaiting|upcoming|completed|cancelled
//   counts: { awaiting, upcoming, today, completed, cancelled, total }
// }
exports.listVisitors = asyncHandler(async (req, res) => {
  const { tenantId, role, _id } = req.user;
  const filter = String(req.query.status || 'all').toLowerCase();
  if (!VALID_FILTERS.includes(filter)) {
    return res.status(400).json({ message: `status must be one of: ${VALID_FILTERS.join(', ')}` });
  }

  const query = { tenantId, isDeleted: false, visitorDate: { $nin: ['', null] } };
  if (role === 'employee') {
    // Site visitors see only visits assigned to THEM; telecallers see their own leads' visits.
    if (req.user.employeeType === 'site_visitor') query.visitAssignedTo = _id;
    else query.assignedTo = _id;
  }

  const raw = await Lead.find(query)
    .select('name phone secondaryPhone city source status assignedTo visitorDate visitorTime ' +
            'visitStatus visitPromptSent visitOutcome visitHistory visitAssignedTo visitAssignedName visitAssignedPhone')
    .populate('assignedTo', 'name')
    .populate('visitAssignedTo', 'name')
    .lean();

  const now = Date.now();
  const todayEnd = (() => {
    const ist = new Date(now + 5.5 * 3600000);
    return Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + 1) - 5.5 * 3600000;
  })();

  const counts = { awaiting: 0, upcoming: 0, today: 0, completed: 0, cancelled: 0, total: 0 };
  const leads = [];

  for (const l of raw) {
    const at = visitAtUTC(l.visitorDate, l.visitorTime);
    if (!at) continue; // unparseable date — skip rather than crash
    const visitState = deriveVisitState(l, now);
    counts[visitState] += 1;
    counts.total += 1;
    if (visitState === 'upcoming' && at.getTime() < todayEnd) counts.today += 1;
    if (filter === 'all' || filter === visitState) {
      leads.push({ ...l, visitState, visitAt: at.toISOString() });
    }
  }

  // awaiting first (needs action, oldest first) → upcoming (soonest first)
  // → completed/cancelled (most recent first)
  const rank = { awaiting: 0, upcoming: 1, completed: 2, cancelled: 2 };
  leads.sort((a, b) => {
    if (rank[a.visitState] !== rank[b.visitState]) return rank[a.visitState] - rank[b.visitState];
    const d = new Date(a.visitAt) - new Date(b.visitAt);
    return rank[a.visitState] >= 2 ? -d : d;
  });

  res.json({ leads, counts });
});

// ── PATCH /api/visitors/:id/outcome ──────────────────────────────────────────
// body:
//   { action: 'completed',   details?: string }
//   { action: 'rescheduled', visitorDate: 'DD MMM YYYY', visitorTime: 'hh:mm AM', note?: string }
//   { action: 'cancelled',   reason: string }           (reason required)
exports.setVisitOutcome = asyncHandler(async (req, res) => {
  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(404).json({ message: 'Lead not found' });
  }

  const lead = await Lead.findOne({ _id: id, tenantId: req.user.tenantId, isDeleted: false });
  if (!lead) return res.status(404).json({ message: 'Lead not found' });

  if (req.user.role === 'employee') {
    const ownerField = req.user.employeeType === 'site_visitor' ? lead.visitAssignedTo : lead.assignedTo;
    if (ownerField?.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: 'Access denied' });
    }
  }

  if (!lead.visitorDate) {
    return res.status(400).json({ message: 'This lead has no visit scheduled' });
  }
  const current = lead.visitStatus || 'upcoming';
  if (current !== 'upcoming') {
    return res.status(409).json({ message: `Visit is already ${current}` });
  }

  const { action } = req.body;
  const clip = (v) => String(v || '').trim().slice(0, MAX_TEXT);
  const by = req.user._id;
  const byName = req.user.name || '';

  if (action === 'completed') {
    const details = clip(req.body.details);
    lead.visitStatus = 'completed';
    lead.visitOutcome = { details, cancelReason: '', closedAt: new Date(), closedBy: by };
    lead.visitHistory.push({
      action: 'completed', date: lead.visitorDate, time: lead.visitorTime || '',
      note: details, by, byName,
    });
    lead.timeline.push({
      type: 'visit_update',
      description: `Visit completed by ${byName}${details ? ` — ${details}` : ''}`,
    });

  } else if (action === 'rescheduled') {
    lead.visitScheduledAt = new Date();
    const newDate = normalizeVisitorDate(req.body.visitorDate);
    const newTime = String(req.body.visitorTime || '').trim();
    if (!parseDateParts(newDate)) {
      return res.status(400).json({ message: 'visitorDate must look like "21 Aug 2026"' });
    }
    if (!parseTimeParts(newTime)) {
      return res.status(400).json({ message: 'visitorTime is required, like "10:30 AM"' });
    }
    const at = visitAtUTC(newDate, newTime);
    if (at.getTime() <= Date.now()) {
      return res.status(400).json({ message: 'New visit date/time must be in the future' });
    }
    const note = clip(req.body.note);
    const prevDate = lead.visitorDate;
    const prevTime = lead.visitorTime || '';

    lead.visitorDate = newDate;
    lead.visitorTime = newTime;
    lead.visitStatus = 'upcoming';
    lead.visitPromptSent = false;           // ask again after the NEW time passes
    lead.visitOutcome = undefined;
    lead.visitHistory.push({
      action: 'rescheduled', date: newDate, time: newTime, prevDate, prevTime,
      note, by, byName,
    });
    lead.timeline.push({
      type: 'visit_update',
      description: `Visit rescheduled from ${prevDate}${prevTime ? ' ' + prevTime : ''} ` +
                   `to ${newDate} ${newTime} by ${byName}`,
    });

  } else if (action === 'cancelled') {
    const reason = clip(req.body.reason);
    if (reason.length < 3) {
      return res.status(400).json({ message: 'Please enter the reason for cancelling' });
    }
    lead.visitStatus = 'cancelled';
    lead.visitOutcome = { details: '', cancelReason: reason, closedAt: new Date(), closedBy: by };
    lead.visitHistory.push({
      action: 'cancelled', date: lead.visitorDate, time: lead.visitorTime || '',
      note: reason, by, byName,
    });
    lead.timeline.push({
      type: 'visit_update',
      description: `Visit cancelled by ${byName} — ${reason}`,
    });

  } else {
    return res.status(400).json({ message: "action must be 'completed', 'rescheduled' or 'cancelled'" });
  }

  await lead.save();
  if (action === 'rescheduled') {
    visitFlow.onVisitScheduled(lead._id).catch(() => {});   // tell the lead the new date/time (Hindi)
    await notifyVisitChange(lead, 'rescheduled', req.user,
      `${lead.visitorDate}${lead.visitorTime ? ' ' + lead.visitorTime : ''}`);
  } else if (action === 'cancelled') {
    visitFlow.onVisitCancelled(lead._id, lead.visitOutcome?.cancelReason || '').catch(() => {});   // apologise to the lead
    await notifyVisitChange(lead, 'cancelled', req.user, lead.visitOutcome?.cancelReason || '');
  }
  res.json({
    message: 'Visit updated',
    leadId: lead._id,
    visitStatus: lead.visitStatus,
    visitorDate: lead.visitorDate,
    visitorTime: lead.visitorTime,
    visitOutcome: lead.visitOutcome,
  });
});

// ── GET /api/visitors/:id ────────────────────────────────────────────────────
// Lead + visit details for ONE visit. Site visitors can open only visits assigned
// to them (they have no access to the normal lead endpoints).
exports.getVisitDetail = asyncHandler(async (req, res) => {
  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) return res.status(404).json({ message: 'Visit not found' });
  const { tenantId, role, _id } = req.user;

  const query = { _id: id, tenantId, isDeleted: false, visitorDate: { $nin: ['', null] } };
  if (role === 'employee') {
    if (req.user.employeeType === 'site_visitor') query.visitAssignedTo = _id;
    else query.assignedTo = _id;
  }

  const l = await Lead.findOne(query)
    .select('name phone secondaryPhone email city source campaign message car status customFields ' +
            'visitorDate visitorTime visitStatus visitPromptSent visitOutcome visitHistory ' +
            'visitAssignedTo visitAssignedName visitAssignedPhone notes assignedTo createdAt')
    .populate('assignedTo', 'name phone')
    .populate('notes.createdBy', 'name')
    .lean();
  if (!l) return res.status(404).json({ message: 'Visit not found' });

  const at = visitAtUTC(l.visitorDate, l.visitorTime);
  const visitState = deriveVisitState(l, Date.now());
  res.json({
    lead: { ...l, visitState, visitAt: at ? at.toISOString() : null },
  });
});


// ── GET /api/visitors/confirmations/pending ──────────────────────────────────
// Site visitor only. The app polls this to show the "will you do this visit? Yes / No" popup.
exports.listPendingConfirmations = asyncHandler(async (req, res) => {
  if (!isSiteVisitorUser(req.user)) return res.json({ items: [] });

  const leads = await Lead.find({
    tenantId: req.user.tenantId, visitAssignedTo: req.user._id, isDeleted: false,
    visitStatus: { $nin: ['completed', 'cancelled'] },
    'visitConf.state': { $in: ['asking', 'awaiting_reason'] },
  }).select('name phone visitorDate visitorTime visitAssignedTo visitConf').lean();

  const now = Date.now();
  const items = [];
  for (const l of leads) {
    if (l.visitConf?.slotKey !== visitFlow.slotKeyOf(l)) continue;   // stale (visit was rescheduled)
    const at = visitAtUTC(l.visitorDate, l.visitorTime);
    if (!at || at.getTime() <= now) continue;
    items.push({
      leadId: l._id, leadName: l.name, visitorDate: l.visitorDate, visitorTime: l.visitorTime || '',
      visitAt: at.toISOString(), state: l.visitConf.state,
    });
  }
  items.sort((a, b) => new Date(a.visitAt) - new Date(b.visitAt));
  res.json({ items });
});

// ── POST /api/visitors/:id/confirm ───────────────────────────────────────────
// body: { answer: 'yes' }
//       { answer: 'no' }                       -> { needReason: true }   (then send the reason)
//       { answer: 'no', reason: '...' }        -> declined
exports.answerConfirmation = asyncHandler(async (req, res) => {
  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) return res.status(404).json({ message: 'Visit not found' });
  if (!isSiteVisitorUser(req.user)) return res.status(403).json({ message: 'Only the assigned site visitor can answer' });

  const answer = String(req.body.answer || '').toLowerCase();
  if (!['yes', 'no'].includes(answer)) return res.status(400).json({ message: "answer must be 'yes' or 'no'" });

  const fail = (r) => {
    if (r.code === 'not_found') return res.status(404).json({ message: 'Visit not found or no longer active' });
    if (r.code === 'reason_required') return res.status(400).json({ message: 'Please enter the reason' });
    return res.status(409).json({ message: 'This visit is not waiting for your confirmation' });
  };

  if (answer === 'yes') {
    const r = await visitFlow.confirmVisit(id, req.user._id, 'app');
    if (!r.ok) return fail(r);
    return res.json({ message: r.already ? 'Already confirmed' : 'Visit confirmed', state: 'confirmed' });
  }

  const reason = String(req.body.reason || '').trim();
  if (!reason) {
    const r = await visitFlow.askReason(id, req.user._id);
    if (!r.ok) return fail(r);
    return res.json({ message: 'Please tell us the reason', needReason: true, state: 'awaiting_reason' });
  }
  const r = await visitFlow.declineVisit(id, req.user._id, reason, 'app');
  if (!r.ok) return fail(r);
  res.json({ message: 'Noted. The team will reschedule with the lead.', state: 'declined' });
});
