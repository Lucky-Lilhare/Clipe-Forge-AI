import { v2 as defaultCloudinary } from 'cloudinary';
import fs from 'fs/promises';
import path from 'path';
import { Readable } from 'stream';
import { env } from '../../config/env.js';
import { AppError } from '../../middleware/notFound.js';
import { normalizeStorageKey } from './localStorageProvider.js';

const VIDEO_EXT_REGEX = /\.(mp4|mov|webm)$/i;

function inferContentTypeFromFormat(format = 'mp4', fallbackKey = '') {
  const normalizedFormat = String(format || '').toLowerCase();
  if (normalizedFormat === 'mov' || fallbackKey.endsWith('.mov')) {
    return 'video/quicktime';
  }
  if (normalizedFormat === 'webm' || fallbackKey.endsWith('.webm')) {
    return 'video/webm';
  }
  return 'video/mp4';
}

function isNotFoundError(err) {
  const status = err?.http_code || err?.error?.http_code || err?.statusCode;
  return status === 404;
}

/**
 * Maps an opaque storage key (e.g. "clips/clip-123/video.mp4") or an existing
 * Cloudinary public_id (e.g. "clipforge/clips/clip-123/video") to a safe,
 * deterministic Cloudinary public_id without duplicating folder prefixes.
 */
export function toCloudinaryPublicId(storageKey, folder = env.cloudinary.folder) {
  const normalizedKey = normalizeStorageKey(storageKey);
  const withoutExt = normalizedKey.replace(VIDEO_EXT_REGEX, '');
  const cleanFolder = String(folder || '')
    .trim()
    .replace(/^\/+|\/+$/g, '');

  if (!cleanFolder) {
    return withoutExt;
  }

  const normalizedFolder = normalizeStorageKey(cleanFolder);
  if (
    withoutExt === normalizedFolder ||
    withoutExt.startsWith(`${normalizedFolder}/`)
  ) {
    return withoutExt;
  }

  return `${normalizedFolder}/${withoutExt}`;
}

/**
 * Creates a Cloudinary media storage provider implementing the shared storage contract.
 * Supports dependency injection (`cloudinaryClient`, `fetchFn`) for isolated unit/integration tests.
 */
