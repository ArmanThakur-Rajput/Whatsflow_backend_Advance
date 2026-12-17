const router = require('express').Router();
const auth = require('../middleware/auth');
const ctrl = require('../controllers/waChat.controller');

router.use(auth);   // admin + telecallers (site visitors are rejected inside the controller)
router.get('/conversations', ctrl.conversations);
router.get('/leads/:id/messages', ctrl.messages);
router.post('/leads/:id/messages', ctrl.send);
router.patch('/leads/:id/ai', ctrl.setAi);

module.exports = router;
