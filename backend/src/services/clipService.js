import fsSync from 'fs';
import fs from 'fs/promises';
import { AppError } from '../middleware/notFound.js';
import { assertSafeId, cleanupJobDirectory, fileExists } from '../utils/fileUtils.js';
import { assertValidYouTubeUrl } from '../utils/sourceUrlUtils.js';
import {
  processClipJob,
  processMultiClipJob,
  processRegenerateClipJob,
} from './videoService.js';
import {
  ALLOWED_CAPTION_LANGUAGES,
  normalizeCaptionLanguage,
} from './transcriptionService.js';
import { registerUploadedVideo } from './providers/uploadFileProvider.js';
import { clipRepository } from '../repositories/clipRepository.js';
import { generationJobRepository } from '../repositories/generationJobRepository.js';
import { uploadedSourceRepository } from '../repositories/uploadedSourceRepository.js';
import {
  buildClipStorageKey,
  storageService,
} from './storage/storageService.js';
import { env } from '../config/env.js';
import { getLogContext, logger } from '../utils/logger.js';
import { cleanupClipAndAssociatedData } from './tempCleanupService.js';
import {
  createJob,
  completeJob,
  failJob,
  cancelJob,
  getJobStatus,
  enqueueJob,
  sanitizeJobError,
  updateJobMetadata,
} from './jobManager.js';

let jobSlotQueue = Promise.resolve();

async function withJobSlotLock(taskFn) {
  const run = jobSlotQueue.then(taskFn, taskFn);
  jobSlotQueue = run.catch(() => {});
  return run;
}

async function assertWithinJobLimits({ requestId = null, action = 'generate' } = {}) {
  const maxActive = Math.max(1, Number(env.resourceLimits.maxConcurrentJobs) || 3);
  const maxInFlight = Math.max(maxActive, Number(env.resourceLimits.maxQueuedJobs) || 5);

  const [activeCount, inFlightCount] = await Promise.all([
    generationJobRepository.countJobsByStatus(['processing']),
    generationJobRepository.countJobsByStatus(['queued', 'processing']),
  ]);

  if (activeCount >= maxActive) {
    logger.warn('Concurrent active job limit exceeded', {
      requestId,
      endpoint: action,
      limitType: 'concurrent_active_jobs',
      currentUsage: activeCount,
      configuredLimit: maxActive,
      errorCode: 'JOB_LIMIT_EXCEEDED',
    });
    throw new AppError(
      `Concurrent processing limit reached (${maxActive} active jobs). Please wait for a job to finish.`,
      429,
      'JOB_LIMIT_EXCEEDED'
    );
  }

  if (inFlightCount >= maxInFlight) {
    logger.warn('Total queued/active job limit exceeded', {
      requestId,
      endpoint: action,
      limitType: 'queued_in_flight_jobs',
      currentUsage: inFlightCount,
      configuredLimit: maxInFlight,
      errorCode: 'JOB_LIMIT_EXCEEDED',
    });
    throw new AppError(
      `Maximum pending job limit reached (${maxInFlight} jobs). Please wait for existing jobs to complete.`,
      429,
      'JOB_LIMIT_EXCEEDED'
    );
  }
}

const ALLOWED_DURATIONS = new Set([30, 45, 60]);
const ALLOWED_CLIP_COUNTS = new Set([1, 2, 3, 5, 10, 12, 15]);
const ALLOWED_RATIOS = new Set(['9:16', '16:9', '1:1']);
const ALLOWED_CAPTION_LANG_SET = new Set(ALLOWED_CAPTION_LANGUAGES);

const DEMO_GRADIENTS = [
  'linear-gradient(155deg, #2d1462 0%, #141736 55%, #0c2b44 100%)',
  'linear-gradient(155deg, #0d324d 0%, #141834 55%, #371449 100%)',
  'linear-gradient(155deg, #123e33 0%, #131b2f 55%, #2a143e 100%)',
];
const DEMO_ACCENTS = ['#8f73ff', '#00d4ff', '#22c55e'];

function toPublicClip(doc) {
  if (!doc) return null;
  const {
    _id: _mongoId,
    __v: _version,
    outputPath: _internalPath,
    outputFilename: _internalFilename,
    videoStorageKey: _internalStorageKey,
    ...publicFields
  } = doc;

  return {
    ...publicFields,
    id: publicFields.clipId || publicFields.id,
    clipId: publicFields.clipId || publicFields.id,
  };
}

function formatRangeTimestamp(startSec, durationSec) {
  const fmt = (sec) => {
    const whole = Math.max(0, Math.floor(sec));
    const m = Math.floor(whole / 60);
    const s = whole % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };
  return `${fmt(startSec)} – ${fmt(startSec + durationSec)}`;
}

