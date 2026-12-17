const router = require('express').Router();
const auth = require('../middleware/auth');
const adminOnly = require('../middleware/adminOnly');
const ctrl = require('../controllers/waTemplate.controller');

router.use(auth, adminOnly);
router.get('/', ctrl.list);
router.post('/', ctrl.create);
router.post('/defaults', ctrl.createDefaults);
router.patch('/:id', ctrl.setPurpose);
router.delete('/:id', ctrl.remove);

module.exports = router;
