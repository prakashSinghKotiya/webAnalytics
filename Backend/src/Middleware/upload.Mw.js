import multer from 'multer';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Root uploads folder and dedicated hosting review / reviewer images directories
export const UPLOAD_ROOT = path.resolve(__dirname, '..', '..', 'uploads');
export const HOSTING_REVIEWS_DIR = path.resolve(UPLOAD_ROOT, 'images', 'hosting-reviews');
export const REVIEWERS_DIR = path.resolve(UPLOAD_ROOT, 'images', 'reviewers');

// Ensure upload directories exist automatically on startup
try {
  fs.mkdirSync(HOSTING_REVIEWS_DIR, { recursive: true });
  fs.mkdirSync(REVIEWERS_DIR, { recursive: true });
} catch (err) {
  console.error('[Upload] Failed to create hosting review upload directories:', err);
}

// 5 MB maximum upload limit
export const MAX_IMAGE_SIZE_BYTES = 5 * 1024 * 1024;

// Allowed MIME types and extensions
const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
]);

const ALLOWED_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

// Disk storage with unique random filenames and preserved extensions
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const isReviewer =
      file.fieldname === 'reviewerImage' ||
      file.fieldname === 'reviewerAvatar' ||
      file.fieldname === 'avatar';
    const targetDir = isReviewer ? REVIEWERS_DIR : HOSTING_REVIEWS_DIR;

    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }
    cb(null, targetDir);
  },
  filename: (req, file, cb) => {
    const rawExt = path.extname(file.originalname).toLowerCase();
    const ext = ALLOWED_EXTENSIONS.has(rawExt) ? rawExt : '.jpg';
    const randomHex = crypto.randomBytes(16).toString('hex');
    const filename = `${randomHex}-${Date.now()}${ext}`;
    cb(null, filename);
  },
});

// Preliminary filter for MIME type and file extension
const fileFilter = (req, file, cb) => {
  const ext = path.extname(file.originalname).toLowerCase();
  const mime = (file.mimetype || '').toLowerCase();

  if (!ALLOWED_MIME_TYPES.has(mime) || !ALLOWED_EXTENSIONS.has(ext)) {
    return cb(
      new Error('Invalid file type. Only JPEG, PNG, and WebP images are allowed.')
    );
  }
  cb(null, true);
};

const upload = multer({
  storage,
  limits: {
    fileSize: MAX_IMAGE_SIZE_BYTES,
    files: 2,
  },
  fileFilter,
});

const multiUpload = upload.fields([
  { name: 'image', maxCount: 1 },
  { name: 'reviewerImage', maxCount: 1 },
  { name: 'reviewerAvatar', maxCount: 1 },
  { name: 'avatar', maxCount: 1 },
]);

/**
 * Validates the file's binary magic bytes on disk to protect against disguised
 * malicious payloads, scripts, SVGs, or forged MIME types.
 *
 * @param {string} filePath - Absolute path to the uploaded file on disk
 * @returns {Promise<boolean>} True if magic bytes match JPEG, PNG, or WebP
 */
export async function verifyImageMagicBytes(filePath) {
  let fd = null;
  try {
    fd = await fs.promises.open(filePath, 'r');
    const buffer = Buffer.alloc(16);
    const { bytesRead } = await fd.read(buffer, 0, 16, 0);
    if (bytesRead < 4) return false;

    // JPEG: FF D8 FF
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
      return true;
    }

    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      bytesRead >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    ) {
      return true;
    }

    // WebP: RIFF (bytes 0-3) and WEBP (bytes 8-11)
    if (
      bytesRead >= 12 &&
      buffer[0] === 0x52 && // R
      buffer[1] === 0x49 && // I
      buffer[2] === 0x46 && // F
      buffer[3] === 0x46 && // F
      buffer[8] === 0x57 && // W
      buffer[9] === 0x45 && // E
      buffer[10] === 0x42 && // B
      buffer[11] === 0x50 // P
    ) {
      return true;
    }

    return false;
  } catch (err) {
    console.error('[Upload] Error reading magic bytes:', err);
    return false;
  } finally {
    if (fd) {
      await fd.close();
    }
  }
}

