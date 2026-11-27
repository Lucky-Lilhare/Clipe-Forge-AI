import { env } from '../../config/env.js';
import { AppError } from '../../middleware/notFound.js';
import { assertSafeId } from '../../utils/fileUtils.js';
import {
  localStorageProvider,
  normalizeStorageKey,
} from './localStorageProvider.js';
import { cloudinaryStorageProvider } from './cloudinaryStorageProvider.js';

const STORAGE_PROVIDERS = {
  local: localStorageProvider,
  cloudinary: cloudinaryStorageProvider,
};

/**
 * Registers or overrides a named storage provider (primarily for testing or custom providers).
 */
export function registerStorageProvider(providerName, provider) {
  const normalized =
    typeof providerName === 'string' ? providerName.trim().toLowerCase() : '';
  if (!normalized || !provider) {
    throw new AppError('Invalid storage provider registration.', 400);
  }
  STORAGE_PROVIDERS[normalized] = provider;
  return provider;
}

/**
 * Resolves the configured persistent media storage provider.
 */
export function getStorageProvider(providerName = env.mediaStorageProvider) {
  const normalized =
    typeof providerName === 'string' ? providerName.trim().toLowerCase() : '';
  const provider = STORAGE_PROVIDERS[normalized];

  if (!provider) {
    throw new AppError(
      `Unsupported MEDIA_STORAGE_PROVIDER "${providerName}". Supported providers: ${Object.keys(
        STORAGE_PROVIDERS
      ).join(', ')}.`,
      500
    );
  }

  return provider;
}

/**
 * Builds a normalized temporary storage reference key for a generated clip.
 */
export function buildClipStorageKey(clipId, filename = 'video.mp4') {
  const safeClipId = assertSafeId(clipId, 'clipId');
  const safeFilename = normalizeStorageKey(String(filename));
  if (safeFilename.includes('/')) {
    throw new AppError('Invalid clip media filename.', 400);
  }
  return `clips/${safeClipId}/${safeFilename}`;
}

/**
 * Initializes the active media storage provider during backend startup.
 */
export async function initMediaStorage(providerName = env.mediaStorageProvider) {
  const provider = getStorageProvider(providerName);
  return provider.init();
}

/**
 * Returns safe media storage readiness information for health checks.
 * Never exposes internal filesystem directories or credentials.
 */
export async function getStorageStatus(providerName = env.mediaStorageProvider) {
  try {
    const provider = getStorageProvider(providerName);
    const result = await provider.init();
    return {
      provider: result.provider,
      ready: Boolean(result.ready),
    };
  } catch (err) {
    return {
      provider: providerName || 'unknown',
      ready: false,
      error: err?.message || 'Storage initialization failed',
    };
  }
}

export async function saveFile({ providerName, ...params } = {}) {
  const provider = getStorageProvider(providerName);
  return provider.saveFile(params);
}

export async function getFile(storageKey, { providerName, ...options } = {}) {
  const provider = getStorageProvider(providerName);
  return provider.getFile(storageKey, options);
}

export async function getFileMetadata(storageKey, { providerName } = {}) {
  const provider = getStorageProvider(providerName);
  return provider.getFileMetadata(storageKey);
}

export async function deleteFile(storageKey, { providerName } = {}) {
  const provider = getStorageProvider(providerName);
  return provider.deleteFile(storageKey);
}

export async function fileExists(storageKey, { providerName } = {}) {
  const provider = getStorageProvider(providerName);
  return provider.fileExists(storageKey);
}

export async function cleanupFile(storageKey, { providerName } = {}) {
  const provider = getStorageProvider(providerName);
  return provider.cleanupFile(storageKey);
}

export const storageService = {
  getStorageProvider,
  registerStorageProvider,
  buildClipStorageKey,
  initMediaStorage,
  getStorageStatus,
  saveFile,
  getFile,
  getFileMetadata,
  deleteFile,
  fileExists,
  cleanupFile,
};
