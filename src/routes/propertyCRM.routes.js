const router = require('express').Router();
const auth = require('../middleware/auth');
const adminOnly = require('../middleware/adminOnly');
const upload = require('../middleware/uploadMiddleware');
const imageUpload = require('../middleware/imageUploadMiddleware');
const { uploadDocs } = require('../middleware/docUploadMiddleware');
const ctrl = require('../controllers/propertyCRM.controller');
const importCtrl = require('../controllers/propertyImport.controller');

// Public — no auth (shared via WhatsApp / token)
router.get('/properties/:id/gallery', ctrl.getGalleryPage); // legacy
router.get('/share/:token', ctrl.getGalleryPage);           // 24-hr token link

router.use(auth, adminOnly);

// Master data
router.get('/master-data', ctrl.getMasterData);
router.post('/master-data', ctrl.addMasterData);
router.delete('/master-data/:id', ctrl.deleteMasterData);

// Dashboard stats
router.get('/stats', ctrl.getStats);

// Explore
router.get('/locations-summary', ctrl.getLocationsSummary);
router.get('/types-summary', ctrl.getTypesSummary);

// Properties CRUD
router.get('/properties', ctrl.getProperties);
router.get('/properties/:id', ctrl.getPropertyById);
router.post('/properties', ctrl.createProperty);
router.patch('/properties/:id', ctrl.updateProperty);
router.delete('/properties/:id', ctrl.deleteProperty);        // ← Property delete (new)
router.patch('/properties/:id/status', ctrl.setPropertyStatus);

// Share link (24 hrs)
router.post('/properties/:id/share-link', ctrl.createShareLink);

// Photos
router.post('/properties/:id/photos', imageUpload.array('photos', 10), ctrl.uploadPhotos);
router.delete('/properties/:id/photos', ctrl.deletePhoto);

// Private documents (admin only, max 5 MB each, never on the public share page)
router.post('/properties/:id/documents', uploadDocs, ctrl.uploadDocuments);
router.get('/properties/:id/documents/:docId/file', ctrl.downloadDocument);
router.delete('/properties/:id/documents/:docId', ctrl.deleteDocument);

// Import / Export
router.get('/import/template', importCtrl.downloadPropertyTemplate);
router.post('/import', upload.single('file'), importCtrl.importProperties);
router.get('/export', importCtrl.exportProperties);

module.exports = router;
