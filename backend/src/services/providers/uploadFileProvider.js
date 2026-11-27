import fs from 'fs/promises';
import path from 'path';
import { env } from '../../config/env.js';
import { AppError } from '../../middleware/notFound.js';
import { assertSafeId, fileExists } from '../../utils/fileUtils.js';
import { assertValidSourceDuration } from '../../utils/sourceUrlUtils.js';
import { probeVideoMetadata } from '../ffmpegService.js';
import { uploadedSourceRepository } from '../../repositories/uploadedSourceRepository.js';
import { logger } from '../../utils/logger.js';

const SUPPORTED_UPLOAD_EXTENSIONS = new Set(['.mp4', '.mov', '.webm']);
const SUPPORTED_UPLOAD_CONTAINERS = new Set(['mp4', 'mov', 'webm', 'matroska']);
const SUPPORTED_VIDEO_CODECS = new Set([
  'h264',
  'hevc',
  'h265',
  'vp8',
  'vp9',
  'av1',
  'mpeg4',
  'prores',
  'theora',
]);
const MP4_MOV_ATOMS = new Set(['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot']);

/**
 * Inspects file magic bytes/header boxes to reject spoofed non-video payloads early.
 */
export async function inspectVideoFileSignature(filePath, ext) {
  let handle;
  try {
    handle = await fs.open(filePath, 'r');
    const buf = Buffer.alloc(64);
    const { bytesRead } = await handle.read(buf, 0, 64, 0);
    if (bytesRead < 12) {
      return { valid: false, detectedType: 'too_small' };
    }

    if (ext === '.webm') {
      const isEbml =
        buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3;
      return isEbml
        ? { valid: true, detectedType: 'webm/ebml' }
        : { valid: false, detectedType: 'non_ebml_payload' };
    }

    if (ext === '.mp4' || ext === '.mov') {
      const boxType = buf.subarray(4, 8).toString('ascii');
      return MP4_MOV_ATOMS.has(boxType)
        ? { valid: true, detectedType: `isobmff/${boxType}` }
        : { valid: false, detectedType: 'non_isobmff_payload' };
    }

    return { valid: false, detectedType: 'unsupported_extension' };
  } catch {
    return { valid: false, detectedType: 'unreadable' };
  } finally {
    await handle?.close().catch(() => { });
  }
}

/**
 * Removes expired unused ('active') uploaded files older than TTL.
 * Never removes sources whose status is currently 'processing'.
 */
export async function cleanupExpiredUploads(now = new Date()) {
  const expiredRecords = await uploadedSourceRepository.findExpiredSources(now);
  let removedCount = 0;

  await Promise.all(
    expiredRecords.map(async (record) => {
      if (record.status === 'processing') return;
      if (record.storedPath) {
        await fs.rm(record.storedPath, { force: true }).catch(() => { });
      }
      await uploadedSourceRepository.deleteSource(record.sourceId).catch(() => null);
      removedCount += 1;
    })
  );

  return removedCount;
}

/**
 * Validates an uploaded file on disk with FFprobe and persists temporary metadata to MongoDB.
 * Deletes the uploaded file immediately if validation fails.
 */