/**
 * Safely removes a locally stored review or reviewer image file.
 * Guaranteed to never delete files outside HOSTING_REVIEWS_DIR/REVIEWERS_DIR or touch external URLs.
 *
 * @param {string} imagePath - Relative path e.g. /uploads/images/hosting-reviews/foo.png or /uploads/images/reviewers/bar.png
 */
export async function safelyDeleteLocalImage(imagePath) {
  if (!imagePath || typeof imagePath !== 'string') return;
  // Ignore external URLs or data URLs
  if (
    imagePath.startsWith('http://') ||
    imagePath.startsWith('https://') ||
    imagePath.startsWith('data:') ||
    imagePath.startsWith('blob:')
  ) {
    return;
  }

  const isReviewer = imagePath.includes('/uploads/images/reviewers/');
  const isHostingReview = imagePath.includes('/uploads/images/hosting-reviews/');

  // Only handle files within our dedicated upload directories
  if (!isReviewer && !isHostingReview) {
    return;
  }

  const targetDir = isReviewer ? REVIEWERS_DIR : HOSTING_REVIEWS_DIR;
  const filename = path.basename(imagePath);
  const fullPath = path.resolve(targetDir, filename);

  // Strict path traversal prevention
  if (!fullPath.startsWith(targetDir)) {
    console.warn(`[Security] Blocked path traversal attempt for: ${imagePath}`);
    return;
  }

  try {
    if (fs.existsSync(fullPath)) {
      await fs.promises.unlink(fullPath);
      console.log(`[Upload] Deleted previous image: ${filename}`);
    }
  } catch (err) {
    console.error(`[Upload] Failed to delete previous image ${filename}:`, err.message);
  }
}

/**
 * Express middleware for hosting review image and reviewer avatar upload.
 * Transparently supports multipart/form-data (with optional 'image' and 'reviewerImage' files)
 * and standard application/json requests.
 */
export function hostingReviewUploadMiddleware(req, res, next) {
  // If not multipart, pass through (e.g. JSON update without image)
  if (!req.is('multipart/form-data')) {
    return next();
  }

  multiUpload(req, res, async (err) => {
    if (err) {
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(400).json({
            success: false,
            message: 'Uploaded image exceeds the maximum size limit of 5 MB.',
          });
        }
        return res.status(400).json({
          success: false,
          message: `Upload failed: ${err.message}`,
        });
      }
      return res.status(400).json({
        success: false,
        message: err.message || 'Image upload failed.',
      });
    }

    // Populate req.file (hosting review logo) and req.reviewerFile (reviewer avatar)
    const uploadedFiles = [];
    if (req.files) {
      if (req.files.image && req.files.image[0]) {
        req.file = req.files.image[0];
        uploadedFiles.push(req.file);
      }
      const revFile =
        req.files.reviewerImage?.[0] ||
        req.files.reviewerAvatar?.[0] ||
        req.files.avatar?.[0];
      if (revFile) {
        req.reviewerFile = revFile;
        uploadedFiles.push(req.reviewerFile);
      }
    } else if (req.file) {
      uploadedFiles.push(req.file);
    }

    // Verify binary magic bytes for all uploaded files
    for (const f of uploadedFiles) {
      const isValid = await verifyImageMagicBytes(f.path);
      if (!isValid) {
        // Unlink all uploaded files on validation failure
        for (const fileToClean of uploadedFiles) {
          try {
            await fs.promises.unlink(fileToClean.path);
          } catch (unlinkErr) {
            console.error('[Upload] Error removing invalid file:', unlinkErr);
          }
        }
        return res.status(400).json({
          success: false,
          message: `Invalid file content for "${f.fieldname}". The file signature does not match allowed image formats (JPEG, PNG, WebP).`,
        });
      }
    }

    next();
  });
}
