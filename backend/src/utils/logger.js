import { AsyncLocalStorage } from 'node:async_hooks';

export const LOG_LEVELS = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
  silent: 4,
};

const LEVEL_NAMES = {
  0: 'DEBUG',
  1: 'INFO',
  2: 'WARN',
  3: 'ERROR',
};

const SENSITIVE_KEY_REGEX =
  /(secret|password|passwordHash|passwd|token|apiKey|api_key|apiSecret|api_secret|jwtSecret|authorization|cookie|credential|mongoUri|connectionString)/i;

const correlationStorage = new AsyncLocalStorage();

function getSecretPool() {
  const candidates = [
    process.env.CLOUDINARY_API_SECRET,
    process.env.CLOUDINARY_API_KEY,
    process.env.JWT_SECRET,
  ];
  return candidates
    .map((val) => (typeof val === 'string' ? val.trim() : ''))
    .filter((val) => val.length >= 4);
}

/**
 * Redacts configured secrets, MongoDB credentials, bearer tokens, JWTs, and raw stack traces.
 */
export function redactSensitiveText(value) {
  if (value === undefined || value === null) return '';
  let text = String(value);

  // Redact MongoDB URI embedded user:password credentials
  text = text.replace(
    /(mongodb(?:\+srv)?:\/\/)([^:@\s]+):([^@\s]+)@/gi,
    '$1[REDACTED]:[REDACTED]@'
  );

  // Redact Bearer tokens and raw JWT strings
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  text = text.replace(
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    '[REDACTED_JWT]'
  );

  // Redact explicit env secrets
  for (const secret of getSecretPool()) {
    if (text.includes(secret)) {
      text = text.split(secret).join('[REDACTED]');
    }
  }

  return text;
}

function sanitizeMetaValue(key, val) {
  if (val === undefined || val === null) return undefined;
  if (SENSITIVE_KEY_REGEX.test(key)) {
    return '[REDACTED]';
  }
  if (typeof val === 'object') {
    if (val instanceof Error) {
      return redactSensitiveText(val.message || 'Error');
    }
    try {
      return redactSensitiveText(JSON.stringify(val));
    } catch {
      return '[Object]';
    }
  }
  return redactSensitiveText(String(val));
}

function normalizeLevel(rawLevel) {
  const key = typeof rawLevel === 'string' ? rawLevel.trim().toLowerCase() : '';
  if (Object.prototype.hasOwnProperty.call(LOG_LEVELS, key)) {
    return key;
  }
  return process.env.NODE_ENV === 'test' && !process.env.LOG_LEVEL ? 'silent' : 'info';
}

export function runWithLogContext(context = {}, fn) {
  const current = correlationStorage.getStore() || {};
  const merged = { ...current };
  for (const [k, v] of Object.entries(context || {})) {
    if (v !== undefined && v !== null && v !== '') {
      merged[k] = v;
    }
  }
  return correlationStorage.run(merged, fn);
}

export function getLogContext() {
  return correlationStorage.getStore() || {};
}

function formatMetaValue(val) {
  const str = String(val);
  if (/[\s"=]/.test(str) || str.length === 0) {
    return JSON.stringify(str);
  }
  return str;
}

export function createLogger({ level, sink } = {}) {
  const resolvedLevelName = level ? normalizeLevel(level) : normalizeLevel(process.env.LOG_LEVEL);
  const threshold = LOG_LEVELS[resolvedLevelName] ?? LOG_LEVELS.info;

  const defaultSink = (lvl, line) => {
    if (lvl === 'error') {
      process.stderr.write(`${line}\n`);
    } else if (lvl === 'warn') {
      process.stderr.write(`${line}\n`);
    } else {
      process.stdout.write(`${line}\n`);
    }
  };

  const writeLine = sink || defaultSink;

  function log(lvl, message, meta = {}) {
    const lvlNum = LOG_LEVELS[lvl] ?? LOG_LEVELS.info;
    if (lvlNum < threshold || lvl === 'silent') {
      return null;
    }

    const ctx = getLogContext();
    const mergedMeta = {
      ...ctx,
      ...(meta && typeof meta === 'object' ? meta : {}),
    };

    const orderedKeys = [
      'requestId',
      'jobId',
      'jobType',
      'clipId',
      'stage',
      'durationMs',
      'errorCode',
    ];
    const usedKeys = new Set();
    const parts = [new Date().toISOString(), LEVEL_NAMES[lvlNum] || 'INFO'];

    for (const key of orderedKeys) {
      if (mergedMeta[key] !== undefined && mergedMeta[key] !== null && mergedMeta[key] !== '') {
        const clean = sanitizeMetaValue(key, mergedMeta[key]);
        if (clean !== undefined) {
          parts.push(`${key}=${formatMetaValue(clean)}`);
          usedKeys.add(key);
        }
      }
    }

    for (const [key, val] of Object.entries(mergedMeta)) {
      if (usedKeys.has(key) || key === 'message') continue;
      const clean = sanitizeMetaValue(key, val);
      if (clean !== undefined && clean !== '') {
        parts.push(`${key}=${formatMetaValue(clean)}`);
      }
    }

    const safeMessage = redactSensitiveText(
      typeof message === 'string' ? message.split(/\r?\n/)[0] : String(message || '')
    );
    parts.push(`message=${JSON.stringify(safeMessage)}`);

    const formatted = parts.join(' ');
    writeLine(lvl, formatted);
    return formatted;
  }

  return {
    level: resolvedLevelName,
    debug: (message, meta) => log('debug', message, meta),
    info: (message, meta) => log('info', message, meta),
    warn: (message, meta) => log('warn', message, meta),
    error: (message, meta) => log('error', message, meta),
  };
}

export const logger = createLogger();