/**
 * Validates and normalizes clip generation parameters before creating a job.
 */
export function validateClipGenerationPayload(payload = {}) {
  if (
    payload.sourcePath !== undefined ||
    payload.localPath !== undefined ||
    payload.filePath !== undefined
  ) {
    throw new AppError(
      'Custom local filesystem paths are not accepted by the public API.',
      400
    );
  }

  const {
    youtubeUrl,
    sourceId,
    uploadId,
    clipCount,
    duration = 30,
    aspectRatio = '9:16',
    autoCaptions = true,
    captionLanguage,
    aiSelectBestMoments = true,
    selectionMode,
    startTime = 10,
  } = payload;

  let resolvedClipCount = 1;
  if (clipCount !== undefined && clipCount !== null) {
    if (typeof clipCount !== 'number' || !Number.isInteger(clipCount)) {
      throw new AppError(
        'clipCount must be one of the allowed integers: 1, 2, 3, 5, 10, 12, or 15.',
        400
      );
    }
    if (clipCount > env.resourceLimits.maxMultiClipCount) {
      throw new AppError(
        `clipCount cannot exceed the configured maximum of ${env.resourceLimits.maxMultiClipCount}.`,
        400,
        'JOB_LIMIT_EXCEEDED'
      );
    }
    if (!ALLOWED_CLIP_COUNTS.has(clipCount)) {
      throw new AppError(
        'clipCount must be one of the allowed integers: 1, 2, 3, 5, 10, 12, or 15.',
        400
      );
    }
    resolvedClipCount = clipCount;
  }

  const uploadSourceId = sourceId || uploadId || null;
  let parsedUrl = null;

  if (uploadSourceId) {
    assertSafeId(uploadSourceId, 'sourceId');
  } else {
    parsedUrl = assertValidYouTubeUrl(youtubeUrl);
  }

  const parsedDuration = Number(duration);
  if (!ALLOWED_DURATIONS.has(parsedDuration)) {
    throw new AppError('duration must be 30, 45, or 60 seconds.', 400);
  }

  if (!ALLOWED_RATIOS.has(aspectRatio)) {
    throw new AppError('aspectRatio must be one of 9:16, 16:9, or 1:1.', 400);
  }

  const captionsEnabled = Boolean(autoCaptions);
  let resolvedCaptionLanguage = null;

  if (captionsEnabled) {
    if (
      captionLanguage === undefined ||
      captionLanguage === null ||
      captionLanguage === ''
    ) {
      resolvedCaptionLanguage = 'en';
    } else {
      const normalizedLang = normalizeCaptionLanguage(captionLanguage);
      if (!normalizedLang || !ALLOWED_CAPTION_LANG_SET.has(normalizedLang)) {
        throw new AppError(
          `Unsupported captionLanguage "${captionLanguage}". Supported languages are: en, hi.`,
          400
        );
      }
      resolvedCaptionLanguage = normalizedLang;
    }
  }

  const parsedStartTime = Number(startTime);
  if (!Number.isFinite(parsedStartTime) || parsedStartTime < 0) {
    throw new AppError('startTime must be a non-negative number.', 400);
  }

  let resolvedAiBestMoments = Boolean(aiSelectBestMoments);
  if (selectionMode !== undefined) {
    if (selectionMode !== 'ai' && selectionMode !== 'manual') {
      throw new AppError('selectionMode must be "ai" or "manual".', 400);
    }
    resolvedAiBestMoments = selectionMode === 'ai';
  }

  return {
    uploadSourceId,
    parsedUrl,
    clipCount: resolvedClipCount,
    duration: parsedDuration,
    aspectRatio,
    autoCaptions: captionsEnabled,
    captionLanguage: resolvedCaptionLanguage,
    aiSelectBestMoments: resolvedAiBestMoments,
    startTime: parsedStartTime,
  };
}

