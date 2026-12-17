const router = require('express').Router();
const ctrl = require('../controllers/meta.controller');

// Public — called by Meta. Mounted at /api/webhooks/meta
router.get('/:key', ctrl.verify);
router.post('/:key', ctrl.receive);

module.exports = router;
