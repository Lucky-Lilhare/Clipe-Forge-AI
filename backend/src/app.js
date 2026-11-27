import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { env } from './config/env.js';
import apiRoutes from './routes/index.js';
import { requestIdMiddleware } from './middleware/requestId.js';
import { csrfProtection, getAllowedOriginsList, isOriginAllowed } from './middleware/csrfProtection.js';
import { notFoundHandler, AppError } from './middleware/notFound.js';
import { errorHandler } from './middleware/errorHandler.js';
import { isJobSystemShuttingDown } from './services/jobManager.js';
import { logger } from './utils/logger.js';

const app = express();

app.set('trust proxy', 1);
app.use(requestIdMiddleware);

const allowedOrigins = getAllowedOriginsList();

app.use(
  helmet({
    xContentTypeOptions: true,
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    frameguard: { action: 'deny' },
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        baseUri: ["'self'"],
        frameAncestors: ["'none'"],
        objectSrc: ["'none'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
        mediaSrc: ["'self'", 'blob:', 'https:', ...allowedOrigins],
        connectSrc: ["'self'", ...allowedOrigins],
      },
    },
  })
);

app.use((_req, res, next) => {
  res.setHeader(
    'Permissions-Policy',
    'camera=(), microphone=(), geolocation=(), payment=()'
  );
  next();
});

app.use(
  cors({
    origin(origin, callback) {
      if (isOriginAllowed(origin, allowedOrigins)) {
        return callback(null, true);
      }
      logger.warn('CORS rejected request from untrusted origin', {
        limitType: 'cors_origin',
        errorCode: 'ORIGIN_NOT_ALLOWED',
      });
      return callback(
        new AppError('Origin is not allowed by CORS policy.', 403, 'ORIGIN_NOT_ALLOWED')
      );
    },
    credentials: true,
    exposedHeaders: [
      'X-Request-Id',
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'X-RateLimit-Reset',
      'Retry-After',
    ],
  })
);

app.use(express.json({ limit: env.jsonBodyLimit }));
app.use(express.urlencoded({ extended: false, limit: env.urlencodedBodyLimit }));
app.use(cookieParser());
app.use(csrfProtection);

// Reject new mutating work gracefully once shutdown starts (keep health/readiness reachable)
app.use('/api/clips', (_req, _res, next) => {
  if (isJobSystemShuttingDown()) {
    return next(
      new AppError(
        'Server is shutting down. Please retry shortly.',
        503,
        'SERVICE_UNAVAILABLE'
      )
    );
  }
  return next();
});

// Mount API routes under /api
app.use('/api', apiRoutes);

// 404 & global error middleware
app.use(notFoundHandler);
app.use(errorHandler);

export default app;