function buildClipDocumentPayload({
  clipId,
  jobId,
  validated,
  processed,
  savedMedia,
  colorIndex = 0,
}) {
  const idx = colorIndex % DEMO_GRADIENTS.length;
  const isBatchClip = (processed.totalClipsInBatch || 1) > 1;
  const clipPrefix = processed.parentClipId
    ? 'Regenerated • '
    : isBatchClip && processed.clipIndex
      ? `#${processed.clipIndex} • `
      : '';

  return {
    clipId,
    jobId,
    generationJobId: jobId,
    expiresAt: new Date(Date.now() + env.tempDataRetentionMs),
    clipIndex: processed.clipIndex || 1,
    totalClipsInBatch: processed.totalClipsInBatch || 1,
    parentClipId: processed.parentClipId || null,
    regenerationCount: 0,
    title: validated.aiSelectBestMoments
      ? `${clipPrefix}Processed ${validated.aspectRatio} Highlight (${Math.round(processed.duration)}s)`
      : `${clipPrefix}Processed Segment (${Math.round(processed.duration)}s)`,
    sourceTitle: processed.sourceLabel,
    sourceUrl: validated.parsedUrl?.normalizedUrl || processed.sourceUrl || null,
    sourceType: processed.sourceType,
    sourceVideoId:
      processed.sourceVideoId ?? validated.parsedUrl?.sourceVideoId ?? null,
    sourceId: validated.uploadSourceId || processed.sourceId || null,
    sourceDuration: processed.sourceDuration,
    sourceWidth: processed.sourceWidth,
    sourceHeight: processed.sourceHeight,
    duration: Math.round(processed.duration),
    aspectRatio: validated.aspectRatio,
    format: processed.format,
    width: processed.width,
    height: processed.height,
    fps: processed.fps,
    hasAudio: processed.hasAudio,
    videoUrl: `/api/clips/${clipId}/video`,
    videoStorageProvider: savedMedia.storageProvider,
    videoStorageKey: savedMedia.storageKey,
    videoMimeType: savedMedia.contentType || 'video/mp4',
    videoSizeBytes: savedMedia.sizeBytes,
    captionsEnabled: processed.captions,
    captions: processed.captions,
    autoCaptions: processed.captions,
    captionLanguage: processed.captionLanguage,
    captionCount: processed.captionCount || 0,
    captionSegments: processed.captionSegments || [],
    captionStyle: processed.captionStyle || null,
    captionRendered: Boolean(processed.captionRendered),
    transcript: processed.transcript
      ? {
          language: processed.transcript.language,
          duration: processed.transcript.duration,
          text: processed.transcript.text,
          segments: processed.transcript.segments,
        }
      : null,
    transcriptSegments: processed.transcript?.segments || [],
    aiBestMoments: validated.aiSelectBestMoments,
    selectionMode: processed.selectionMode,
    highlightStart: processed.highlightStart,
    highlightEnd: processed.highlightEnd,
    highlightScore: processed.highlightScore,
    highlightConfidence: processed.highlightConfidence,
    highlightConfidenceLabel: processed.highlightConfidenceLabel || null,
    highlightReason: processed.highlightReason,
    highlightFeatures: processed.highlightFeatures || null,
    candidateCount: processed.candidateCount ?? 0,
    rankedCandidates: processed.rankedCandidates || [],
    selectedCandidateIndex:
      processed.selectedCandidateIndex !== undefined
        ? processed.selectedCandidateIndex
        : null,
    status: 'Ready',
    viralityScore:
      typeof processed.highlightScore === 'number'
        ? Math.round(50 + processed.highlightScore * 49)
        : 84,
    timestampRange: formatRangeTimestamp(processed.startTime, processed.duration),
    themeGradient: DEMO_GRADIENTS[idx],
    accentColor: DEMO_ACCENTS[idx],
    sampleCaptions: processed.captions
      ? processed.captionSegments?.length > 0
        ? processed.captionSegments
        : processed.transcript?.segments?.length > 0
          ? processed.transcript.segments
          : [
              {
                start: 0,
                end: Math.round(processed.duration),
                text: `Transcribed (${processed.captionLanguage}) • No spoken dialogue detected in sample audio`,
              },
            ]
      : [],
    outputFilename: null,
    outputPath: null,
  };
}

/**
 * Moves rendered clip MP4 from temp processing output into persistent media storage,
 * persists Clip metadata with the normalized storage key, and cleans up temp job files.
 */
async function persistGeneratedClip({
  clipId,
  jobId,
  validated,
  processed,
  colorIndex,
  cleanupJobDir = true,
  onStorageTimed = null,
}) {
  const storageKey = buildClipStorageKey(clipId, 'video.mp4');
  let savedMedia = null;

  try {
    const storageStartedAt = Date.now();
    savedMedia = await storageService.saveFile({
      sourcePath: processed.outputPath,
      storageKey,
      contentType: 'video/mp4',
    });
    const storageMs = Math.max(0, Date.now() - storageStartedAt);
    if (onStorageTimed) {
      onStorageTimed(storageMs);
    }

    const docPayload = buildClipDocumentPayload({
      clipId,
      jobId,
      validated,
      processed,
      savedMedia,
      colorIndex,
    });

    return await clipRepository.createClip(docPayload);
  } catch (err) {
    if (savedMedia?.storageKey) {
      await storageService
        .cleanupFile(savedMedia.storageKey, {
          providerName: savedMedia.storageProvider,
        })
        .catch(() => {});
    }
    throw err;
  } finally {
    if (cleanupJobDir) {
      await cleanupJobDirectory(jobId).catch(() => {});
    }
  }
}

