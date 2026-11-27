import mongoose from 'mongoose';
import { env } from './env.js';
import { logger } from '../utils/logger.js';

let activeConnectionPromise = null;
let listenersRegistered = false;

const READY_STATE_LABELS = {
  0: 'disconnected',
  1: 'connected',
  2: 'connecting',
  3: 'disconnecting',
};

function validateMongoUri(uri) {
  if (typeof uri !== 'string' || !uri.trim()) {
    throw new Error(
      'MongoDB connection failed: MONGODB_URI is missing. Set MONGODB_URI in backend/.env.'
    );
  }

  const trimmed = uri.trim();
  if (!/^mongodb(\+srv)?:\/\//i.test(trimmed)) {
    throw new Error(
      'MongoDB connection failed: MONGODB_URI must start with mongodb:// or mongodb+srv://.'
    );
  }

  return trimmed;
}

function registerConnectionListeners() {
  if (listenersRegistered) return;
  listenersRegistered = true;

  mongoose.connection.on('error', (err) => {
    logger.error('MongoDB connection error', {
      errorCode: 'MONGODB_CONNECTION_ERROR',
      detail: err?.message || 'Unknown error',
    });
  });

  mongoose.connection.on('disconnected', () => {
    if (env.nodeEnv !== 'test') {
      logger.warn('MongoDB disconnected', { errorCode: 'MONGODB_DISCONNECTED' });
    }
  });
}

/**
 * Establishes a single shared Mongoose connection.
 * Fails explicitly if MONGODB_URI is missing, malformed, or unreachable.
 */
export async function connectDatabase(uri = env.mongoUri) {
  const validUri = validateMongoUri(uri);
  registerConnectionListeners();

  if (mongoose.connection.readyState === 1) {
    return mongoose.connection;
  }

  if (activeConnectionPromise) {
    return activeConnectionPromise;
  }

  activeConnectionPromise = mongoose
    .connect(validUri, {
      serverSelectionTimeoutMS: 5000,
    })
    .then((m) => m.connection)
    .catch((err) => {
      throw new Error(
        `Unable to connect to MongoDB: ${err?.message || 'Connection refused'}`
      );
    })
    .finally(() => {
      activeConnectionPromise = null;
    });

  return activeConnectionPromise;
}

/**
 * Gracefully closes the active MongoDB connection.
 */
export async function disconnectDatabase() {
  activeConnectionPromise = null;
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
}

/**
 * Returns safe connection state without exposing credentials or URI.
 */
export function getDatabaseStatus() {
  const state = mongoose.connection.readyState;
  return {
    status: READY_STATE_LABELS[state] || 'disconnected',
  };
}

/**
 * Performs an active lightweight ping against MongoDB for readiness checks.
 */
export async function pingDatabase() {
  if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
    return {
      ok: false,
      status: READY_STATE_LABELS[mongoose.connection.readyState] || 'disconnected',
    };
  }
  try {
    await mongoose.connection.db.admin().ping();
    return { ok: true, status: 'connected' };
  } catch (err) {
    return {
      ok: false,
      status: 'error',
      error: err?.message || 'MongoDB ping failed',
    };
  }
}
