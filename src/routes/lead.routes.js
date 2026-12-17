const router      = require('express').Router();
const auth        = require('../middleware/auth');
const validate    = require('../middleware/validate');
const v           = require('../middleware/leadValidators');
const ctrl        = require('../controllers/lead.controller');
const appointmentCtrl = require('../controllers/appointment.controller');

// ── All routes below require auth ────────────────────────────────────────────
router.use(auth);

// Dashboard & follow-ups (no :id — must be before /:id routes)
router.get('/dashboard',            ctrl.getDashboardStats);
router.get('/followups/today',      ctrl.getTodayFollowUps);
router.get('/followups/all',        ctrl.getAllFollowUps);
router.patch('/followup/:followUpId/complete', ctrl.completeFollowUp);
router.delete('/followup/:followUpId',         ctrl.deleteFollowUp);

// Employee-specific lead lists (today / pending / booked)
router.get('/employee-today',       ctrl.getEmployeeTodayLeads);
router.get('/employee-pending',     ctrl.getEmployeePendingLeads);
router.get('/employee-booked',      ctrl.getEmployeeBookedLeads);

// Appointment — employee can book for their own lead
router.post('/appointments', appointmentCtrl.createAppointment);

// Site visitors (assign from lead details)
router.get('/site-visitors/list', ctrl.listSiteVisitors);

// Employee archive (all leads ever assigned — including deleted)
router.get('/employee-archive',     ctrl.getEmployeeArchive);

// Lead CRUD
router.get ('/',    v.listLeadsRules,   validate, ctrl.getMyLeads);
router.post('/',    v.createLeadRules,  validate, ctrl.createLead);
router.get ('/:id', v.idRule,           validate, ctrl.getLeadById);

// Lead actions
router.patch ('/:id/status',   v.updateStatusRules, validate, ctrl.updateStatus);
router.patch ('/:id/note',     v.addNoteRules,       validate, ctrl.addNote);
router.patch ('/:id/pin',      v.idRule,             validate, ctrl.togglePin);
router.patch ('/:id/info',     v.updateInfoRules,    validate, ctrl.updateLeadInfo);
router.post  ('/:id/followup', v.followUpRules,      validate, ctrl.addFollowUp);

// Soft delete & restore
router.patch ('/:id/soft-delete',  v.idRule, validate, ctrl.softDeleteLead);
router.patch ('/:id/restore',      v.idRule, validate, ctrl.restoreLead);

// Visitor date
router.patch ('/:id/visitor-date', v.idRule, validate, ctrl.updateVisitorDate);
router.patch ('/:id/site-visitor', v.idRule, validate, ctrl.setSiteVisitor);

// Appointment for a lead
router.get   ('/:id/appointment',  v.idRule, validate, ctrl.getLeadAppointment);


module.exports = router;