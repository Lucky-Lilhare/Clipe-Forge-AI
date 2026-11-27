import crypto from 'crypto';
import { runWithLogContext, logger } from '../utils/logger.js';

const VALID_REQUEST_ID_REGEX = /^[a-zA-Z0-9._-]{4,64}$/;

/**
 * Resolves a safe incoming X-Request-Id header or generates a fresh UUID correlation ID.
 */
export function resolveRequestId(rawHeader) {
  if (typeof rawHeader === 'string') {
    const trimmed = rawHeader.trim();
    if (VALID_REQUEST_ID_REGEX.test(trimmed)) {
      return trimmed;
    }
  }
  return crypto.randomUUID();
}

/**
 * Assigns a correlation request ID to every HTTP request, sets X-Request-Id header,
 * binds AsyncLocalStorage logging context, and emits structured request completion logs.
 */
export function requestIdMiddleware(req, res, next) {
  const requestId = resolveRequestId(req.get?.('X-Request-Id') || req.headers?.['x-request-id']);
  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);

  const startedAt = Date.now();
  res.on('finish', () => {
    const durationMs = Date.now() - startedAt;
    const statusCode = res.statusCode;
    const meta = {
      requestId,
      method: req.method,
      path: req.originalUrl || req.url,
      statusCode,
      durationMs,
    };

    if (statusCode >= 500) {
      logger.error('HTTP request failed', meta);
    } else if (statusCode >= 400) {
      logger.warn('HTTP request completed with client error', meta);
    } else {
      logger.debug('HTTP request completed', meta);
    }
  });

  runWithLogContext({ requestId }, () => next());
}
