import { env } from '../config/env.js';
import { AppError } from '../middleware/notFound.js';
import { logger } from '../utils/logger.js';
import { getRateLimitStore } from '../services/rateLimitStore.js';

function resolveClientIp(req) {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  return String(ip).replace(/^::ffff:/, '');
}

/**
 * Creates a configurable, observability-integrated rate-limiting middleware
 * backed by the swappable RateLimitStore abstraction.
 */
export function createRateLimiter({
  limitType = 'rate_limit',
  keyGenerator = (req) => `ip:${resolveClientIp(req)}`,
  getWindowMs = () => 900000,
  getMax = () => 30,
  errorCode = 'RATE_LIMITED',
  message = 'Too many requests. Please try again later.',
  storeProvider = getRateLimitStore,
} = {}) {
  return async function rateLimitMiddleware(req, res, next) {
    try {
      const windowMs = Math.max(100, Number(getWindowMs(req)) || 900000);
      const max = Math.max(1, Number(getMax(req)) || 1);
      const rawKey = String(keyGenerator(req) || 'anonymous');
      const bucketKey = `${limitType}:${rawKey}`;

      const store = storeProvider();
      const { count, resetAt } = await store.increment(bucketKey, windowMs);
      const remaining = Math.max(0, max - count);
      const retryAfterSec = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));

      res.setHeader('X-RateLimit-Limit', String(max));
      res.setHeader('X-RateLimit-Remaining', String(remaining));
      res.setHeader('X-RateLimit-Reset', String(Math.ceil(resetAt / 1000)));

      if (count > max) {
        res.setHeader('Retry-After', String(retryAfterSec));
        logger.warn('Rate limit exceeded', {
          requestId: req.requestId || null,
          endpoint: `${req.method} ${req.originalUrl || req.url}`,
          limitType,
          currentUsage: count,
          configuredLimit: max,
          errorCode,
        });
        return next(new AppError(message, 429, errorCode));
      }

      return next();
    } catch (err) {
      return next(err);
    }
  };
}

export const uploadRateLimiter = createRateLimiter({
  limitType: 'anonymous_upload',
  keyGenerator: (req) => `ip:${resolveClientIp(req)}`,
  getWindowMs: () => env.rateLimits.uploadWindowMs,
  getMax: () => env.rateLimits.uploadMax,
  errorCode: 'UPLOAD_LIMIT_EXCEEDED',
  message: 'Upload rate limit exceeded. Please wait before uploading again.',
});

export const generationRateLimiter = createRateLimiter({
  limitType: 'anonymous_generation',
  keyGenerator: (req) => `ip:${resolveClientIp(req)}`,
  getWindowMs: () => env.rateLimits.generationWindowMs,
  getMax: () => env.rateLimits.generationMax,
  errorCode: 'RATE_LIMITED',
  message: 'Generation rate limit exceeded. Please wait before trying again.',
});

export const regenerationRateLimiter = createRateLimiter({
  limitType: 'anonymous_regeneration',
  keyGenerator: (req) => `ip:${resolveClientIp(req)}`,
  getWindowMs: () => env.rateLimits.regenerationWindowMs,
  getMax: () => env.rateLimits.regenerationMax,
  errorCode: 'RATE_LIMITED',
  message: 'Regeneration rate limit exceeded. Please wait before trying again.',
});
