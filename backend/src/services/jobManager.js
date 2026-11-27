import {
  assertSafeId,
  cleanupJobDirectory,
  fileExists,
} from '../utils/fileUtils.js';
import { env } from '../config/env.js';
import { AppError } from '../middleware/notFound.js';
import { logger, runWithLogContext } from '../utils/logger.js';
import { generationJobRepository } from '../repositories/generationJobRepository.js';
import { clipRepository } from '../repositories/clipRepository.js';
import { uploadedSourceRepository } from '../repositories/uploadedSourceRepository.js';

export const JOB_STATUSES = {
  QUEUED: 'queued',
  PROCESSING: 'processing',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
};

export const JOB_STAGE_CONFIG = {
  queued: { progress: 0, message: 'Your video is queued...' },
  resolving_source: { progress: 5, message: 'Preparing your video...' },
  probing_video: { progress: 10, message: 'Inspecting video metadata...' },
  extracting_audio: { progress: 20, message: 'Extracting audio...' },
  detecting_speech: { progress: 28, message: 'Detecting speech across video timeline...' },
  transcribing: { progress: 40, message: 'Transcribing speech...' },
  selecting_highlight: { progress: 50, message: 'Finding the best moment...' },
  selecting_highlights: { progress: 45, message: 'Ranking top clip highlights...' },
  processing_clip_1: { progress: 50, message: 'Processing clip 1...' },
  processing_clip_2: { progress: 56, message: 'Processing clip 2...' },
  processing_clip_3: { progress: 62, message: 'Processing clip 3...' },
  processing_clip_4: { progress: 68, message: 'Processing clip 4...' },
  processing_clip_5: { progress: 74, message: 'Processing clip 5...' },
  processing_clip_6: { progress: 78, message: 'Processing clip 6...' },
  processing_clip_7: { progress: 82, message: 'Processing clip 7...' },
  processing_clip_8: { progress: 86, message: 'Processing clip 8...' },
  processing_clip_9: { progress: 89, message: 'Processing clip 9...' },
  processing_clip_10: { progress: 92, message: 'Processing clip 10...' },
  processing_clip_11: { progress: 92, message: 'Processing clip 11...' },
  processing_clip_12: { progress: 93, message: 'Processing clip 12...' },
  processing_clip_13: { progress: 93, message: 'Processing clip 13...' },
  processing_clip_14: { progress: 94, message: 'Processing clip 14...' },
  processing_clip_15: { progress: 94, message: 'Processing clip 15...' },
  extracting_clip: { progress: 65, message: 'Creating your short...' },
  generating_captions: { progress: 75, message: 'Generating captions...' },
  burning_captions: { progress: 90, message: 'Burning captions into the video...' },
  finalizing: { progress: 95, message: 'Finalizing your short...' },
  completed: { progress: 100, message: 'Your short is ready!' },
  failed: { progress: 100, message: 'Clip generation failed.' },
  cancelled: { progress: 100, message: 'Clip generation was cancelled.' },
};

export const VALID_JOB_STAGES = new Set(Object.keys(JOB_STAGE_CONFIG));

// Serializes async DB writes per jobId so rapid stage events persist chronologically
const jobWriteQueues = new Map();

// Tracks jobIds actively executing inside the current Node process to protect their temp files
const activeLocalJobIds = new Set();

// Tracks per-job AbortControllers for cooperative cancellation of FFmpeg/Whisper work
const activeJobControllers = new Map();

// Tracks active heartbeat interval handles for clean shutdown cleanup
const activeHeartbeatTimers = new Set();

let shuttingDown = false;

export function setJobSystemShuttingDown(value = true) {
  shuttingDown = Boolean(value);
}

export function isJobSystemShuttingDown() {
  return shuttingDown;
}

export function stopAllHeartbeats() {
  for (const timer of activeHeartbeatTimers) {
    clearInterval(timer);
  }
  activeHeartbeatTimers.clear();
}

export function getActiveHeartbeatCount() {
  return activeHeartbeatTimers.size;
}

