import fs from 'fs/promises';
import { env } from '../config/env.js';
import { clipRepository } from '../repositories/clipRepository.js';
import { generationJobRepository } from '../repositories/generationJobRepository.js';
import { uploadedSourceRepository } from '../repositories/uploadedSourceRepository.js';
import { storageService } from './storage/storageService.js';
import { cleanupExpiredJobs, cleanupJobDirectory } from '../utils/fileUtils.js';
import { logger } from '../utils/logger.js';

const inFlightClipCleanups = new Map();

function buildProtectedSet(activeJobs = [], activeLocalIds = new Set()) {
  const protectedJobIds = new Set(activeLocalIds);
  const protectedClipIds = new Set();
  const protectedSourceIds = new Set();

  for (const job of activeJobs) {
    if (job.jobId) protectedJobIds.add(job.jobId);
    if (job.clipId) protectedClipIds.add(job.clipId);
    if (job.parentClipId) protectedClipIds.add(job.parentClipId);
    if (job.sourceId) protectedSourceIds.add(job.sourceId);
    if (Array.isArray(job.clipIds)) {
      for (const cid of job.clipIds) {
        if (cid) protectedClipIds.add(cid);
      }
    }
  }

  return { protectedJobIds, protectedClipIds, protectedSourceIds };
}

/**
 * Idempotently deletes a temporary generated clip, its stored media file (local or Cloudinary),
 * and its parent GenerationJob record once no sibling clips or active workers depend on it.
 */
export async function cleanupClipAndAssociatedData(
  clipId,
  { reason = 'cleanup' } = {}
) {
  if (!clipId) return { cleaned: false, skipped: 'missing_id' };

  if (inFlightClipCleanups.has(clipId)) {
    return inFlightClipCleanups.get(clipId);
  }

  const run = (async () => {
    const activeRefs = await generationJobRepository.countActiveJobsReferencingClip(
      clipId
    );
    if (activeRefs > 0) {
      logger.debug('Skipped cleanup for clip referenced by active job', {
        clipId,
        reason,
      });
      return { cleaned: false, skipped: 'active_job' };
    }

    const existing = await clipRepository.getClipById(clipId);
    if (!existing) {
      return { cleaned: true, alreadyDeleted: true };
    }

    if (existing.videoStorageKey) {
      await storageService
        .cleanupFile(existing.videoStorageKey, {
          providerName: existing.videoStorageProvider || env.mediaStorageProvider,
        })
        .catch(() => {});
    } else if (existing.outputPath) {
      await fs.rm(existing.outputPath, { force: true }).catch(() => {});
    }

    await clipRepository.deleteClip(clipId).catch(() => null);

    const jobId = existing.jobId || existing.generationJobId;
    if (jobId) {
      const siblingCount = await clipRepository.countClipsForJob(jobId);
      if (siblingCount === 0) {
        await generationJobRepository.deleteJob(jobId).catch(() => null);
        await cleanupJobDirectory(jobId).catch(() => {});
      }
    }

    logger.info('Temporary clip cleaned up', {
      clipId,
      jobId: jobId || null,
      reason,
      storageProvider: existing.videoStorageProvider || env.mediaStorageProvider,
    });

    return { cleaned: true, clipId, jobId: jobId || null };
  })();

  inFlightClipCleanups.set(clipId, run);
  try {
    return await run;
  } finally {
    if (inFlightClipCleanups.get(clipId) === run) {
      inFlightClipCleanups.delete(clipId);
    }
  }
}

/**
 * Cleans up temporary clip data after a successful user download.
 */
export async function cleanupDownloadedClip(clipId) {
  if (!clipId) return { cleaned: false };
  await clipRepository
    .updateClip(clipId, { downloadedAt: new Date() })
    .catch(() => null);
  return cleanupClipAndAssociatedData(clipId, { reason: 'post_download' });
}

/**
 * Sweeps expired temporary clips, abandoned jobs, uploaded source files, and stale temp directories.
 * Never deletes records or files belonging to queued/processing jobs.
 */
export async function cleanupExpiredTempData({
  now = new Date(),
  retentionMs = env.tempDataRetentionMs,
  activeLocalJobIds = new Set(),
} = {}) {
  const safeNow = now instanceof Date ? now : new Date(now);
  const cutoffDate = new Date(safeNow.getTime() - Math.max(1000, retentionMs));

  const activeJobs = await generationJobRepository.listActiveJobs();
  const { protectedJobIds, protectedClipIds, protectedSourceIds } = buildProtectedSet(
    activeJobs,
    activeLocalJobIds
  );

  let cleanedClips = 0;
  let cleanedJobs = 0;
  let cleanedSources = 0;

  // 1. Delete expired temporary clips + their local/Cloudinary stored assets
  const expiredClips = await clipRepository.findExpiredClips(cutoffDate, safeNow);
  for (const clip of expiredClips) {
    const jobId = clip.jobId || clip.generationJobId;
    if (protectedClipIds.has(clip.clipId) || (jobId && protectedJobIds.has(jobId))) {
      continue;
    }
    const res = await cleanupClipAndAssociatedData(clip.clipId, {
      reason: 'ttl_expired',
    }).catch(() => ({ cleaned: false }));
    if (res?.cleaned && !res.alreadyDeleted) {
      cleanedClips += 1;
    }
  }

  // 2. Delete expired terminal job records & temp folders (queued/processing never included)
  const expiredJobs = await generationJobRepository.findExpiredTerminalJobs(
    cutoffDate,
    safeNow
  );
  for (const job of expiredJobs) {
    if (protectedJobIds.has(job.jobId)) continue;
    const remainingClips = await clipRepository.countClipsForJob(job.jobId);
    if (remainingClips > 0) continue;

    const deleted = await generationJobRepository.deleteJob(job.jobId).catch(() => null);
    await cleanupJobDirectory(job.jobId).catch(() => {});
    if (deleted) {
      cleanedJobs += 1;
    }
  }

  // 3. Delete expired/completed uploaded source files and MongoDB metadata
  const staleSources = await uploadedSourceRepository.findExpiredSources(safeNow);
  for (const source of staleSources) {
    if (source.status === 'processing' || protectedSourceIds.has(source.sourceId)) {
      continue;
    }
    if (source.storedPath) {
      await fs.rm(source.storedPath, { force: true }).catch(() => {});
    }
    await uploadedSourceRepository.deleteSource(source.sourceId).catch(() => null);
    cleanedSources += 1;
  }

  // 4. Clean up orphaned temp job directories older than retentionMs, excluding active jobs
  const removedTmpDirs = await cleanupExpiredJobs(
    retentionMs,
    protectedJobIds
  ).catch(() => 0);

  if (cleanedClips > 0 || cleanedJobs > 0 || cleanedSources > 0 || removedTmpDirs > 0) {
    logger.info('Temporary data retention cleanup finished', {
      cleanedClips,
      cleanedJobs,
      cleanedSources,
      removedTmpDirs,
    });
  }

  return {
    cleanedClips,
    cleanedJobs,
    cleanedSources,
    removedTmpDirs,
  };
}