/**
 * Registers and validates a multipart uploaded video file via FFprobe and MongoDB.
 */
export async function registerUploadedSource(file) {
  if (!file || !file.path) {
    throw new AppError(
      'No video file uploaded. Attach a .mp4, .mov, or .webm file.',
      400
    );
  }

  return registerUploadedVideo({
    filePath: file.path,
    originalFilename: file.originalname,
    sizeBytes: file.size,
  });
}

function buildPersistedJobTimings({
  claimedJob = null,
  workerStartedAt = Date.now(),
  pipelineTimings = null,
  storageMs = 0,
}) {
  const now = Date.now();
  const startedMs = claimedJob?.startedAt
    ? new Date(claimedJob.startedAt).getTime()
    : workerStartedAt;
  const createdMs = claimedJob?.createdAt
    ? new Date(claimedJob.createdAt).getTime()
    : startedMs;

  return {
    ...(pipelineTimings || {}),
    queueWaitMs: Math.max(0, Math.round(startedMs - createdMs)),
    storageMs: Math.max(0, Math.round(storageMs)),
    totalMs: Math.max(0, Math.round(now - startedMs)),
  };
}

async function runGenerationWorker({
  jobId,
  baseClipId,
  validated,
  isMultiClip,
  colorIndex,
  onProgress,
  claimedJob = null,
  pipelineDeps = {},
  signal = null,
}) {
  const workerStartedAt = Date.now();
  let storageMsTotal = 0;

  try {
    if (signal?.aborted) {
      throw new AppError('Clip generation was cancelled.', 499, 'JOB_CANCELLED');
    }

    if (!isMultiClip) {
      const processed = await processClipJob(
        {
          jobId,
          clipId: baseClipId,
          youtubeUrl: validated.parsedUrl?.normalizedUrl || null,
          sourceId: validated.uploadSourceId,
          startTime: validated.startTime,
          duration: validated.duration,
          aspectRatio: validated.aspectRatio,
          autoCaptions: validated.autoCaptions,
          captionLanguage: validated.captionLanguage,
          aiSelectBestMoments: validated.aiSelectBestMoments,
        },
        {
          ...pipelineDeps,
          onProgress,
          signal,
        }
      );

      if (signal?.aborted) {
        throw new AppError('Clip generation was cancelled.', 499, 'JOB_CANCELLED');
      }

      await persistGeneratedClip({
        clipId: baseClipId,
        jobId,
        validated,
        processed,
        colorIndex,
        onStorageTimed: (ms) => {
          storageMsTotal += ms;
        },
      });

      const timings = buildPersistedJobTimings({
        claimedJob,
        workerStartedAt,
        pipelineTimings: processed.timings,
        storageMs: storageMsTotal,
      });

      await completeJob(jobId, {
        clipId: baseClipId,
        clipIds: [baseClipId],
        completedClipCount: 1,
        timings,
      });
      return;
    }

    const persistedClipIds = [];
    const sanitizedFailedClips = [];

    const batchResult = await processMultiClipJob(
      {
        jobId,
        baseClipId,
        clipCount: validated.clipCount,
        youtubeUrl: validated.parsedUrl?.normalizedUrl || null,
        sourceId: validated.uploadSourceId,
        startTime: validated.startTime,
        duration: validated.duration,
        aspectRatio: validated.aspectRatio,
        autoCaptions: validated.autoCaptions,
        captionLanguage: validated.captionLanguage,
        aiSelectBestMoments: validated.aiSelectBestMoments,
      },
      {
        ...pipelineDeps,
        onProgress,
        signal,
        onCandidatesSelected: async ({
          availabilityNote,
          selectedCandidates,
        }) => {
          if (signal?.aborted) return;
          await updateJobMetadata(jobId, {
            availabilityNote,
            selectedCandidates,
          });
        },
        onClipProcessed: async (processedClip, idx) => {
          const savedDoc = await persistGeneratedClip({
            clipId: processedClip.clipId,
            jobId,
            validated,
            processed: processedClip,
            colorIndex: colorIndex + idx,
            cleanupJobDir: false,
            onStorageTimed: (ms) => {
              storageMsTotal += ms;
            },
          });
          persistedClipIds.push(savedDoc.clipId);
          await updateJobMetadata(jobId, {
            clipIds: [...persistedClipIds],
            clipId: persistedClipIds[0],
            completedClipCount: persistedClipIds.length,
          });
          return savedDoc;
        },
        onClipFailed: async (failureInfo) => {
          const safeFail = {
            index: failureInfo.index,
            clipId: failureInfo.clipId,
            start: failureInfo.start,
            end: failureInfo.end,
            error: sanitizeJobError(failureInfo.error),
          };
          sanitizedFailedClips.push(safeFail);
          await updateJobMetadata(jobId, {
            failedClipCount: sanitizedFailedClips.length,
            failedClips: [...sanitizedFailedClips],
            partialFailure: persistedClipIds.length > 0,
          });
        },
      }
    );

    if (signal?.aborted) {
      throw new AppError('Clip generation was cancelled.', 499, 'JOB_CANCELLED');
    }

    const timings = buildPersistedJobTimings({
      claimedJob,
      workerStartedAt,
      pipelineTimings: batchResult.timings,
      storageMs: storageMsTotal,
    });

    if (persistedClipIds.length === 0) {
      const firstErr =
        sanitizedFailedClips[0]?.error || 'No valid highlight clips could be generated.';
      await failJob(jobId, firstErr, {
        failedClipCount: sanitizedFailedClips.length,
        failedClips: sanitizedFailedClips,
        timings,
      });
      return;
    }

    const hasPartialFailure = sanitizedFailedClips.length > 0;
    const doneMessage = hasPartialFailure
      ? `Generated ${persistedClipIds.length} of ${batchResult.targetClipCount} clips (${sanitizedFailedClips.length} failed).`
      : batchResult.availabilityNote
        ? `Generated ${persistedClipIds.length} clips (${batchResult.availabilityNote})`
        : persistedClipIds.length === 1
          ? 'Your short is ready!'
          : `Generated ${persistedClipIds.length} shorts!`;

    await completeJob(jobId, {
      clipId: persistedClipIds[0],
      clipIds: persistedClipIds,
      completedClipCount: persistedClipIds.length,
      failedClipCount: sanitizedFailedClips.length,
      failedClips: sanitizedFailedClips,
      partialFailure: hasPartialFailure,
      availabilityNote: batchResult.availabilityNote,
      message: doneMessage,
      timings,
    });
  } catch (err) {
    const timings = buildPersistedJobTimings({
      claimedJob,
      workerStartedAt,
      pipelineTimings: err?.timings || null,
      storageMs: storageMsTotal,
    });
    if (err?.errorCode === 'JOB_CANCELLED' || signal?.aborted) {
      if (err && typeof err === 'object') {
        err.timings = timings;
      }
      throw err;
    }
    await failJob(jobId, err, { timings });
  } finally {
    await cleanupJobDirectory(jobId).catch(() => {});
  }
}