export async function registerUploadedVideo({
  filePath,
  originalFilename = 'uploaded-video.mp4',
  sizeBytes = 0,
}) {
  if (!filePath) {
    throw new AppError('Uploaded file path is missing.', 400);
  }

  const resolvedPath = path.resolve(filePath);
  const exists = await fileExists(resolvedPath);
  if (!exists) {
    await fs.rm(resolvedPath, { force: true }).catch(() => { });
    throw new AppError('Uploaded file is empty or could not be saved.', 400);
  }

  const ext = path.extname(resolvedPath).toLowerCase();
  if (!SUPPORTED_UPLOAD_EXTENSIONS.has(ext)) {
    await fs.rm(resolvedPath, { force: true }).catch(() => { });
    throw new AppError(
      `Unsupported uploaded video format "${ext}". Allowed formats: .mp4, .mov, .webm.`,
      400,
      'INVALID_MEDIA'
    );
  }

  const stat = await fs.stat(resolvedPath).catch(() => null);
  const actualBytes = stat?.size || Number(sizeBytes) || 0;
  if (actualBytes <= 0 || actualBytes > env.maxUploadSizeBytes) {
    await fs.rm(resolvedPath, { force: true }).catch(() => { });
    throw new AppError(
      'Uploaded video size is empty or exceeds maximum allowed size.',
      actualBytes > env.maxUploadSizeBytes ? 413 : 400,
      actualBytes > env.maxUploadSizeBytes ? 'PAYLOAD_TOO_LARGE' : 'INVALID_MEDIA'
    );
  }

  const sigCheck = await inspectVideoFileSignature(resolvedPath, ext);
  if (!sigCheck.valid) {
    await fs.rm(resolvedPath, { force: true }).catch(() => { });
    logger.warn('Rejected upload failing binary media signature check', {
      limitType: 'upload_signature',
      detectedType: sigCheck.detectedType,
      errorCode: 'INVALID_MEDIA',
    });
    throw new AppError(
      'Uploaded file binary header does not match a supported MP4, MOV, or WebM video.',
      400,
      'INVALID_MEDIA'
    );
  }

  let metadata;
  try {
    metadata = await probeVideoMetadata(resolvedPath);
  } catch (err) {
    await fs.rm(resolvedPath, { force: true }).catch(() => { });
    throw new AppError(
      `Uploaded file is not a valid video container: ${err.message}`,
      400,
      'INVALID_MEDIA'
    );
  }

  if (
    !SUPPORTED_UPLOAD_CONTAINERS.has(metadata.format) ||
    (metadata.codec && !SUPPORTED_VIDEO_CODECS.has(metadata.codec)) ||
    metadata.width <= 0 ||
    metadata.height <= 0 ||
    metadata.duration <= 0
  ) {
    await fs.rm(resolvedPath, { force: true }).catch(() => { });
    throw new AppError(
      `Uploaded file container/codec "${metadata.format}/${metadata.codec || 'unknown'}" is unsupported or contains invalid video dimensions.`,
      400,
      'INVALID_MEDIA'
    );
  }

  try {
    assertValidSourceDuration(metadata.duration);
  } catch (err) {
    await fs.rm(resolvedPath, { force: true }).catch(() => { });
    throw err;
  }

  cleanupExpiredUploads().catch(() => { });

  const safeFilename = path.basename(resolvedPath);
  const sourceId = assertSafeId(path.basename(resolvedPath, ext), 'sourceId');
  const displayName =
    path.basename(String(originalFilename)).slice(0, 120) || 'Uploaded Video';

  const record = await uploadedSourceRepository.createSource({
    sourceId,
    sourceType: 'upload',
    originalFilename: displayName,
    safeFilename,
    storedPath: resolvedPath,
    sizeBytes: Number(sizeBytes) || 0,
    duration: metadata.duration,
    width: metadata.width,
    height: metadata.height,
    fps: metadata.fps,
    format: metadata.format,
    hasAudio: metadata.hasAudio,
    status: 'active',
    expiresAt: new Date(Date.now() + env.tempDataRetentionMs),
  });

  return {
    sourceType: 'upload',
    sourceId: record.sourceId,
    uploadId: record.sourceId,
    sourceDuration: record.duration,
    sourceWidth: record.width,
    sourceHeight: record.height,
    fps: record.fps,
    format: record.format,
    hasAudio: record.hasAudio,
    sizeBytes: record.sizeBytes,
  };
}

/**
 * Checks whether an upload sourceId is currently active/processing in MongoDB.
 */
export async function hasRegisteredUpload(sourceId) {
  const record = await uploadedSourceRepository.getSourceById(sourceId);
  return Boolean(
    record && (record.status === 'active' || record.status === 'processing')
  );
}

/**
 * Upload File Source Provider
 * ---------------------------
 * Resolves a validated server-generated `sourceId` from MongoDB into the
 * normalized source contract with `isTemporary: true` and guaranteed cleanup.
 */
export const uploadFileProvider = {
  sourceType: 'upload',

  async acquireSource({ sourceId } = {}) {
    assertSafeId(sourceId, 'sourceId');

    const record = await uploadedSourceRepository.getSourceById(sourceId);
    if (
      !record ||
      record.status === 'expired' ||
      record.status === 'deleted' ||
      record.status === 'completed'
    ) {
      throw new AppError(
        `Uploaded video source "${sourceId}" was not found or has expired. Please upload the file again.`,
        404
      );
    }

    if (record.expiresAt && new Date(record.expiresAt).getTime() <= Date.now()) {
      await uploadedSourceRepository.deleteSource(sourceId).catch(() => null);
      await fs.rm(record.storedPath, { force: true }).catch(() => { });
      throw new AppError(
        `Uploaded video source "${sourceId}" has expired. Please upload the file again.`,
        404
      );
    }

    const exists = await fileExists(record.storedPath);
    if (!exists) {
      await uploadedSourceRepository.deleteSource(sourceId).catch(() => null);
      throw new AppError(
        `Uploaded video file for source "${sourceId}" is no longer available. Please upload again.`,
        404
      );
    }

    await uploadedSourceRepository.updateSource(sourceId, { status: 'processing' });

    return {
      sourceType: 'upload',
      sourceId: record.sourceId,
      sourceLabel: record.originalFilename,
      localPath: record.storedPath,
      isTemporary: true,
      duration: record.duration,
      width: record.width,
      height: record.height,
      fps: record.fps,
      format: record.format,
      hasAudio: record.hasAudio,
      async cleanup() {
        await uploadedSourceRepository
          .deleteSource(record.sourceId)
          .catch(() => { });
        await fs.rm(record.storedPath, { force: true }).catch(() => { });
      },
    };
  },
};
