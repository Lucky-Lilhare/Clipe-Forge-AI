import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const backendRoot = path.resolve(__dirname, '../..');
const rawMediaStorageRoot = (process.env.MEDIA_STORAGE_ROOT || '').trim();
const resolvedMediaStorageRoot = rawMediaStorageRoot
  ? path.resolve(backendRoot, rawMediaStorageRoot)
  : path.join(backendRoot, 'tmp', 'media');

const SUPPORTED_MEDIA_PROVIDERS = new Set(['local', 'cloudinary']);
const SUPPORTED_SOURCE_PROVIDERS = new Set(['local', 'youtube', 'authorized_remote']);
const SUPPORTED_LOG_LEVELS = new Set(['debug', 'info', 'warn', 'error', 'silent']);
const BODY_LIMIT_REGEX = /^\d+(b|kb|mb)?$/i;

function parseAllowedOriginsList(rawOrigins, fallbackClientUrl = 'http://localhost:5173') {
  const source = rawOrigins || fallbackClientUrl || '';
  return String(source)
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

function readPositiveNumber(val, fallback) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Validates runtime environment configuration cleanly without ever exposing secrets.
 * Accepts either raw env variables (e.g. MONGODB_URI) or resolved config shape (`env`).
 */
export function validateEnv(configOrRawEnv = process.env) {
  const isRaw =
    configOrRawEnv === process.env ||
    Object.prototype.hasOwnProperty.call(configOrRawEnv, 'MONGODB_URI') ||
    Object.prototype.hasOwnProperty.call(configOrRawEnv, 'MEDIA_STORAGE_PROVIDER') ||
    Object.prototype.hasOwnProperty.call(configOrRawEnv, 'PORT') ||
    Object.prototype.hasOwnProperty.call(configOrRawEnv, 'JOB_HEARTBEAT_INTERVAL_MS') ||
    Object.prototype.hasOwnProperty.call(configOrRawEnv, 'JOB_STALE_TIMEOUT_MS');

  const errors = [];

  const rawPort = isRaw ? configOrRawEnv.PORT ?? '5000' : configOrRawEnv.port;
  const portNum = Number(rawPort);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    errors.push('PORT must be a valid integer between 1 and 65535.');
  }

  const nodeEnv = isRaw
    ? String(configOrRawEnv.NODE_ENV || 'development').trim().toLowerCase()
    : String(configOrRawEnv.nodeEnv || 'development').trim().toLowerCase();

  const rawClientUrl = isRaw
    ? String(configOrRawEnv.CLIENT_URL || 'http://localhost:5173')
    : String(configOrRawEnv.clientUrl || 'http://localhost:5173');
  const rawAllowedOrigins = isRaw
    ? String(configOrRawEnv.ALLOWED_ORIGINS || rawClientUrl)
    : Array.isArray(configOrRawEnv.allowedOrigins)
      ? configOrRawEnv.allowedOrigins.join(',')
      : String(configOrRawEnv.allowedOrigins || rawClientUrl);
  const originsList = parseAllowedOriginsList(rawAllowedOrigins, rawClientUrl);

  if (nodeEnv === 'production') {
    if (originsList.length === 0) {
      errors.push('ALLOWED_ORIGINS or CLIENT_URL must be configured in production.');
    }
    if (originsList.some((origin) => origin === '*')) {
      errors.push('Wildcard CORS origin "*" is not allowed in production.');
    }
  }

  const rawMongo = isRaw
    ? String(configOrRawEnv.MONGODB_URI || '').trim()
    : String(configOrRawEnv.mongoUri || '').trim();
  if (!rawMongo) {
    errors.push('MONGODB_URI is required.');
  } else if (!/^mongodb(\+srv)?:\/\//i.test(rawMongo)) {
    errors.push('MONGODB_URI must start with mongodb:// or mongodb+srv://.');
  }

  const mediaProvider = isRaw
    ? String(configOrRawEnv.MEDIA_STORAGE_PROVIDER || 'local').trim().toLowerCase()
    : String(configOrRawEnv.mediaStorageProvider || 'local').trim().toLowerCase();

  if (!SUPPORTED_MEDIA_PROVIDERS.has(mediaProvider)) {
    errors.push(
      `Unsupported MEDIA_STORAGE_PROVIDER "${mediaProvider || 'empty'}". Expected: local or cloudinary.`
    );
  }

  if (mediaProvider === 'cloudinary') {
    const cloudName = isRaw
      ? String(configOrRawEnv.CLOUDINARY_CLOUD_NAME || '').trim()
      : String(configOrRawEnv.cloudinary?.cloudName || '').trim();
    const apiKey = isRaw
      ? String(configOrRawEnv.CLOUDINARY_API_KEY || '').trim()
      : String(configOrRawEnv.cloudinary?.apiKey || '').trim();
    const apiSecret = isRaw
      ? String(configOrRawEnv.CLOUDINARY_API_SECRET || '').trim()
      : String(configOrRawEnv.cloudinary?.apiSecret || '').trim();

    const missing = [];
    if (!cloudName) missing.push('CLOUDINARY_CLOUD_NAME');
    if (!apiKey) missing.push('CLOUDINARY_API_KEY');
    if (!apiSecret) missing.push('CLOUDINARY_API_SECRET');
    if (missing.length > 0) {
      errors.push(
        `Cloudinary storage selected, but missing required variables: ${missing.join(', ')}.`
      );
    }
  }

  const sourceProvider = isRaw
    ? String(configOrRawEnv.VIDEO_SOURCE_PROVIDER || 'local').trim().toLowerCase()
    : String(configOrRawEnv.videoSourceProvider || 'local').trim().toLowerCase();

  if (!SUPPORTED_SOURCE_PROVIDERS.has(sourceProvider)) {
    errors.push(
      `Unsupported VIDEO_SOURCE_PROVIDER "${sourceProvider || 'empty'}". Expected: local, youtube, or authorized_remote.`
    );
  }

  const rawHeartbeat = isRaw
    ? configOrRawEnv.JOB_HEARTBEAT_INTERVAL_MS ?? '5000'
    : configOrRawEnv.jobHeartbeatIntervalMs;
  const heartbeatMs = Number(rawHeartbeat);
  if (!Number.isFinite(heartbeatMs) || heartbeatMs < 500) {
    errors.push('JOB_HEARTBEAT_INTERVAL_MS must be a number >= 500.');
  }

  const rawStale = isRaw
    ? configOrRawEnv.JOB_STALE_TIMEOUT_MS ?? '120000'
    : configOrRawEnv.jobStaleTimeoutMs;
  const staleMs = Number(rawStale);
  if (!Number.isFinite(staleMs) || staleMs < 1000) {
    errors.push('JOB_STALE_TIMEOUT_MS must be a number >= 1000.');
  } else if (Number.isFinite(heartbeatMs) && staleMs < heartbeatMs) {
    errors.push('JOB_STALE_TIMEOUT_MS must be greater than or equal to JOB_HEARTBEAT_INTERVAL_MS.');
  }

  const rawUploadMb = isRaw
    ? configOrRawEnv.MAX_UPLOAD_SIZE_MB ?? '250'
    : configOrRawEnv.maxUploadSizeBytes
      ? configOrRawEnv.maxUploadSizeBytes / (1024 * 1024)
      : 250;
  const maxUploadMb = Number(rawUploadMb);
  if (!Number.isFinite(maxUploadMb) || maxUploadMb <= 0) {
    errors.push('MAX_UPLOAD_SIZE_MB must be a positive number.');
  }

  const rawLogLevel = isRaw
    ? String(configOrRawEnv.LOG_LEVEL || 'info').trim().toLowerCase()
    : String(configOrRawEnv.logLevel || 'info').trim().toLowerCase();
  if (!SUPPORTED_LOG_LEVELS.has(rawLogLevel)) {
    errors.push(
      `Unsupported LOG_LEVEL "${rawLogLevel}". Expected: debug, info, warn, error, or silent.`
    );
  }

  const rawJsonLimit = isRaw
    ? String(configOrRawEnv.JSON_BODY_LIMIT || '100kb').trim()
    : String(configOrRawEnv.jsonBodyLimit || '100kb').trim();
  if (!BODY_LIMIT_REGEX.test(rawJsonLimit)) {
    errors.push('JSON_BODY_LIMIT must be a valid size limit such as 100kb or 1mb.');
  }

  const positiveChecks = isRaw
    ? [
        ['TEMP_DATA_RETENTION_MINUTES', configOrRawEnv.TEMP_DATA_RETENTION_MINUTES ?? '60'],
        ['UPLOAD_RATE_LIMIT_MAX', configOrRawEnv.UPLOAD_RATE_LIMIT_MAX ?? '20'],
        [
          'ANONYMOUS_GENERATION_RATE_LIMIT_MAX',
          configOrRawEnv.ANONYMOUS_GENERATION_RATE_LIMIT_MAX ??
            configOrRawEnv.GENERATION_RATE_LIMIT_MAX ??
            '10',
        ],
        [
          'ANONYMOUS_GENERATION_RATE_LIMIT_WINDOW_MS',
          configOrRawEnv.ANONYMOUS_GENERATION_RATE_LIMIT_WINDOW_MS ??
            configOrRawEnv.GENERATION_RATE_LIMIT_WINDOW_MS ??
            '900000',
        ],
        ['REGENERATION_RATE_LIMIT_MAX', configOrRawEnv.REGENERATION_RATE_LIMIT_MAX ?? '20'],
        ['MAX_CONCURRENT_JOBS', configOrRawEnv.MAX_CONCURRENT_JOBS ?? configOrRawEnv.MAX_ACTIVE_JOBS_PER_USER ?? '3'],
        ['MAX_QUEUED_JOBS', configOrRawEnv.MAX_QUEUED_JOBS ?? configOrRawEnv.MAX_QUEUED_JOBS_PER_USER ?? '5'],
        ['MAX_MULTI_CLIP_COUNT', configOrRawEnv.MAX_MULTI_CLIP_COUNT ?? '15'],
        ['MAX_SOURCE_DURATION_MINUTES', configOrRawEnv.MAX_SOURCE_DURATION_MINUTES ?? '30'],
        ['YOUTUBE_DOWNLOAD_TIMEOUT_MS', configOrRawEnv.YOUTUBE_DOWNLOAD_TIMEOUT_MS ?? '600000'],
        ['YOUTUBE_MAX_DOWNLOAD_SIZE_MB', configOrRawEnv.YOUTUBE_MAX_DOWNLOAD_SIZE_MB ?? '1024'],
        ['WHISPER_LONG_VIDEO_THRESHOLD_MINUTES', configOrRawEnv.WHISPER_LONG_VIDEO_THRESHOLD_MINUTES ?? '10'],
      ]
    : [];

  for (const [key, rawVal] of positiveChecks) {
    const num = Number(rawVal);
    if (!Number.isFinite(num) || num < 1) {
      errors.push(`${key} must be a positive number >= 1.`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

export function assertValidEnv(configOrRawEnv = process.env) {
  const result = validateEnv(configOrRawEnv);
  if (!result.valid) {
    const err = new Error(`Invalid environment configuration: ${result.errors.join(' ')}`);
    err.validationErrors = result.errors;
    throw err;
  }
  return result;
}

const resolvedClientUrl = process.env.CLIENT_URL || 'http://localhost:5173';
const resolvedAllowedOrigins = parseAllowedOriginsList(
  process.env.ALLOWED_ORIGINS,
  resolvedClientUrl
);

const resolvedTempRetentionMinutes = readPositiveNumber(
  process.env.TEMP_DATA_RETENTION_MINUTES,
  60
);
const resolvedTempRetentionMs = resolvedTempRetentionMinutes * 60 * 1000;

export const env = {
  port: Number(process.env.PORT) || 5000,
  clientUrl: resolvedClientUrl,
  allowedOrigins: resolvedAllowedOrigins,
  nodeEnv: process.env.NODE_ENV || 'development',
  logLevel: (process.env.LOG_LEVEL || 'info').trim().toLowerCase(),
  mongoUri: (process.env.MONGODB_URI || '').trim(),
  mediaStorageProvider: (process.env.MEDIA_STORAGE_PROVIDER || 'local')
    .trim()
    .toLowerCase(),
  mediaStorageRoot: resolvedMediaStorageRoot,
  cloudinary: {
    cloudName: (process.env.CLOUDINARY_CLOUD_NAME || '').trim(),
    apiKey: (process.env.CLOUDINARY_API_KEY || '').trim(),
    apiSecret: (process.env.CLOUDINARY_API_SECRET || '').trim(),
    folder: (process.env.CLOUDINARY_FOLDER || 'clipforge').trim(),
  },
  ffmpegPath: (process.env.FFMPEG_PATH || '').trim(),
  ffprobePath: (process.env.FFPROBE_PATH || '').trim(),
  ytDlpPath: (process.env.YT_DLP_PATH || '').trim(),
  ffmpegPreset: (process.env.FFMPEG_PRESET || 'superfast').trim(),
  multiClipConcurrency: Math.min(4, readPositiveNumber(process.env.MULTI_CLIP_CONCURRENCY, 2)),
  videoSourceProvider: (process.env.VIDEO_SOURCE_PROVIDER || 'local').trim().toLowerCase(),
  sampleVideoPath: (process.env.SAMPLE_VIDEO_PATH || '').trim(),
  tempDataRetentionMinutes: resolvedTempRetentionMinutes,
  tempDataRetentionMs: resolvedTempRetentionMs,
  tmpCleanupTtlMs:
    (Number(process.env.TMP_CLEANUP_TTL_MINUTES) || resolvedTempRetentionMinutes) *
    60 *
    1000,
  jobHeartbeatIntervalMs: Math.max(
    500,
    Number(process.env.JOB_HEARTBEAT_INTERVAL_MS) || 5000
  ),
  jobStaleTimeoutMs: Math.max(
    1000,
    Number(process.env.JOB_STALE_TIMEOUT_MS) || 120000
  ),
  maxUploadSizeBytes:
    (Number(process.env.MAX_UPLOAD_SIZE_MB) || 250) * 1024 * 1024,
  jsonBodyLimit: (process.env.JSON_BODY_LIMIT || '100kb').trim(),
  urlencodedBodyLimit: (process.env.URLENCODED_BODY_LIMIT || '100kb').trim(),
  csrfProtectionEnabled:
    String(process.env.CSRF_PROTECTION_ENABLED || 'true').trim().toLowerCase() !== 'false',
  rateLimits: {
    uploadWindowMs: readPositiveNumber(process.env.UPLOAD_RATE_LIMIT_WINDOW_MS, 900000),
    uploadMax: readPositiveNumber(process.env.UPLOAD_RATE_LIMIT_MAX, 20),
    generationWindowMs: readPositiveNumber(
      process.env.ANONYMOUS_GENERATION_RATE_LIMIT_WINDOW_MS ??
        process.env.GENERATION_RATE_LIMIT_WINDOW_MS,
      900000
    ),
    generationMax: readPositiveNumber(
      process.env.ANONYMOUS_GENERATION_RATE_LIMIT_MAX ??
        process.env.GENERATION_RATE_LIMIT_MAX,
      10
    ),
    regenerationWindowMs: readPositiveNumber(process.env.REGENERATION_RATE_LIMIT_WINDOW_MS, 900000),
    regenerationMax: readPositiveNumber(process.env.REGENERATION_RATE_LIMIT_MAX, 20),
  },
  resourceLimits: {
    maxConcurrentJobs: readPositiveNumber(
      process.env.MAX_CONCURRENT_JOBS ?? process.env.MAX_ACTIVE_JOBS_PER_USER,
      3
    ),
    maxQueuedJobs: readPositiveNumber(
      process.env.MAX_QUEUED_JOBS ?? process.env.MAX_QUEUED_JOBS_PER_USER,
      5
    ),
    maxMultiClipCount: readPositiveNumber(process.env.MAX_MULTI_CLIP_COUNT, 15),
    maxSourceDurationMinutes: readPositiveNumber(process.env.MAX_SOURCE_DURATION_MINUTES, 30),
    maxSourceDurationSeconds: readPositiveNumber(process.env.MAX_SOURCE_DURATION_MINUTES, 30) * 60,
  },
  youtubeDownloadTimeoutMs: Math.max(
    1000,
    readPositiveNumber(process.env.YOUTUBE_DOWNLOAD_TIMEOUT_MS, 600000)
  ),
  youtubeMaxDownloadSizeMb: readPositiveNumber(
    process.env.YOUTUBE_MAX_DOWNLOAD_SIZE_MB,
    1024
  ),
  transcriptionProvider: (process.env.TRANSCRIPTION_PROVIDER || 'local-whisper').trim(),
  whisperModel: (process.env.WHISPER_MODEL || 'Xenova/whisper-base').trim(),
  whisperLongVideoModel: (
    process.env.WHISPER_LONG_VIDEO_MODEL || 'Xenova/whisper-tiny'
  ).trim(),
  whisperLongVideoThresholdSeconds:
    readPositiveNumber(process.env.WHISPER_LONG_VIDEO_THRESHOLD_MINUTES, 10) * 60,
  whisperThreads: Math.max(0, Number(process.env.WHISPER_THREADS) || 0),
  whisperChunkConcurrency: Math.max(0, Number(process.env.WHISPER_CHUNK_CONCURRENCY) || 0),
  whisperWarmup: String(process.env.WHISPER_WARMUP || 'true').trim().toLowerCase() !== 'false',
  whisperCacheDir:
    (process.env.WHISPER_CACHE_DIR || '').trim() ||
    path.join(backendRoot, '.cache', 'whisper'),
  backendRoot,
  tmpRoot: path.join(backendRoot, 'tmp'),
  uploadsDir: path.join(backendRoot, 'tmp', 'uploads'),
  samplesDir: path.join(backendRoot, 'samples'),
};