/**
 * Asynchronous job-based generation backed by MongoDB persistence.
 */
export async function startClipGenerationJob(
  payload = {},
  pipelineDeps = {},
  { requestId = null } = {}
) {
  const validated = validateClipGenerationPayload(payload);
  const resolvedRequestId = requestId || getLogContext().requestId || null;

  if (validated.uploadSourceId) {
    const ownedSource = await uploadedSourceRepository.getSourceById(
      validated.uploadSourceId
    );
    if (!ownedSource) {
      throw new AppError(
        `Uploaded video source not found: ${validated.uploadSourceId}`,
        404,
        'SOURCE_NOT_FOUND'
      );
    }
  }

  const now = Date.now();
  const suffix = Math.random().toString(36).slice(2, 7);
  const jobId = `job-${now}-${suffix}`;
  const baseClipId = `clip-${now}-${suffix}`;
  const isMultiClip =
    validated.clipCount > 1 ||
    Boolean(pipelineDeps.useMultiPipeline) ||
    Boolean(pipelineDeps.convertClipFn);

  const initialJob = await withJobSlotLock(async () => {
    await assertWithinJobLimits({
      requestId: resolvedRequestId,
      action: 'POST /api/clips/generate',
    });

    return createJob({
      jobId,
      clipId: isMultiClip ? null : baseClipId,
      sourceId: validated.uploadSourceId,
      sourceType: validated.uploadSourceId ? 'upload' : env.videoSourceProvider,
      jobType: 'generate',
      requestId: resolvedRequestId,
      requestPayload: {
        youtubeUrl: validated.parsedUrl?.normalizedUrl || null,
        uploadSourceId: validated.uploadSourceId || null,
        clipCount: validated.clipCount,
        duration: validated.duration,
        aspectRatio: validated.aspectRatio,
        autoCaptions: validated.autoCaptions,
        captionLanguage: validated.captionLanguage,
        aiSelectBestMoments: validated.aiSelectBestMoments,
        startTime: validated.startTime,
      },
      requestedClipCount: validated.clipCount,
    });
  });

  enqueueJob(jobId, (onProgress, claimedJob, workerCtx) =>
    runGenerationWorker({
      jobId,
      baseClipId,
      validated,
      isMultiClip,
      colorIndex: now,
      onProgress,
      claimedJob,
      pipelineDeps,
      signal: workerCtx?.signal || null,
    })
  );

  return {
    job: initialJob,
  };
}

