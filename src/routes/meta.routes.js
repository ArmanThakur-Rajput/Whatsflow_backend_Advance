const router = require('express').Router();
const auth = require('../middleware/auth');
const adminOnly = require('../middleware/adminOnly');
const ctrl = require('../controllers/meta.controller');

// Admin: manage connection (mounted at /api/admin/meta)
const admin = router;
admin.use(auth, adminOnly);
admin.get('/', ctrl.getConnection);
admin.post('/connect', ctrl.connect);
admin.delete('/', ctrl.disconnect);

module.exports = admin;
