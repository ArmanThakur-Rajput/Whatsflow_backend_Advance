const router = require('express').Router();
const auth = require('../middleware/auth');
const ctrl = require('../controllers/visit.controller');

// Both admin and employee — the controller scopes employees to their own leads.
router.use(auth);

router.get('/', ctrl.listVisitors);
// must be declared BEFORE '/:id'
router.get('/confirmations/pending', ctrl.listPendingConfirmations);
router.get('/:id', ctrl.getVisitDetail);
router.patch('/:id/outcome', ctrl.setVisitOutcome);
router.post('/:id/confirm', ctrl.answerConfirmation);

module.exports = router;