/**
 * Validates and normalizes regeneration options against a parent clip.
 */
export function validateClipRegenerationPayload(payload = {}, parentClip = null) {
  if (
    payload.sourcePath !== undefined ||
    payload.localPath !== undefined ||
    payload.filePath !== undefined
  ) {
    throw new AppError(
      'Custom local filesystem paths are not accepted by the public API.',
      400
    );
  }

  const rawDuration =
    payload.duration !== undefined ? payload.duration : parentClip?.duration ?? 30;
  const parsedDuration = Number(rawDuration);
  if (!ALLOWED_DURATIONS.has(parsedDuration)) {
    throw new AppError('duration must be 30, 45, or 60 seconds.', 400);
  }

  const rawAutoCaptions =
    payload.autoCaptions !== undefined
      ? payload.autoCaptions
      : parentClip
        ? parentClip.captions ?? parentClip.autoCaptions ?? true
        : true;
  const captionsEnabled = Boolean(rawAutoCaptions);

  let resolvedCaptionLanguage = null;
  if (captionsEnabled) {
    const rawLang =
      payload.captionLanguage !== undefined
        ? payload.captionLanguage
        : parentClip?.captionLanguage || 'en';
    if (rawLang === undefined || rawLang === null || rawLang === '') {
      resolvedCaptionLanguage = 'en';
    } else {
      const normalizedLang = normalizeCaptionLanguage(rawLang);
      if (!normalizedLang || !ALLOWED_CAPTION_LANG_SET.has(normalizedLang)) {
        throw new AppError(
          `Unsupported captionLanguage "${rawLang}". Supported languages are: en, hi.`,
          400
        );
      }
      resolvedCaptionLanguage = normalizedLang;
    }
  }

  return {
    duration: parsedDuration,
    aspectRatio: parentClip?.aspectRatio || '9:16',
    autoCaptions: captionsEnabled,
    captionLanguage: resolvedCaptionLanguage,
    aiSelectBestMoments: parentClip ? parentClip.selectionMode !== 'manual' : true,
    parsedUrl: parentClip?.sourceUrl ? { normalizedUrl: parentClip.sourceUrl } : null,
    uploadSourceId: parentClip?.sourceId || null,
  };
}

async function runRegenerationWorker({
  parentClip,
  jobId,
  clipId,
  validated,
  colorIndex,
  onProgress,
  claimedJob = null,
  pipelineDeps = {},
  signal = null,
}) {
  const workerStartedAt = Date.now();
  let storageMs = 0;

  try {
    if (signal?.aborted) {
      throw new AppError('Clip generation was cancelled.', 499, 'JOB_CANCELLED');
    }

    const processed = await processRegenerateClipJob(
      {
        parentClip,
        jobId,
        clipId,
        duration: validated.duration,
        aspectRatio: validated.aspectRatio,
        autoCaptions: validated.autoCaptions,
        captionLanguage: validated.captionLanguage,
      },
      {
        ...pipelineDeps,
        onProgress,
        signal,
      }
    );

    if (signal?.aborted) {
      throw new AppError('Clip generation was cancelled.', 499, 'JOB_CANCELLED');
    }

    await persistGeneratedClip({
      clipId,
      jobId,
      validated,
      processed,
      colorIndex,
      onStorageTimed: (ms) => {
        storageMs += ms;
      },
    });

    await clipRepository.incrementRegenerationCount(parentClip.clipId).catch(() => {});

    const timings = buildPersistedJobTimings({
      claimedJob,
      workerStartedAt,
      pipelineTimings: processed.timings,
      storageMs,
    });

    await completeJob(jobId, {
      clipId,
      clipIds: [clipId],
      completedClipCount: 1,
      failedClipCount: 0,
      partialFailure: false,
      message: 'Clip regenerated successfully!',
      timings,
    });
  } catch (err) {
    const timings = buildPersistedJobTimings({
      claimedJob,
      workerStartedAt,
      pipelineTimings: err?.timings || null,
      storageMs,
    });
    if (err?.errorCode === 'JOB_CANCELLED' || signal?.aborted) {
      if (err && typeof err === 'object') {
        err.timings = timings;
      }
      throw err;
    }
    await failJob(jobId, err, { timings });
  } finally {
    await cleanupJobDirectory(jobId).catch(() => {});
  }
}

