import { env } from '../config/env.js';
import { AppError } from './notFound.js';
import { logger } from '../utils/logger.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function getAllowedOriginsList() {
  const configured = Array.isArray(env.allowedOrigins) && env.allowedOrigins.length > 0
    ? env.allowedOrigins
    : String(env.clientUrl || 'http://localhost:5173')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
  return configured;
}

export function isOriginAllowed(origin, allowedList = getAllowedOriginsList()) {
  if (!origin) return true;
  if (env.nodeEnv !== 'production' && allowedList.includes('*')) {
    return true;
  }
  return allowedList.includes(origin);
}

/**
 * Enforces Origin/Referer validation and CSRF defense-in-depth for mutating requests.
 * Safe GET/HEAD/OPTIONS requests (including video streaming/downloads) pass cleanly.
 */
export function csrfProtection(req, _res, next) {
  if (!env.csrfProtectionEnabled || SAFE_METHODS.has(req.method)) {
    return next();
  }

  const originHeader = req.get?.('Origin') || req.headers?.origin;
  const refererHeader = req.get?.('Referer') || req.headers?.referer;
  const allowedList = getAllowedOriginsList();

  if (originHeader && !isOriginAllowed(originHeader, allowedList)) {
    logger.warn('CSRF/CORS origin check rejected mutating request', {
      requestId: req.requestId || null,
      endpoint: `${req.method} ${req.originalUrl || req.url}`,
      limitType: 'origin_validation',
      errorCode: 'ORIGIN_NOT_ALLOWED',
    });
    return next(new AppError('Origin is not allowed.', 403, 'ORIGIN_NOT_ALLOWED'));
  }

  if (refererHeader) {
    try {
      const refOrigin = new URL(refererHeader).origin;
      if (!isOriginAllowed(refOrigin, allowedList)) {
        logger.warn('CSRF referer origin rejected mutating request', {
          requestId: req.requestId || null,
          endpoint: `${req.method} ${req.originalUrl || req.url}`,
          limitType: 'csrf_referer',
          errorCode: 'ORIGIN_NOT_ALLOWED',
        });
        return next(new AppError('Origin is not allowed.', 403, 'ORIGIN_NOT_ALLOWED'));
      }
    } catch {
      return next(new AppError('Invalid request referer header.', 403, 'ORIGIN_NOT_ALLOWED'));
    }
  }

  // If browser sent cookies along with a mutating request, require explicit non-simple header
  const hasCookies = Boolean(req.cookies && Object.keys(req.cookies).length > 0);
  if (hasCookies) {
    const csrfHeader =
      req.get?.('X-Requested-With') ||
      req.headers?.['x-requested-with'] ||
      req.get?.('X-CSRF-Token') ||
      req.headers?.['x-csrf-token'];

    if (!csrfHeader || String(csrfHeader).trim().length === 0) {
      logger.warn('Missing anti-CSRF header on cookie-bearing mutating request', {
        requestId: req.requestId || null,
        endpoint: `${req.method} ${req.originalUrl || req.url}`,
        limitType: 'csrf_header',
        errorCode: 'CSRF_VALIDATION_FAILED',
      });
      return next(
        new AppError(
          'Cross-site request forgery validation failed. Include X-Requested-With header.',
          403,
          'CSRF_VALIDATION_FAILED'
        )
      );
    }
  }

  return next();
}