function serializeJobWrite(jobId, taskFn) {
  const prev = jobWriteQueues.get(jobId) || Promise.resolve();
  const next = prev.then(taskFn, taskFn);
  jobWriteQueues.set(jobId, next);
  next.finally(() => {
    if (jobWriteQueues.get(jobId) === next) {
      jobWriteQueues.delete(jobId);
    }
  });
  return next;
}

function toIsoString(val) {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString();
  const parsed = new Date(val);
  return Number.isNaN(parsed.getTime()) ? String(val) : parsed.toISOString();
}

/**
 * Strips filesystem paths and stack traces from errors before persisting/exposing them.
 */
export function sanitizeJobError(err) {
  const raw =
    typeof err === 'string'
      ? err
      : typeof err?.message === 'string'
        ? err.message
        : 'Video processing failed.';

  const sanitized = raw
    .replace(/[a-zA-Z]:\\[^\s'"]+/g, '[server-path]')
    .replace(/\/(?:Users|home|var|tmp|app|srv|etc)\/[^\s'"]+/g, '[server-path]')
    .split(/\r?\n/)[0]
    .trim();

  return sanitized || 'Video processing failed.';
}

/**
 * Resolves a structured error code safely without exposing stack details.
 */
export function deriveJobErrorCode(err, fallback = 'PROCESSING_FAILED') {
  if (typeof err?.errorCode === 'string' && err.errorCode) {
    return err.errorCode;
  }
  if (err?.statusCode === 400) return 'VALIDATION_ERROR';
  if (err?.statusCode === 404) return 'SOURCE_NOT_FOUND';
  if (err?.statusCode === 501 || err?.statusCode === 502) return 'PROVIDER_ERROR';
  if (err?.statusCode === 503) return 'DEPENDENCY_UNAVAILABLE';
  return fallback;
}

export function getActiveLocalJobIds() {
  return new Set(activeLocalJobIds);
}

function sanitizeTimings(timings) {
  if (!timings || typeof timings !== 'object') return null;
  const clean = {};
  for (const [k, v] of Object.entries(timings)) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      clean[k] = Math.round(v);
    }
  }
  return Object.keys(clean).length > 0 ? clean : null;
}

function toPublicJob(job) {
  if (!job) return null;
  const clipIds = Array.isArray(job.clipIds)
    ? job.clipIds
    : job.clipId
      ? [job.clipId]
      : [];

  const safeErrorMsg = job.errorMessage || job.error || null;

  const base = {
    id: job.jobId,
    jobId: job.jobId,
    jobType: job.jobType || 'generate',
    requestId: job.requestId || null,
    status: job.status,
    progress: job.progress,
    stage: job.stage,
    message: job.message,
    attempt: job.attempt || 0,
    requestedClipCount: job.requestedClipCount || 1,
    completedClipCount: job.completedClipCount || 0,
    failedClipCount: job.failedClipCount || 0,
    clipIds,
    partialFailure: Boolean(job.partialFailure),
    startedAt: toIsoString(job.startedAt),
    lastHeartbeatAt: toIsoString(job.lastHeartbeatAt),
    completedAt: toIsoString(job.completedAt),
    failedAt: toIsoString(job.failedAt),
    cancelledAt: toIsoString(job.cancelledAt),
    expiresAt: toIsoString(job.expiresAt),
    errorCode: job.errorCode || null,
    errorMessage: job.status === JOB_STATUSES.FAILED ? safeErrorMsg : null,
    timings: sanitizeTimings(job.timings),
    createdAt: toIsoString(job.createdAt),
    updatedAt: toIsoString(job.updatedAt),
  };

  if (job.sourceType) {
    base.sourceType = job.sourceType;
  }
  if (job.sourceId) {
    base.sourceId = job.sourceId;
  }
  if (job.parentClipId) {
    base.parentClipId = job.parentClipId;
  }
  if (Array.isArray(job.selectedCandidates) && job.selectedCandidates.length > 0) {
    base.selectedCandidates = job.selectedCandidates;
  }
  if (Array.isArray(job.failedClips) && job.failedClips.length > 0) {
    base.failedClips = job.failedClips;
  }
  if (job.availabilityNote) {
    base.availabilityNote = job.availabilityNote;
  }
  if (job.status === JOB_STATUSES.COMPLETED && (job.clipId || clipIds[0])) {
    base.clipId = job.clipId || clipIds[0];
  }
  if (job.status === JOB_STATUSES.FAILED && safeErrorMsg) {
    base.error = safeErrorMsg;
  }

  return base;
}

/**
 * Creates a new queued generation job in MongoDB.
 */
export async function createJob({
  jobId,
  clipId = null,
  parentClipId = null,
  sourceId = null,
  sourceType = null,
  jobType = 'generate',
  requestId = null,
  requestPayload = null,
  requestedClipCount = 1,
  maxAttempts = 2,
}) {
  assertSafeId(jobId, 'jobId');
  const initial = JOB_STAGE_CONFIG.queued;

  const created = await generationJobRepository.createJob({
    jobId,
    clipId,
    parentClipId,
    sourceId,
    sourceType,
    jobType,
    requestId,
    requestPayload,
    attempt: 0,
    maxAttempts: Math.max(1, Number(maxAttempts) || 2),
    workerId: null,
    requestedClipCount: Number(requestedClipCount) || 1,
    completedClipCount: 0,
    failedClipCount: 0,
    clipIds: [],
    selectedCandidates: [],
    failedClips: [],
    partialFailure: false,
    availabilityNote: null,
    status: JOB_STATUSES.QUEUED,
    progress: initial.progress,
    stage: 'queued',
    message: initial.message,
    startedAt: null,
    lastHeartbeatAt: null,
    failedAt: null,
    errorCode: null,
    errorMessage: null,
    error: null,
    timings: null,
    completedAt: null,
  });

  logger.info('Generation job queued', {
    requestId,
    jobId,
    jobType,
    clipId,
    stage: 'queued',
    requestedClipCount: created.requestedClipCount,
  });

  return toPublicJob(created);
}

/**
 * Persists a valid stage/progress update to MongoDB in chronological order.
 * Enforces monotonic progress and refreshes lastHeartbeatAt.
 */
export function updateJobStage(jobId, stage, customMessageOrOptions = null) {
  const config = JOB_STAGE_CONFIG[stage];
  if (!config || stage === 'completed' || stage === 'failed') {
    throw new AppError(`Invalid processing job stage: ${stage}`, 400);
  }

  const opts =
    typeof customMessageOrOptions === 'string'
      ? { message: customMessageOrOptions }
      : customMessageOrOptions && typeof customMessageOrOptions === 'object'
        ? customMessageOrOptions
        : {};

  return serializeJobWrite(jobId, async () => {
    const existing = await generationJobRepository.getJobById(jobId);
    if (!existing) return null;
    if (
      existing.status === JOB_STATUSES.COMPLETED ||
      existing.status === JOB_STATUSES.FAILED ||
      existing.status === JOB_STATUSES.CANCELLED
    ) {
      return toPublicJob(existing);
    }

    const rawProgress =
      typeof opts.progress === 'number' ? opts.progress : config.progress;
    const monotonicProgress = Math.max(
      existing.progress || 0,
      Math.min(99, Math.round(rawProgress))
    );

    const now = new Date();
    const updates = {
      status: stage === 'queued' ? JOB_STATUSES.QUEUED : JOB_STATUSES.PROCESSING,
      stage,
      progress: monotonicProgress,
      message: opts.message || config.message,
      lastHeartbeatAt: now,
    };

    if (!existing.startedAt && stage !== 'queued') {
      updates.startedAt = now;
    }

    if (opts.completedClipCount !== undefined) {
      updates.completedClipCount = opts.completedClipCount;
    }
    if (opts.failedClipCount !== undefined) {
      updates.failedClipCount = opts.failedClipCount;
    }
    if (Array.isArray(opts.clipIds)) {
      updates.clipIds = opts.clipIds;
    }
    if (Array.isArray(opts.selectedCandidates)) {
      updates.selectedCandidates = opts.selectedCandidates;
    }
    if (Array.isArray(opts.failedClips)) {
      updates.failedClips = opts.failedClips;
    }
    if (opts.partialFailure !== undefined) {
      updates.partialFailure = Boolean(opts.partialFailure);
    }
    if (opts.availabilityNote !== undefined) {
      updates.availabilityNote = opts.availabilityNote;
    }

    const updated = await generationJobRepository.updateJob(jobId, updates);
    if (existing.stage !== stage) {
      logger.info(opts.message || config.message, {
        requestId: existing.requestId,
        jobId,
        jobType: existing.jobType,
        clipId: existing.clipId,
        stage,
        progress: monotonicProgress,
      });
    }
    return toPublicJob(updated);
  });
}

/**
 * Updates progress/batch metadata on an in-flight job atomically while refreshing heartbeat.
 */
export function updateJobMetadata(jobId, updates = {}) {
  return serializeJobWrite(jobId, async () => {
    const existing = await generationJobRepository.getJobById(jobId);
    if (!existing) return null;
    if (
      existing.status === JOB_STATUSES.COMPLETED ||
      existing.status === JOB_STATUSES.FAILED ||
      existing.status === JOB_STATUSES.CANCELLED
    ) {
      return toPublicJob(existing);
    }
    const nextUpdates = {
      ...updates,
      lastHeartbeatAt: new Date(),
    };
    if (typeof nextUpdates.progress === 'number') {
      nextUpdates.progress = Math.max(
        existing.progress || 0,
        Math.min(99, Math.round(nextUpdates.progress))
      );
    }
    const updated = await generationJobRepository.updateJob(jobId, nextUpdates);
    return toPublicJob(updated);
  });
}

/**
 * Marks a job completed in MongoDB with its persisted clipId, multi-clip summary, and timings.
 */
export function completeJob(jobId, completionData) {
  const payload =
    typeof completionData === 'string'
      ? { clipId: completionData, clipIds: completionData ? [completionData] : [] }
      : { ...(completionData || {}) };

  if (payload.timings) {
    payload.timings = sanitizeTimings(payload.timings);
  }

  return serializeJobWrite(jobId, async () => {
    const updated = await generationJobRepository.completeJob(jobId, payload);
    if (updated) {
      logger.info('Generation job completed', {
        requestId: updated.requestId,
        jobId,
        jobType: updated.jobType,
        clipId: updated.clipId,
        stage: 'completed',
        durationMs: updated.timings?.totalMs,
        stage2TotalMs: updated.timings?.stage2TotalMs,
        completedClipCount: updated.completedClipCount,
        failedClipCount: updated.failedClipCount,
      });
    }
    return toPublicJob(updated);
  });
}

/**
 * Marks a job failed in MongoDB with a sanitized human-readable error message, errorCode, and partial timings.
 */
export function failJob(jobId, err, extra = {}) {
  const safeError = sanitizeJobError(err);
  const errorCode = deriveJobErrorCode(err, extra.errorCode || 'PROCESSING_FAILED');
  const timings = sanitizeTimings(extra.timings || err?.timings);

  return serializeJobWrite(jobId, async () => {
    const updated = await generationJobRepository.failJob(jobId, safeError, {
      ...extra,
      errorCode,
      ...(timings ? { timings } : {}),
    });
    if (updated) {
      logger.error(safeError, {
        requestId: updated.requestId,
        jobId,
        jobType: updated.jobType,
        clipId: updated.clipId,
        stage: 'failed',
        errorCode,
        durationMs: updated.timings?.totalMs,
      });
    }
    return toPublicJob(updated);
  });
}

/**
 * Retrieves the AbortSignal for an active local job, if running in this process.
 */
export function getJobAbortSignal(jobId) {
  return activeJobControllers.get(jobId)?.signal || null;
}

/**
 * Checks whether a job has been cancelled in memory or in MongoDB.
 */
export function isJobAborted(jobId) {
  return Boolean(activeJobControllers.get(jobId)?.signal?.aborted);
}

/**
 * Cancels a queued or processing job,
 * aborts any active local worker / FFmpeg child process, cleans temp folders,
 * and marks MongoDB status as `cancelled`.
 */
export async function cancelJob(jobId, { reason = 'Cancelled by user.' } = {}) {
  assertSafeId(jobId, 'jobId');

  const existing = await generationJobRepository.getJobById(jobId);

  if (!existing) {
    throw new AppError(`Generation job not found: ${jobId}`, 404, 'JOB_NOT_FOUND');
  }

  if (existing.status === JOB_STATUSES.CANCELLED) {
    return toPublicJob(existing);
  }

  if (
    existing.status === JOB_STATUSES.COMPLETED ||
    existing.status === JOB_STATUSES.FAILED
  ) {
    throw new AppError(
      `Job ${jobId} has already ${existing.status} and cannot be cancelled.`,
      409,
      'JOB_ALREADY_FINISHED'
    );
  }

  // Trigger in-flight abort controller first so FFmpeg/Whisper terminate immediately
  const controller = activeJobControllers.get(jobId);
  if (controller && !controller.signal.aborted) {
    controller.abort(new AppError(reason, 499, 'JOB_CANCELLED'));
  }

  const cancelled = await serializeJobWrite(jobId, async () => {
    const latest = await generationJobRepository.getJobById(jobId);
    if (!latest) return null;
    if (latest.status === JOB_STATUSES.CANCELLED) return toPublicJob(latest);
    if (
      latest.status === JOB_STATUSES.COMPLETED ||
      latest.status === JOB_STATUSES.FAILED
    ) {
      throw new AppError(
        `Job ${jobId} has already ${latest.status} and cannot be cancelled.`,
        409,
        'JOB_ALREADY_FINISHED'
      );
    }

    const updated = await generationJobRepository.cancelJob(jobId, {
      message: 'Clip generation cancelled by user.',
      errorCode: 'JOB_CANCELLED',
    });

    if (updated) {
      logger.info('Generation job cancelled', {
        requestId: updated.requestId,
        jobId,
        jobType: updated.jobType,
        clipId: updated.clipId,
        stage: 'cancelled',
        errorCode: 'JOB_CANCELLED',
      });
    }
    return toPublicJob(updated);
  });

  // If queued and not actively running inside a worker, clean temp/upload state now
  if (!activeLocalJobIds.has(jobId)) {
    await cleanupJobDirectory(jobId).catch(() => {});
  }

  return cancelled;
}

/**
 * Retrieves current job metadata from MongoDB, or throws HTTP 404.
 */
export async function getJobStatus(jobId) {
  assertSafeId(jobId, 'jobId');
  const job = await generationJobRepository.getJobById(jobId);
  if (!job) {
    throw new AppError(`Generation job not found: ${jobId}`, 404, 'JOB_NOT_FOUND');
  }
  return toPublicJob(job);
}

/**
 * Atomically claims a queued job and runs `workerFn(onProgress, claimedJob)` with periodic heartbeats.
 * Returns `{ claimed: boolean, job }`. Guarantees only one worker ever executes a job.
 */
export async function tryClaimAndRunJob(
  jobId,
  workerFn,
  {
    workerId = `worker-${process.pid}-${Math.random().toString(36).slice(2, 6)}`,
    heartbeatIntervalMs = env.jobHeartbeatIntervalMs,
  } = {}
) {
  if (shuttingDown) {
    return { claimed: false, job: null };
  }

  const claimed = await generationJobRepository.claimQueuedJob(jobId, {
    workerId,
  });
  if (!claimed) {
    return { claimed: false, job: null };
  }

  const abortController = new AbortController();
  activeLocalJobIds.add(jobId);
  activeJobControllers.set(jobId, abortController);
  let heartbeatTimer = null;

  if (heartbeatIntervalMs > 0) {
    heartbeatTimer = setInterval(() => {
      if (shuttingDown || abortController.signal.aborted) return;
      generationJobRepository.touchHeartbeat(jobId, workerId).catch(() => {});
    }, heartbeatIntervalMs);
    heartbeatTimer.unref?.();
    activeHeartbeatTimers.add(heartbeatTimer);
  }

  return runWithLogContext(
    {
      requestId: claimed.requestId || undefined,
      jobId,
      jobType: claimed.jobType || 'generate',
      clipId: claimed.clipId || undefined,
    },
    async () => {
      logger.info('Worker claimed generation job', {
        attempt: claimed.attempt,
        stage: 'resolving_source',
      });

      try {
        await workerFn(
          (stage, customMessage) => updateJobStage(jobId, stage, customMessage),
          claimed,
          { signal: abortController.signal }
        );
        const finalDoc = await generationJobRepository.getJobById(jobId);
        return { claimed: true, job: toPublicJob(finalDoc) };
      } catch (err) {
        if (err?.errorCode === 'JOB_CANCELLED' || abortController.signal.aborted) {
          await cleanupJobDirectory(jobId).catch(() => {});
          await serializeJobWrite(jobId, async () => {
            const existing = await generationJobRepository.getJobById(jobId);
            if (
              existing &&
              (existing.status === JOB_STATUSES.QUEUED ||
                existing.status === JOB_STATUSES.PROCESSING)
            ) {
              await generationJobRepository.cancelJob(jobId, {
                timings: sanitizeTimings(err?.timings),
              });
            }
          }).catch(() => {});
          const cancelledDoc = await generationJobRepository.getJobById(jobId);
          return { claimed: true, job: toPublicJob(cancelledDoc) };
        }
        await failJob(jobId, err).catch(() => {});
        const failedDoc = await generationJobRepository.getJobById(jobId);
        return { claimed: true, job: toPublicJob(failedDoc) };
      } finally {
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          activeHeartbeatTimers.delete(heartbeatTimer);
        }
        activeJobControllers.delete(jobId);
        activeLocalJobIds.delete(jobId);
      }
    }
  );
}

/**
 * Schedules a job's background worker asynchronously so HTTP 202 returns immediately.
 */
export function enqueueJob(jobId, workerFn, options = {}) {
  if (shuttingDown) {
    return;
  }
  setImmediate(() => {
    if (shuttingDown) return;
    tryClaimAndRunJob(jobId, workerFn, options).catch(() => {});
  });
}

/**
 * Checks whether an interrupted or queued job's input source still exists for safe recovery.
 */
export async function isJobSourceRecoverable(job) {
  if (!job) return false;

  if (job.jobType === 'regenerate') {
    const parentId = job.parentClipId || job.requestPayload?.parentClipId;
    if (!parentId) return false;
    const parent = job.userId
      ? await clipRepository.getClipByIdForUser(job.userId, parentId)
      : await clipRepository.getClipById(parentId);
    return Boolean(
      parent &&
        (parent.videoStorageKey || parent.outputPath || parent.sourceUrl)
    );
  }

  const payload = job.requestPayload;
  if (!payload) return false;

  if (payload.youtubeUrl) {
    return true;
  }

  const uploadSourceId = payload.uploadSourceId || payload.sourceId || job.sourceId;
  if (uploadSourceId) {
    const rec = await uploadedSourceRepository.getSourceById(uploadSourceId);
    if (
      !rec ||
      rec.status === 'expired' ||
      rec.status === 'deleted' ||
      rec.status === 'completed'
    ) {
      return false;
    }
    if (rec.expiresAt && new Date(rec.expiresAt).getTime() <= Date.now()) {
      return false;
    }
    return fileExists(rec.storedPath);
  }

  return false;
}

/**
 * Recovers interrupted active or stale jobs and resumes safely queued jobs.
 * Completed jobs are never reprocessed, active in-process temp dirs are never deleted,
 * and unrecoverable interrupted jobs are marked failed with orphan temp cleanup.
 */
export async function recoverInterruptedJobs({
  mode = 'startup',
  staleTimeoutMs = env.jobStaleTimeoutMs,
  resumeExecutor = null,
  cleanupTmp = cleanupJobDirectory,
} = {}) {
  const candidates =
    mode === 'stale'
      ? await generationJobRepository.findStaleProcessingJobs(
          new Date(Date.now() - Math.max(1000, staleTimeoutMs))
        )
      : await generationJobRepository.findProcessingJobs();

  const summary = {
    mode,
    requeued: [],
    failed: [],
    resumedQueued: [],
  };

  for (const job of candidates) {
    if (activeLocalJobIds.has(job.jobId)) {
      continue;
    }

    if (
      job.status === JOB_STATUSES.COMPLETED ||
      job.status === JOB_STATUSES.FAILED ||
      job.status === JOB_STATUSES.CANCELLED
    ) {
      continue;
    }

    await cleanupTmp(job.jobId).catch(() => {});

    const hasPartialClips =
      (job.completedClipCount || 0) > 0 || (job.clipIds?.length || 0) > 0;
    const canRetry =
      !hasPartialClips &&
      (job.attempt || 1) < (job.maxAttempts || 2) &&
      (await isJobSourceRecoverable(job));

    if (canRetry && resumeExecutor) {
      const requeued = await generationJobRepository.requeueJob(
        job.jobId,
        'Requeued automatically after interruption...'
      );
      if (requeued) {
        summary.requeued.push(job.jobId);
        logger.warn('Interrupted job requeued for automatic recovery', {
          requestId: job.requestId,
          jobId: job.jobId,
          jobType: job.jobType,
          stage: 'queued',
        });
        enqueueJob(job.jobId, (onProgress, claimed, workerCtx) =>
          resumeExecutor(claimed, onProgress, {}, workerCtx)
        );
        continue;
      }
    }

    const errorCode =
      mode === 'stale' ? 'STALE_JOB_TIMEOUT' : 'JOB_INTERRUPTED';
    const errorMessage = hasPartialClips
      ? `Job interrupted after completing ${
          job.completedClipCount || job.clipIds?.length || 0
        } clip(s). Partial clips were preserved.`
      : mode === 'stale'
        ? 'Job processing stalled and timed out before completion.'
        : 'Job processing was interrupted by a server restart before completion.';

    const marked = await generationJobRepository.markInterruptedJobFailed(
      job.jobId,
      {
        expectedStatus: 'processing',
        errorCode,
        errorMessage,
        preservePartialProgress: hasPartialClips,
      }
    );
    if (marked) {
      await generationJobRepository
        .updateJob(job.jobId, { partialFailure: hasPartialClips })
        .catch(() => {});
      summary.failed.push(job.jobId);
      logger.error(errorMessage, {
        requestId: job.requestId,
        jobId: job.jobId,
        jobType: job.jobType,
        stage: 'failed',
        errorCode,
      });
    }
  }

  if (mode === 'startup' && resumeExecutor) {
    const queuedJobs = await generationJobRepository.findQueuedJobs();
    for (const qJob of queuedJobs) {
      if (activeLocalJobIds.has(qJob.jobId)) continue;

      const recoverable = await isJobSourceRecoverable(qJob);
      if (!recoverable) {
        await cleanupTmp(qJob.jobId).catch(() => {});
        await generationJobRepository.markInterruptedJobFailed(qJob.jobId, {
          expectedStatus: 'queued',
          errorCode: 'SOURCE_UNAVAILABLE',
          errorMessage:
            'Source media for queued job is no longer available after restart.',
        });
        summary.failed.push(qJob.jobId);
        logger.warn('Queued job source unavailable after restart', {
          requestId: qJob.requestId,
          jobId: qJob.jobId,
          jobType: qJob.jobType,
          stage: 'failed',
          errorCode: 'SOURCE_UNAVAILABLE',
        });
        continue;
      }

      summary.resumedQueued.push(qJob.jobId);
      logger.info('Resuming queued job after startup', {
        requestId: qJob.requestId,
        jobId: qJob.jobId,
        jobType: qJob.jobType,
        stage: 'queued',
      });
      enqueueJob(qJob.jobId, (onProgress, claimed, workerCtx) =>
        resumeExecutor(claimed, onProgress, {}, workerCtx)
      );
    }
  }

  return summary;
}
