import crypto from 'crypto';
import fs from 'fs';
import fsPromises from 'fs/promises';
import path from 'path';
import multer from 'multer';
import { env } from '../config/env.js';
import { AppError } from '../middleware/notFound.js';

export const ALLOWED_UPLOAD_EXTENSIONS = new Set(['.mp4', '.mov', '.webm']);
export const ALLOWED_UPLOAD_MIMES = new Set([
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'video/x-m4v',
  'application/octet-stream',
]);

/**
 * Generates a safe server-side upload filename, ignoring any client-supplied filename/path.
 */
export function buildSafeUploadFilename(originalFilename = '') {
  const ext = path.extname(path.basename(String(originalFilename))).toLowerCase();
  const safeExt = ALLOWED_UPLOAD_EXTENSIONS.has(ext) ? ext : '.mp4';
  const token = crypto.randomBytes(6).toString('hex');
  return `upload-${Date.now()}-${token}${safeExt}`;
}

/**
 * Creates single-file multipart upload middleware with strict extension, MIME, size,
 * cleanup on aborted/invalid uploads, and server-generated filename enforcement.
 */
export function createVideoUploadMiddleware({
  maxSizeBytes = env.maxUploadSizeBytes,
  uploadsDir = env.uploadsDir,
} = {}) {
  const resolvedUploadsDir = path.resolve(uploadsDir);

  const storage = multer.diskStorage({
    destination(_req, _file, cb) {
      fs.mkdirSync(resolvedUploadsDir, { recursive: true });
      cb(null, resolvedUploadsDir);
    },
    filename(_req, file, cb) {
      cb(null, buildSafeUploadFilename(file?.originalname));
    },
  });

  const upload = multer({
    storage,
    limits: {
      fileSize: maxSizeBytes,
      files: 1,
    },
    fileFilter(_req, file, cb) {
      const ext = path.extname(path.basename(file?.originalname || '')).toLowerCase();
      if (!ALLOWED_UPLOAD_EXTENSIONS.has(ext)) {
        return cb(
          new AppError(
            `Unsupported video file extension "${ext || 'unknown'}". Allowed formats: .mp4, .mov, .webm.`,
            400,
            'INVALID_MEDIA'
          )
        );
      }

      const mime = (file?.mimetype || '').toLowerCase();
      if (mime && !ALLOWED_UPLOAD_MIMES.has(mime)) {
        return cb(
          new AppError(
            `Unsupported file MIME type "${mime}". Allowed types: MP4, MOV, WebM.`,
            400,
            'INVALID_MEDIA'
          )
        );
      }

      return cb(null, true);
    },
  }).single('video');

  return function videoUploadMiddleware(req, res, next) {
    upload(req, res, (err) => {
      if (!err) {
        return next();
      }

      if (req.file?.path) {
        fsPromises.rm(req.file.path, { force: true }).catch(() => {});
      }

      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          const maxMb = Math.round((maxSizeBytes / (1024 * 1024)) * 100) / 100;
          return next(
            new AppError(
              `Uploaded video exceeds the maximum allowed size of ${maxMb} MB.`,
              413,
              'PAYLOAD_TOO_LARGE'
            )
          );
        }
        return next(new AppError(`Upload error: ${err.message}`, 400, 'INVALID_MEDIA'));
      }

      return next(err);
    });
  };
}

export const videoUploadMiddleware = createVideoUploadMiddleware();