/**
 * Starts an asynchronous clip regeneration job, producing a new temporary child Clip.
 */
export async function startClipRegenerationJob(
  parentClipId,
  payload = {},
  pipelineDeps = {},
  { requestId = null } = {}
) {
  assertSafeId(parentClipId, 'clipId');
  const resolvedRequestId = requestId || getLogContext().requestId || null;

  const parentClip = await clipRepository.getClipById(parentClipId);
  if (!parentClip) {
    throw new AppError(`Clip not found with id: ${parentClipId}`, 404, 'CLIP_NOT_FOUND');
  }

  const validated = validateClipRegenerationPayload(payload, parentClip);

  const now = Date.now();
  const suffix = Math.random().toString(36).slice(2, 7);
  const jobId = `job-${now}-${suffix}`;
  const newClipId = `clip-${now}-${suffix}`;

  const initialJob = await withJobSlotLock(async () => {
    await assertWithinJobLimits({
      requestId: resolvedRequestId,
      action: 'POST /api/clips/:id/regenerate',
    });

    return createJob({
      jobId,
      clipId: newClipId,
      parentClipId: parentClip.clipId,
      sourceId: parentClip.sourceId || null,
      sourceType: parentClip.sourceType || env.videoSourceProvider,
      jobType: 'regenerate',
      requestId: resolvedRequestId,
      requestPayload: {
        parentClipId: parentClip.clipId,
        duration: validated.duration,
        aspectRatio: validated.aspectRatio,
        autoCaptions: validated.autoCaptions,
        captionLanguage: validated.captionLanguage,
      },
      requestedClipCount: 1,
    });
  });

  enqueueJob(jobId, (onProgress, claimedJob, workerCtx) =>
    runRegenerationWorker({
      parentClip,
      jobId,
      clipId: newClipId,
      validated,
      colorIndex: now,
      onProgress,
      claimedJob,
      pipelineDeps,
      signal: workerCtx?.signal || null,
    })
  );

  return {
    job: initialJob,
  };
}

/**
 * Resumes/executes a persisted MongoDB GenerationJob cleanly for startup recovery.
 */
export async function executeStoredJob(
  job,
  onProgress,
  pipelineDeps = {},
  workerCtx = {}
) {
  if (!job?.jobId) return;
  const signal = workerCtx?.signal || null;

  if (job.jobType === 'regenerate') {
    const parentId = job.parentClipId || job.requestPayload?.parentClipId;
    const parentClip = parentId
      ? await clipRepository.getClipById(parentId)
      : null;
    if (!parentClip) {
      await failJob(
        job.jobId,
        new AppError('Parent clip no longer exists for regeneration recovery.', 404),
        { errorCode: 'SOURCE_NOT_FOUND' }
      );
      return;
    }

    const validated = validateClipRegenerationPayload(
      job.requestPayload || {},
      parentClip
    );
    const newClipId =
      job.clipId || `${job.jobId.replace(/^job-/, 'clip-')}-r`;

    await runRegenerationWorker({
      parentClip,
      jobId: job.jobId,
      clipId: newClipId,
      validated,
      colorIndex: Date.now(),
      onProgress,
      claimedJob: job,
      pipelineDeps,
      signal,
    });
    return;
  }

  const req = job.requestPayload || {};
  const validated = {
    uploadSourceId: req.uploadSourceId || job.sourceId || null,
    parsedUrl: req.youtubeUrl ? { normalizedUrl: req.youtubeUrl } : null,
    clipCount: Number(req.clipCount || job.requestedClipCount) || 1,
    duration: Number(req.duration) || 30,
    aspectRatio: req.aspectRatio || '9:16',
    autoCaptions: req.autoCaptions !== undefined ? Boolean(req.autoCaptions) : true,
    captionLanguage:
      req.autoCaptions === false
        ? null
        : normalizeCaptionLanguage(req.captionLanguage) || 'en',
    aiSelectBestMoments:
      req.aiSelectBestMoments !== undefined ? Boolean(req.aiSelectBestMoments) : true,
    startTime: Number(req.startTime) || 0,
  };

  const baseClipId = job.clipId || job.jobId.replace(/^job-/, 'clip-');
  const isMultiClip = validated.clipCount > 1;

  await runGenerationWorker({
    jobId: job.jobId,
    baseClipId,
    validated,
    isMultiClip,
    colorIndex: Date.now(),
    onProgress,
    claimedJob: job,
    pipelineDeps,
    signal,
  });
}

/**
 * Synchronous clip generation helper retained for direct unit tests.
 */
