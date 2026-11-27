import crypto from 'crypto';
import fsSync from 'fs';
import fs from 'fs/promises';
import path from 'path';
import { pipeline } from 'stream/promises';
import { env } from '../../config/env.js';
import { AppError } from '../../middleware/notFound.js';

const SAFE_SEGMENT_REGEX = /^[a-zA-Z0-9._-]+$/;

function inferContentType(storageKey) {
  const ext = path.extname(storageKey).toLowerCase();
  if (ext === '.mov') return 'video/quicktime';
  if (ext === '.webm') return 'video/webm';
  return 'video/mp4';
}

/**
 * Validates and normalizes an opaque storage key (e.g. "clips/clip-123/video.mp4"),
 * rejecting path traversal, backslashes, drive prefixes, and invalid characters.
 */
export function normalizeStorageKey(storageKey) {
  if (typeof storageKey !== 'string') {
    throw new AppError('Media storage key must be a non-empty string.', 400);
  }

  const trimmed = storageKey.trim();
  if (
    !trimmed ||
    trimmed.includes('\0') ||
    trimmed.includes('\\') ||
    trimmed.includes(':') ||
    trimmed.startsWith('/') ||
    trimmed.endsWith('/')
  ) {
    throw new AppError('Invalid media storage key.', 400);
  }

  const segments = trimmed.split('/');
  for (const segment of segments) {
    if (
      !segment ||
      segment === '.' ||
      segment === '..' ||
      !SAFE_SEGMENT_REGEX.test(segment)
    ) {
      throw new AppError('Invalid media storage key.', 400);
    }
  }

  return segments.join('/');
}

/**
 * Creates a local filesystem media storage provider scoped strictly to `storageRoot`.
 */
export function createLocalStorageProvider({ storageRoot = env.mediaStorageRoot } = {}) {
  if (!storageRoot || typeof storageRoot !== 'string') {
    throw new Error('MEDIA_STORAGE_ROOT is missing or invalid.');
  }

  const resolvedRoot = path.resolve(storageRoot);
  if (resolvedRoot === path.parse(resolvedRoot).root) {
    throw new Error('MEDIA_STORAGE_ROOT cannot be a filesystem root directory.');
  }

  function resolveInternalPath(storageKey) {
    const normalizedKey = normalizeStorageKey(storageKey);
    const targetPath = path.resolve(resolvedRoot, ...normalizedKey.split('/'));

    if (!targetPath.startsWith(resolvedRoot + path.sep)) {
      throw new AppError('Invalid media storage key path boundary.', 400);
    }

    return { normalizedKey, targetPath };
  }

  return {
    providerName: 'local',

    async init() {
      await fs.mkdir(resolvedRoot, { recursive: true });
      await fs.access(resolvedRoot);
      return {
        provider: 'local',
        ready: true,
      };
    },

    resolveInternalPath(storageKey) {
      return resolveInternalPath(storageKey);
    },

    async saveFile({
      sourcePath = null,
      buffer = null,
      stream = null,
      storageKey,
      contentType = null,
    } = {}) {
      const { normalizedKey, targetPath } = resolveInternalPath(storageKey);

      if (!sourcePath && !buffer && !stream) {
        throw new AppError(
          'saveFile requires one of sourcePath, buffer, or stream.',
          400
        );
      }

      const parentDir = path.dirname(targetPath);
      await fs.mkdir(parentDir, { recursive: true });

      const tmpToken = crypto.randomBytes(6).toString('hex');
      const tempTarget = `${targetPath}.${tmpToken}.tmp`;

      try {
        if (sourcePath) {
          await fs.copyFile(sourcePath, tempTarget);
        } else if (Buffer.isBuffer(buffer)) {
          await fs.writeFile(tempTarget, buffer);
        } else if (stream) {
          await pipeline(stream, fsSync.createWriteStream(tempTarget));
        }

        const tmpStats = await fs.stat(tempTarget);
        if (!tmpStats.isFile() || tmpStats.size <= 0) {
          throw new AppError('Refusing to store an empty media file.', 400);
        }

        await fs.rename(tempTarget, targetPath);

        return {
          storageProvider: 'local',
          storageKey: normalizedKey,
          sizeBytes: tmpStats.size,
          contentType: contentType || inferContentType(normalizedKey),
        };
      } catch (err) {
        await fs.rm(tempTarget, { force: true }).catch(() => {});
        throw err;
      }
    },

    async getFileMetadata(storageKey) {
      const { normalizedKey, targetPath } = resolveInternalPath(storageKey);

      let stats;
      try {
        stats = await fs.stat(targetPath);
      } catch {
        throw new AppError(
          `Stored media file was not found for key: ${normalizedKey}`,
          404
        );
      }

      if (!stats.isFile() || stats.size <= 0) {
        throw new AppError(
          `Stored media file is empty or invalid for key: ${normalizedKey}`,
          404
        );
      }

      return {
        storageProvider: 'local',
        storageKey: normalizedKey,
        exists: true,
        sizeBytes: stats.size,
        contentType: inferContentType(normalizedKey),
        lastModified: stats.mtime,
      };
    },

    async getFile(storageKey, options = {}) {
      const metadata = await this.getFileMetadata(storageKey);
      const { targetPath } = resolveInternalPath(metadata.storageKey);

      const streamOpts = {};
      if (options.start !== undefined) {
        if (!Number.isInteger(options.start) || options.start < 0) {
          throw new AppError('Invalid byte range start.', 416);
        }
        streamOpts.start = options.start;
      }
      if (options.end !== undefined) {
        if (
          !Number.isInteger(options.end) ||
          options.end < 0 ||
          options.end >= metadata.sizeBytes ||
          (streamOpts.start !== undefined && options.end < streamOpts.start)
        ) {
          throw new AppError('Invalid byte range end.', 416);
        }
        streamOpts.end = options.end;
      }

      const stream = fsSync.createReadStream(targetPath, streamOpts);
      return {
        ...metadata,
        stream,
      };
    },

    async fileExists(storageKey) {
      const { targetPath } = resolveInternalPath(storageKey);
      try {
        const stats = await fs.stat(targetPath);
        return stats.isFile() && stats.size > 0;
      } catch {
        return false;
      }
    },

    async deleteFile(storageKey) {
      const { normalizedKey, targetPath } = resolveInternalPath(storageKey);
      const existed = await this.fileExists(normalizedKey);

      await fs.rm(targetPath, { force: true });

      // Remove now-empty leaf clip directories (e.g. clips/<clipId>) safely
      const parentDir = path.dirname(targetPath);
      if (
        parentDir !== resolvedRoot &&
        parentDir.startsWith(resolvedRoot + path.sep)
      ) {
        await fs.rmdir(parentDir).catch(() => {});
      }

      return {
        deleted: existed,
        storageKey: normalizedKey,
      };
    },

    async cleanupFile(storageKey) {
      const normalizedKey = normalizeStorageKey(storageKey);
      try {
        await this.deleteFile(normalizedKey);
        return { cleaned: true, storageKey: normalizedKey };
      } catch {
        return { cleaned: false, storageKey: normalizedKey };
      }
    },
  };
}

export const localStorageProvider = createLocalStorageProvider();
