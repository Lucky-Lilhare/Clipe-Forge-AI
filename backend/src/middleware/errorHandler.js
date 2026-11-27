import { logger, redactSensitiveText } from '../utils/logger.js';

function deriveErrorCode(err, statusCode) {
  if (typeof err?.errorCode === 'string' && err.errorCode) {
    return err.errorCode;
  }
  if (err?.type === 'entity.parse.failed') {
    return 'INVALID_JSON';
  }
  if (err?.type === 'entity.too.large') {
    return 'PAYLOAD_TOO_LARGE';
  }
  const msg = String(err?.message || '');

  if (statusCode === 400) {
    if (/duration/i.test(msg)) return 'INVALID_DURATION';
    if (/clipCount/i.test(msg)) return 'INVALID_CLIP_COUNT';
    if (/aspectRatio/i.test(msg)) return 'INVALID_ASPECT_RATIO';
    if (/captionLanguage/i.test(msg)) return 'INVALID_CAPTION_LANGUAGE';
    if (/youtube/i.test(msg)) return 'INVALID_YOUTUBE_URL';
    if (/no video file uploaded/i.test(msg)) return 'MISSING_UPLOAD_FILE';
    if (/unsupported.*extension|mime|video format|valid video container|media/i.test(msg)) {
      return 'INVALID_MEDIA';
    }
    if (/Invalid .* format/i.test(msg)) return 'INVALID_ID';
    return 'VALIDATION_ERROR';
  }

  if (statusCode === 404) {
    if (/clip not found/i.test(msg)) return 'CLIP_NOT_FOUND';
    if (/job not found/i.test(msg)) return 'JOB_NOT_FOUND';
    if (/video file is missing/i.test(msg)) return 'MEDIA_NOT_FOUND';
    return 'NOT_FOUND';
  }

  if (statusCode === 401) return 'UNAUTHORIZED';
  if (statusCode === 403) return 'FORBIDDEN';
  if (statusCode === 409) return 'CONFLICT';
  if (statusCode === 413) return 'PAYLOAD_TOO_LARGE';
  if (statusCode === 422) return 'UNPROCESSABLE_ENTITY';
  if (statusCode === 429) return 'RATE_LIMITED';
  if (statusCode === 501) return 'PROVIDER_NOT_ENABLED';
  if (statusCode === 503) return 'DEPENDENCY_UNAVAILABLE';
  return 'INTERNAL_SERVER_ERROR';
}

function sanitizeErrorMessage(rawMessage) {
  return redactSensitiveText(String(rawMessage || ''))
    .replace(/[a-zA-Z]:\\[^\s'"]+/g, '[server-path]')
    .replace(/\/(?:Users|home|var|tmp|app|srv|etc)\/[^\s'"]+/g, '[server-path]')
    .split(/\r?\n/)[0]
    .trim();
}

/**
 * Global Express error-handling middleware emitting standardized JSON errors
 * without exposing stack traces, secrets, or internal filesystem paths.
 */
export function errorHandler(err, req, res, _next) {
  const requestId = req?.requestId || null;

  if (err?.type === 'entity.parse.failed') {
    logger.warn('Malformed JSON payload rejected', {
      requestId,
      errorCode: 'INVALID_JSON',
      method: req?.method,
      path: req?.originalUrl,
    });
    return res.status(400).json({
      success: false,
      error: {
        code: 'INVALID_JSON',
        message: 'Invalid JSON request body.',
      },
      message: 'Invalid JSON request body.',
      requestId,
    });
  }

  if (err?.type === 'entity.too.large') {
    logger.warn('Oversized request body rejected', {
      requestId,
      errorCode: 'PAYLOAD_TOO_LARGE',
      method: req?.method,
      path: req?.originalUrl,
    });
    return res.status(413).json({
      success: false,
      error: {
        code: 'PAYLOAD_TOO_LARGE',
        message: 'Request body exceeds the maximum allowed size.',
      },
      message: 'Request body exceeds the maximum allowed size.',
      requestId,
    });
  }

  const statusCode =
    Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600
      ? err.statusCode
      : 500;
  const errorCode = deriveErrorCode(err, statusCode);

  const isUnexpected500 = statusCode >= 500 && !err?.isOperational && err?.name !== 'AppError';
  const publicMessage = isUnexpected500
    ? 'An unexpected server error occurred. Please try again.'
    : sanitizeErrorMessage(err?.message) || 'Request failed.';

  logger[statusCode >= 500 ? 'error' : 'warn']('API error handled', {
    requestId,
    statusCode,
    errorCode,
    method: req?.method,
    path: req?.originalUrl,
    message: sanitizeErrorMessage(err?.message || publicMessage),
  });

  return res.status(statusCode).json({
    success: false,
    error: {
      code: errorCode,
      message: publicMessage,
    },
    message: publicMessage,
    requestId,
  });
}
