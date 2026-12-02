const multer = require('multer');

const MAX_DOC_SIZE = 5 * 1024 * 1024; // 5 MB per file
const MAX_DOC_FILES = 10;             // per request

// Any normal document/image format is OK, but never executables / scripts.
const BLOCKED_EXT = /\.(exe|bat|cmd|com|msi|apk|sh|js|jar|vbs|ps1|scr|dll)$/i;

const fileFilter = (_req, file, cb) => {
  if (BLOCKED_EXT.test(file.originalname || '')) {
    return cb(new Error('This file type is not allowed'), false);
  }
  cb(null, true);
};

const docUpload = multer({
  storage: multer.memoryStorage(),
  fileFilter,
  limits: { fileSize: MAX_DOC_SIZE, files: MAX_DOC_FILES },
});

// Wrapper so multer errors come back as clean JSON (413 for too-large files).
const uploadDocs = (req, res, next) => {
  docUpload.array('documents', MAX_DOC_FILES)(req, res, (err) => {
    if (!err) return next();
    const tooBig = err.code === 'LIMIT_FILE_SIZE';
    const tooMany = err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE';
    res.status(tooBig ? 413 : 400).json({
      success: false,
      message: tooBig
        ? 'Each document must be 5 MB or smaller'
        : tooMany
          ? `You can upload up to ${MAX_DOC_FILES} documents at a time`
          : err.message,
    });
  });
};

module.exports = { uploadDocs, MAX_DOC_SIZE, MAX_DOC_FILES };