export function createCloudinaryStorageProvider({
  cloudName,
  apiKey,
  apiSecret,
  folder,
  cloudinaryClient = defaultCloudinary,
  fetchFn = globalThis.fetch,
} = {}) {
  let configured = false;

  function resolveConfig() {
    const resolvedCloudName = String(
      cloudName !== undefined ? cloudName : env.cloudinary.cloudName || ''
    ).trim();
    const resolvedApiKey = String(
      apiKey !== undefined ? apiKey : env.cloudinary.apiKey || ''
    ).trim();
    const resolvedApiSecret = String(
      apiSecret !== undefined ? apiSecret : env.cloudinary.apiSecret || ''
    ).trim();
    const resolvedFolder = String(
      folder !== undefined ? folder : env.cloudinary.folder || ''
    ).trim();

    const missing = [];
    if (!resolvedCloudName) missing.push('CLOUDINARY_CLOUD_NAME');
    if (!resolvedApiKey) missing.push('CLOUDINARY_API_KEY');
    if (!resolvedApiSecret) missing.push('CLOUDINARY_API_SECRET');

    if (missing.length > 0) {
      throw new AppError(
        `Cloudinary media storage is selected, but required environment variables are missing: ${missing.join(
          ', '
        )}.`,
        500
      );
    }

    return {
      cloudName: resolvedCloudName,
      apiKey: resolvedApiKey,
      apiSecret: resolvedApiSecret,
      folder: resolvedFolder,
    };
  }

  function scrubSecrets(message) {
    let text = String(message || 'Unknown error');
    const resolvedApiKey = String(
      apiKey !== undefined ? apiKey : env.cloudinary.apiKey || ''
    ).trim();
    const resolvedApiSecret = String(
      apiSecret !== undefined ? apiSecret : env.cloudinary.apiSecret || ''
    ).trim();
    if (resolvedApiSecret) text = text.split(resolvedApiSecret).join('[REDACTED]');
    if (resolvedApiKey) text = text.split(resolvedApiKey).join('[REDACTED]');
    return text;
  }

  function ensureConfigured() {
    const creds = resolveConfig();
    if (!configured) {
      cloudinaryClient.config({
        cloud_name: creds.cloudName,
        api_key: creds.apiKey,
        api_secret: creds.apiSecret,
        secure: true,
      });
      configured = true;
    }
    return creds;
  }

  async function lookupResource(publicId) {
    ensureConfigured();
    try {
      const resource = await cloudinaryClient.api.resource(publicId, {
        resource_type: 'video',
      });
      if (!resource || !resource.public_id || Number(resource.bytes) <= 0) {
        return null;
      }
      return resource;
    } catch (err) {
      if (isNotFoundError(err)) {
        return null;
      }
      const rawMsg = err?.message || err?.error?.message || 'Unknown error';
      throw new AppError(
        `Cloudinary metadata lookup failed: ${scrubSecrets(rawMsg)}`,
        502
      );
    }
  }

  function uploadStreamToCloudinary({ buffer, stream, uploadOptions }) {
    return new Promise((resolve, reject) => {
      const uploadStream = cloudinaryClient.uploader.upload_stream(
        uploadOptions,
        (err, result) => {
          if (err) return reject(err);
          return resolve(result);
        }
      );

      if (Buffer.isBuffer(buffer)) {
        Readable.from(buffer).pipe(uploadStream);
      } else {
        stream.pipe(uploadStream);
      }
    });
  }

  return {
    providerName: 'cloudinary',

    toPublicId(storageKey) {
      return toCloudinaryPublicId(storageKey, folder);
    },

    async init() {
      ensureConfigured();
      return {
        provider: 'cloudinary',
        ready: true,
      };
    },

    async saveFile({
      sourcePath = null,
      buffer = null,
      stream = null,
      storageKey,
      contentType = 'video/mp4',
    } = {}) {
      const { folder: activeFolder } = ensureConfigured();
      const publicId = toCloudinaryPublicId(storageKey, activeFolder);

      if (!sourcePath && !buffer && !stream) {
        throw new AppError(
          'saveFile requires one of sourcePath, buffer, or stream.',
          400
        );
      }

      if (sourcePath) {
        const stats = await fs.stat(sourcePath);
        if (!stats.isFile() || stats.size <= 0) {
          throw new AppError('Refusing to upload an empty media file.', 400);
        }
      } else if (Buffer.isBuffer(buffer) && buffer.length <= 0) {
        throw new AppError('Refusing to upload an empty media buffer.', 400);
      }

      // Avoid duplicate uploads when this stable publicId already exists in Cloudinary
      const existing = await lookupResource(publicId);
      if (existing) {
        return {
          storageProvider: 'cloudinary',
          storageKey: existing.public_id,
          sizeBytes: Number(existing.bytes),
          contentType:
            contentType || inferContentTypeFromFormat(existing.format, storageKey),
        };
      }

      const ext = path.extname(String(storageKey)).replace(/^\./, '').toLowerCase();
      const uploadOptions = {
        resource_type: 'video',
        public_id: publicId,
        overwrite: false,
        unique_filename: false,
        use_filename: false,
        ...(ext ? { format: ext } : {}),
      };

      let result;
      try {
        if (sourcePath) {
          result = await cloudinaryClient.uploader.upload(sourcePath, uploadOptions);
        } else {
          result = await uploadStreamToCloudinary({
            buffer,
            stream,
            uploadOptions,
          });
        }
      } catch (err) {
        const rawMsg = err?.message || err?.error?.message || 'Upload error';
        throw new AppError(
          `Cloudinary video upload failed: ${scrubSecrets(rawMsg)}`,
          502
        );
      }

      if (!result?.public_id || Number(result.bytes) <= 0) {
        throw new AppError('Cloudinary upload returned incomplete asset metadata.', 502);
      }

      return {
        storageProvider: 'cloudinary',
        storageKey: result.public_id,
        sizeBytes: Number(result.bytes),
        contentType:
          contentType || inferContentTypeFromFormat(result.format, storageKey),
      };
    },

    async getFileMetadata(storageKey) {
      const { folder: activeFolder } = ensureConfigured();
      const publicId = toCloudinaryPublicId(storageKey, activeFolder);
      const resource = await lookupResource(publicId);

      if (!resource) {
        throw new AppError(
          `Stored media file was not found in Cloudinary for key: ${publicId}`,
          404
        );
      }

      const secureUrl =
        resource.secure_url ||
        cloudinaryClient.url(resource.public_id, {
          resource_type: 'video',
          secure: true,
          format: resource.format || 'mp4',
        });

      return {
        storageProvider: 'cloudinary',
        storageKey: resource.public_id,
        exists: true,
        sizeBytes: Number(resource.bytes),
        contentType: inferContentTypeFromFormat(resource.format, storageKey),
        lastModified: resource.created_at ? new Date(resource.created_at) : null,
        secureUrl,
      };
    },

    async getFile(storageKey, options = {}) {
      const metadata = await this.getFileMetadata(storageKey);

      const headers = {};
      const hasStart = options.start !== undefined;
      const hasEnd = options.end !== undefined;

      if (hasStart) {
        if (!Number.isInteger(options.start) || options.start < 0) {
          throw new AppError('Invalid byte range start.', 416);
        }
      }
      if (hasEnd) {
        if (
          !Number.isInteger(options.end) ||
          options.end < 0 ||
          options.end >= metadata.sizeBytes ||
          (hasStart && options.end < options.start)
        ) {
          throw new AppError('Invalid byte range end.', 416);
        }
      }

      if (hasStart || hasEnd) {
        const rangeStart = hasStart ? options.start : 0;
        const rangeEnd = hasEnd ? options.end : metadata.sizeBytes - 1;
        headers.Range = `bytes=${rangeStart}-${rangeEnd}`;
      }

      if (typeof fetchFn !== 'function') {
        throw new AppError('HTTP fetch client is unavailable for Cloudinary streaming.', 500);
      }

      const upstream = await fetchFn(metadata.secureUrl, { headers });
      if (!upstream || !upstream.ok || !upstream.body) {
        throw new AppError(
          `Failed to stream video from Cloudinary (HTTP ${upstream?.status || 'error'}).`,
          upstream?.status === 404 ? 404 : 502
        );
      }

      const nodeStream =
        typeof upstream.body.pipe === 'function'
          ? upstream.body
          : Readable.fromWeb(upstream.body);

      return {
        storageProvider: metadata.storageProvider,
        storageKey: metadata.storageKey,
        exists: true,
        sizeBytes: metadata.sizeBytes,
        contentType: metadata.contentType,
        lastModified: metadata.lastModified,
        stream: nodeStream,
      };
    },

    async fileExists(storageKey) {
      const { folder: activeFolder } = ensureConfigured();
      const publicId = toCloudinaryPublicId(storageKey, activeFolder);
      const resource = await lookupResource(publicId);
      return Boolean(resource);
    },

    async deleteFile(storageKey) {
      const { folder: activeFolder } = ensureConfigured();
      const publicId = toCloudinaryPublicId(storageKey, activeFolder);

      let result;
      try {
        result = await cloudinaryClient.uploader.destroy(publicId, {
          resource_type: 'video',
          invalidate: true,
        });
      } catch (err) {
        const rawMsg = err?.message || err?.error?.message || 'Delete error';
        throw new AppError(
          `Cloudinary video deletion failed: ${scrubSecrets(rawMsg)}`,
          502
        );
      }

      const outcome = result?.result;
      return {
        deleted: outcome === 'ok',
        storageKey: publicId,
      };
    },

    async cleanupFile(storageKey) {
      const { folder: activeFolder } = ensureConfigured();
      const publicId = toCloudinaryPublicId(storageKey, activeFolder);
      try {
        await this.deleteFile(publicId);
        return { cleaned: true, storageKey: publicId };
      } catch {
        return { cleaned: false, storageKey: publicId };
      }
    },
  };
}

export const cloudinaryStorageProvider = createCloudinaryStorageProvider();