export async function createClipGenerationJob(payload = {}, pipelineDeps = {}) {
  const validated = validateClipGenerationPayload(payload);

  const now = Date.now();
  const suffix = Math.random().toString(36).slice(2, 7);
  const jobId = `job-${now}-${suffix}`;
  const clipId = `clip-${now}-${suffix}`;

  let processed;
  try {
    processed = await processClipJob(
      {
        jobId,
        clipId,
        youtubeUrl: validated.parsedUrl?.normalizedUrl || null,
        sourceId: validated.uploadSourceId,
        startTime: validated.startTime,
        duration: validated.duration,
        aspectRatio: validated.aspectRatio,
        autoCaptions: validated.autoCaptions,
        captionLanguage: validated.captionLanguage,
        aiSelectBestMoments: validated.aiSelectBestMoments,
      },
      pipelineDeps
    );
  } catch (err) {
    await cleanupJobDirectory(jobId).catch(() => {});
    throw err;
  }

  const saved = await persistGeneratedClip({
    clipId,
    jobId,
    validated,
    processed,
    colorIndex: now,
  });

  return {
    jobId,
    status: 'completed',
    clip: toPublicClip(saved),
  };
}

export async function cancelClipJob(jobId) {
  return cancelJob(jobId);
}

/**
 * Retrieves current status & progress of an async generation job from MongoDB.
 */
export async function getClipJobStatus(jobId) {
  const job = await getJobStatus(jobId);
  if (
    job.status === 'completed' &&
    Array.isArray(job.clipIds) &&
    job.clipIds.length > 0
  ) {
    const docs = await clipRepository.getClipsByIds(job.clipIds);
    return {
      ...job,
      clips: docs.map(toPublicClip),
    };
  }
  return job;
}

/**
 * Returns temporary clips from MongoDB ordered newest-first.
 */
export async function getAllClips() {
  const docs = await clipRepository.listClips();
  return docs.map(toPublicClip);
}

/**
 * Returns a single temporary clip by ID or throws HTTP 400 / 404.
 */
export async function getClipById(id) {
  assertSafeId(id, 'clipId');
  const clip = await clipRepository.getClipById(id);
  if (!clip) {
    throw new AppError(`Clip not found with id: ${id}`, 404, 'CLIP_NOT_FOUND');
  }
  return toPublicClip(clip);
}

/**
 * Resolves the generated MP4 stream metadata and reader via the storage abstraction.
 */
export async function getClipVideoStreamInfo(id) {
  assertSafeId(id, 'clipId');

  const clip = await clipRepository.getClipById(id);
  if (!clip) {
    throw new AppError(`Clip not found with id: ${id}`, 404, 'CLIP_NOT_FOUND');
  }

  if (clip.videoStorageKey) {
    const providerName = clip.videoStorageProvider || env.mediaStorageProvider;
    let meta;
    try {
      meta = await storageService.getFileMetadata(clip.videoStorageKey, {
        providerName,
      });
    } catch (err) {
      if (err?.statusCode === 404) {
        throw new AppError(
          `Generated video file is missing or expired for clip: ${id}`,
          404
        );
      }
      throw err;
    }

    return {
      clip: toPublicClip(clip),
      fileSize: meta.sizeBytes,
      contentType: clip.videoMimeType || meta.contentType || 'video/mp4',
      openStream: async ({ start, end } = {}) => {
        const result = await storageService.getFile(clip.videoStorageKey, {
          providerName,
          start,
          end,
        });
        return result.stream;
      },
    };
  }

  // Backward compatibility for Clip records stored with legacy outputPath
  if (clip.outputPath) {
    const exists = await fileExists(clip.outputPath);
    if (!exists) {
      throw new AppError(
        `Generated video file is missing or expired for clip: ${id}`,
        404
      );
    }

    const stats = await fs.stat(clip.outputPath);
    return {
      clip: toPublicClip(clip),
      fileSize: stats.size,
      contentType: clip.videoMimeType || 'video/mp4',
      openStream: async ({ start, end } = {}) => {
        const opts = {};
        if (start !== undefined) opts.start = start;
        if (end !== undefined) opts.end = end;
        return fsSync.createReadStream(clip.outputPath, opts);
      },
    };
  }

  throw new AppError(
    `No rendered video file is associated with clip: ${id}`,
    404
  );
}

/**
 * Deletes clip metadata from MongoDB and safely removes its stored media & temporary job files.
 */
export async function deleteClipById(id) {
  assertSafeId(id, 'clipId');

  const existing = await clipRepository.getClipById(id);
  if (!existing) {
    throw new AppError(`Clip not found with id: ${id}`, 404, 'CLIP_NOT_FOUND');
  }

  await cleanupClipAndAssociatedData(id, { reason: 'manual_delete' });

  return {
    deletedId: existing.clipId,
  };
}
