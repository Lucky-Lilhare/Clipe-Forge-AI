import { pipeline as streamPipeline } from 'stream/promises';
import fsSync from 'fs';
import fs from 'fs/promises';
import path from 'path';
import { env } from '../config/env.js';
import { AppError } from '../middleware/notFound.js';
import {
  assertSafeId,
  createJobDirectories,
  cleanupJobInput,
  cleanupExpiredJobs,
} from '../utils/fileUtils.js';
import {
  buildAspectConversionFilter,
  resolveClipWindow,
} from '../utils/videoUtils.js';
import {
  assertFfmpegReady,
  probeVideoMetadata,
  createClip,
  extractAudioForTranscription,
  burnSubtitlesIntoVideo,
} from './ffmpegService.js';
import {
  assertValidSourceDuration,
  resolveVideoSource,
} from './sourceService.js';
import { hasRegisteredUpload } from './providers/uploadFileProvider.js';
import { storageService } from './storage/storageService.js';
import {
  buildCaptionPipelineConfig,
  generateCaptions,
} from './captionService.js';
import { writeSubtitleFile } from './subtitleService.js';
import { transcribeAudio } from './transcriptionService.js';
import { selectBestMoment, selectTopMoments } from './highlightService.js';
import { logger } from '../utils/logger.js';

const MAX_CACHED_TRANSCRIPTS = 20;
const sourceTranscriptCache = new Map();

function createTimingTracker() {
  return {
    startedAt: Date.now(),
    metrics: {},
  };
}

async function measureStage(tracker, key, fn, logMeta = null) {
  const stepStart = Date.now();
  try {
    return await fn();
  } finally {
    const durationMs = Math.max(0, Date.now() - stepStart);
    tracker.metrics[key] = (tracker.metrics[key] || 0) + durationMs;
    if (logMeta) {
      logger.info(logMeta.message, {
        ...logMeta,
        durationMs,
      });
    }
  }
}

function finalizeVideoTimings(tracker) {
  const m = tracker.metrics;
  const ffmpegMs =
    (m.ffprobeMs || 0) +
    (m.audioExtractionMs || 0) +
    (m.clipExtractionMs || 0) +
    (m.captionBurnMs || 0);
  const transcriptionTotalMs = m.transcriptionTotalMs ?? (m.transcriptionMs || 0);
  const speechDetectionMs = m.speechDetectionMs || 0;
  const whisperInferenceMs = m.whisperInferenceMs ?? (m.transcriptionMs || 0);
  const transcriptProcessingMs = m.transcriptProcessingMs || 0;
  const highlightCandidateMs = m.highlightCandidateMs || 0;
  const highlightRankingMs = m.highlightRankingMs ?? (m.highlightSelectionMs || 0);
  const stage2TotalMs =
    m.stage2TotalMs ?? transcriptionTotalMs + (m.highlightSelectionMs || 0);

  return {
    ...m,
    transcriptionTotalMs,
    speechDetectionMs,
    whisperInferenceMs,
    transcriptProcessingMs,
    highlightCandidateMs,
    highlightRankingMs,
    stage2TotalMs,
    ffmpegMs,
    processingMs: Math.max(0, Date.now() - tracker.startedAt),
  };
}

/**
 * Records granular Stage 2 (transcription + VAD + highlight analysis) sub-timings
 * onto the timing tracker and emits one structured telemetry log.
 */
function recordStage2Timings(
  tracker,
  { transcriptResult = null, highlightTiming = null, jobId, clipId, stage } = {}
) {
  const m = tracker.metrics;
  const trTimings = transcriptResult?.timings || {};

  const transcriptionTotalMs =
    trTimings.transcriptionTotalMs ?? m.transcriptionMs ?? 0;
  const speechDetectionMs = trTimings.speechDetectionMs ?? 0;
  const whisperInferenceMs =
    trTimings.whisperInferenceMs ??
    (transcriptResult ? Math.max(0, transcriptionTotalMs - speechDetectionMs) : 0);
  const transcriptProcessingMs = trTimings.transcriptProcessingMs ?? 0;
  const highlightCandidateMs = highlightTiming?.highlightCandidateMs ?? 0;
  const highlightRankingMs =
    highlightTiming?.highlightRankingMs ?? m.highlightSelectionMs ?? 0;
  const stage2TotalMs =
    transcriptionTotalMs + (m.highlightSelectionMs ?? highlightCandidateMs + highlightRankingMs);

  m.transcriptionTotalMs = transcriptionTotalMs;
  m.speechDetectionMs = speechDetectionMs;
  m.whisperInferenceMs = whisperInferenceMs;
  m.transcriptProcessingMs = transcriptProcessingMs;
  m.highlightCandidateMs = highlightCandidateMs;
  m.highlightRankingMs = highlightRankingMs;
  m.stage2TotalMs = stage2TotalMs;

  logger.info('Stage 2 transcription & highlight analysis completed', {
    jobId,
    clipId,
    stage,
    transcriptionTotalMs,
    speechDetectionMs,
    whisperInferenceMs,
    transcriptProcessingMs,
    highlightCandidateMs,
    highlightRankingMs,
    stage2TotalMs,
    vadSpeechSec: trTimings.vadSpeechSec ?? null,
    transcribedSec: trTimings.transcribedSec ?? null,
    chunkCount: trTimings.chunkCount ?? null,
    durationAwarePruned: Boolean(trTimings.durationAwarePruned),
  });
}

/**
 * Shared Stage 2 audio extraction + single-pass Whisper transcription helper.
 * Cleans up the temporary WAV immediately after transcription and caches source transcript.
 */
async function extractAndTranscribeAudio({
  tracker,
  sourcePath,
  audioWavPath,
  language,
  jobId,
  clipId,
  transcribeFn,
  onProgress,
  signal,
  startTime = null,
  duration = null,
  sourceDuration = 0,
  aiSelectBestMoments = true,
  requestedClipCount = 1,
  clipDuration = 30,
  cacheResult = false,
}) {
  await onProgress('extracting_audio');
  throwIfAborted(signal);
  let lastExtractPct = 20;
  await measureStage(
    tracker,
    'audioExtractionMs',
    () =>
      extractAudio(sourcePath, audioWavPath, {
        ...(Number.isFinite(Number(startTime)) && Number(startTime) > 0
          ? { startTime: Number(startTime) }
          : {}),
        ...(Number.isFinite(Number(duration)) && Number(duration) > 0
          ? { duration: Number(duration) }
          : {}),
        targetDuration:
          Number(duration) > 0
            ? Number(duration)
            : Number(sourceDuration) || 0,
        onPercent: (pct) => {
          const mapped = 20 + Math.round((pct / 100) * 8);
          if (mapped > lastExtractPct) {
            lastExtractPct = mapped;
            Promise.resolve(
              onProgress('extracting_audio', {
                progress: Math.min(28, mapped),
                message: 'Extracting audio...',
              })
            ).catch(() => {});
          }
        },
        signal,
      }),
    { jobId, clipId, stage: 'extracting_audio', message: 'Audio extraction completed' }
  );

  try {
    await onProgress('detecting_speech', {
      progress: 28,
      message: 'Detecting speech across video timeline...',
    });
    throwIfAborted(signal);
    let lastChunkEmitAt = 0;
    let lastChunkPct = 30;
    const formatSec = (s) => {
      const total = Math.max(0, Math.round(Number(s) || 0));
      const m = Math.floor(total / 60);
      const rem = total % 60;
      return `${m}:${String(rem).padStart(2, '0')}`;
    };
    const transcript = await measureStage(
      tracker,
      'transcriptionMs',
      () =>
        transcribeFn(audioWavPath, {
          language,
          jobId,
          signal,
          aiSelectBestMoments,
          requestedClipCount,
          clipDuration,
          sourceDuration: Number(sourceDuration) || 0,
          onSpeechDetection: async ({
            selectedChunkCount,
            speechDurationSec,
            skippedSilenceSec,
          }) => {
            if (signal?.aborted) return;
            await Promise.resolve(
              onProgress('transcribing', {
                progress: 30,
                message:
                  selectedChunkCount > 1
                    ? `Transcribing ${selectedChunkCount} speech regions (${formatSec(
                        speechDurationSec
                      )} speech, ${formatSec(skippedSilenceSec)} silence skipped)...`
                    : 'Transcribing speech...',
              })
            ).catch(() => {});
          },
          onChunkProgress: async ({
            completedChunks,
            totalChunks,
            timelinePositionSec,
            totalDurationSec,
          }) => {
            if (!totalChunks || signal?.aborted) return;
            const now = Date.now();
            const ratio =
              totalDurationSec > 0 && timelinePositionSec > 0
                ? Math.min(1, timelinePositionSec / totalDurationSec)
                : completedChunks / Math.max(1, totalChunks);
            const mapped = 30 + Math.round(ratio * 30);
            const isFinal = completedChunks >= totalChunks;
            if (isFinal || (now - lastChunkEmitAt >= 1200 && mapped > lastChunkPct)) {
              lastChunkEmitAt = now;
              lastChunkPct = mapped;
              await Promise.resolve(
                onProgress('transcribing', {
                  progress: Math.min(60, mapped),
                  message: `Transcribing (${completedChunks}/${totalChunks} chunks • ${formatSec(
                    timelinePositionSec || 0
                  )} / ${formatSec(totalDurationSec || 0)})...`,
                })
              ).catch(() => {});
            }
          },
        }),
      { jobId, clipId, stage: 'transcribing', message: 'Whisper transcription completed' }
    );
    throwIfAborted(signal);

    if (cacheResult && transcript) {
      cacheSourceTranscript(jobId, {
        asrLanguage: transcript.asrLanguage || language,
        captionLanguage: language,
        transcript,
      });
    }
    return transcript;
  } finally {
    await fs.rm(audioWavPath, { force: true }).catch(() => {});
  }
}

export function cacheSourceTranscript(jobId, entry) {
  if (!jobId || !entry?.transcript) return;
  if (sourceTranscriptCache.has(jobId)) {
    sourceTranscriptCache.delete(jobId);
  }
  sourceTranscriptCache.set(jobId, entry);
  if (sourceTranscriptCache.size > MAX_CACHED_TRANSCRIPTS) {
    const oldestKey = sourceTranscriptCache.keys().next().value;
    sourceTranscriptCache.delete(oldestKey);
  }
}

export function getCachedSourceTranscript(jobId) {
  return jobId ? sourceTranscriptCache.get(jobId) || null : null;
}

function round2(num) {
  return Math.round(num * 100) / 100;
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw new AppError('Clip generation was cancelled.', 499, 'JOB_CANCELLED');
  }
}

/**
 * Generates caption cues and writes a UTF-8 SRT file when captions are active and non-empty.
 * Shared across single-clip, multi-clip, and regeneration pipelines.
 */
async function prepareCaptionsAndSrt({
  tracker,
  captionConfig,
  transcript,
  clipDuration,
  width,
  height,
  subtitlePath,
  jobId,
  clipId,
  stage,
  logMessage = 'Caption generation completed',
}) {
  if (!captionConfig.captions) {
    return {
      captionResult: {
        captions: false,
        captionLanguage: null,
        captionCount: 0,
        captionSegments: [],
        captionStyle: null,
        styleConfig: null,
      },
      subtitleFileForPass: null,
    };
  }

  const captionResult = await measureStage(
    tracker,
    'captionGenerationMs',
    () =>
      generateCaptions(transcript, {
        enabled: true,
        language: captionConfig.captionLanguage,
        highlightStart: 0,
        clipDuration,
        width,
        height,
        segmentsAreLocal: true,
      }),
    { jobId, clipId, stage, message: logMessage }
  );

  if (captionResult.captionCount > 0) {
    await writeSubtitleFile(captionResult.captionSegments, subtitlePath);
    return { captionResult, subtitleFileForPass: subtitlePath };
  }

  return { captionResult, subtitleFileForPass: null };
}

/**
 * Runs async tasks across a fixed concurrency limit while preserving deterministic index ordering
 * and stopping new dispatches immediately when `signal` aborts.
 */
async function runWithConcurrencyPool(items, concurrency, workerFn, signal = null) {
  const limit = Math.max(1, Math.min(items.length || 1, concurrency || 1));
  let cursor = 0;

  async function runWorker() {
    while (true) {
      throwIfAborted(signal);
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      await workerFn(items[index], index);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
}

/**
 * Slices and rebases a full-source transcript to the chosen clip window [startTime, startTime + duration].
 * Prevents running Whisper twice when transcript was already computed for highlight detection.
 */
export function sliceTranscriptToWindow(transcript, startTime, duration) {
  if (!transcript) return null;

  const winStart = Number(startTime) || 0;
  const winEnd = winStart + (Number(duration) || 0);
  const rawSegments = Array.isArray(transcript.segments) ? transcript.segments : [];

  const slicedSegments = rawSegments
    .filter((seg) => seg.end > winStart && seg.start < winEnd)
    .map((seg) => ({
      start: round2(Math.max(0, seg.start - winStart)),
      end: round2(Math.min(duration, seg.end - winStart)),
      text: (seg.text || '').trim(),
    }))
    .filter((seg) => seg.end > seg.start && seg.text.length > 0);

  return {
    language: transcript.language,
    asrLanguage: transcript.asrLanguage,
    provider: transcript.provider,
    duration: round2(duration),
    text: slicedSegments.map((s) => s.text).join(' ').trim(),
    segments: slicedSegments,
  };
}

/**
 * Inspects a video file and returns normalized FFprobe metadata:
 * { duration, width, height, fps, format, hasAudio }
 */
export async function getVideoMetadata(filePath) {
  const metadata = await probeVideoMetadata(filePath);
  return {
    duration: metadata.duration,
    width: metadata.width,
    height: metadata.height,
    fps: metadata.fps,
    format: metadata.format,
    hasAudio: metadata.hasAudio,
  };
}

/**
 * Extracts mono 16 kHz WAV audio from a video file for transcription.
 */
export async function extractAudio(inputPath, outputWavPath, options = {}) {
  return extractAudioForTranscription(inputPath, outputWavPath, {
    sampleRate: 16000,
    channels: 1,
    ...options,
  });
}

/**
 * Converts and cuts a source video segment into the target aspect ratio
 * (default 9:16 -> 1080 x 1920) without stretching.
 */
export async function convertVideoToTargetRatio({
  inputPath,
  outputPath,
  startTime,
  duration,
  targetAspectRatio = '9:16',
  sourceMetadata,
  focusX = 0.5,
  subtitleFilePath = null,
  subtitleStyle = null,
  signal = null,
  onPercent = null,
}) {
  const meta = sourceMetadata || (await getVideoMetadata(inputPath));
  const { filterChain, outputWidth, outputHeight } = buildAspectConversionFilter({
    sourceWidth: meta.width,
    sourceHeight: meta.height,
    targetAspectRatio,
    focusX,
  });

  await createClip(inputPath, outputPath, startTime, duration, {
    videoFilter: filterChain,
    hasAudio: meta.hasAudio,
    subtitleFilePath,
    subtitleStyle,
    signal,
    onPercent,
  });

  return {
    outputPath,
    width: outputWidth,
    height: outputHeight,
  };
}

/**
 * Runs the Step 7 video-processing, transcription, highlight-selection,
 * caption-generation, and FFmpeg subtitle-burning pipeline.
 * Ensures Whisper is invoked at most once per job.
 */
export async function processClipJob(
  {
    jobId,
    clipId,
    userId = null,
    youtubeUrl = null,
    sourceId = null,
    uploadId = null,
    startTime = 0,
    duration = 30,
    aspectRatio = '9:16',
    autoCaptions = true,
    captionLanguage = 'en',
    aiSelectBestMoments = true,
  },
  {
    transcribeFn = transcribeAudio,
    selectMomentFn = selectBestMoment,
    resolveSourceFn = resolveVideoSource,
    onProgress = () => {},
    signal = null,
  } = {}
) {
  assertSafeId(jobId, 'jobId');
  assertSafeId(clipId, 'clipId');
  throwIfAborted(signal);

  const captionConfig = buildCaptionPipelineConfig({
    enabled: autoCaptions,
    language: captionLanguage,
  });

  await assertFfmpegReady();
  throwIfAborted(signal);
  cleanupExpiredJobs().catch(() => {});

  const { inputDir, outputDir } = await createJobDirectories(jobId);
  const audioWavPath = path.join(inputDir, `${clipId}-audio-16k.wav`);
  const subtitlePath = path.join(inputDir, `${clipId}-captions.srt`);
  const finalOutputPath = path.join(outputDir, `${clipId}.mp4`);

  let source = null;
  const tracker = createTimingTracker();

  try {
    await onProgress('resolving_source');
    throwIfAborted(signal);
    source = await measureStage(
      tracker,
      'sourceResolutionMs',
      () =>
        resolveSourceFn({
          youtubeUrl,
          sourceId: sourceId || uploadId,
          inputDir,
          signal,
        }),
      { jobId, clipId, stage: 'resolving_source', message: 'Source media resolved' }
    );
    throwIfAborted(signal);

    await onProgress('probing_video');
    const sourceMeta = {
      duration: source.duration,
      width: source.width,
      height: source.height,
      fps: source.fps,
      format: source.format,
      hasAudio: source.hasAudio,
    };
    assertValidSourceDuration(sourceMeta.duration);

    const { outputWidth: targetWidth, outputHeight: targetHeight } =
      buildAspectConversionFilter({
        sourceWidth: sourceMeta.width,
        sourceHeight: sourceMeta.height,
        targetAspectRatio: aspectRatio,
      });

    let clipWindow;
    let selectionMeta;
    let transcript = null;

    if (aiSelectBestMoments) {
      let sourceTranscript = null;
      const transcriptLang = captionConfig.captions
        ? captionConfig.captionLanguage
        : 'en';
      const cached = getCachedSourceTranscript(jobId);

      if (cached?.transcript && cached.asrLanguage === transcriptLang) {
        sourceTranscript = cached.transcript;
      } else if (sourceMeta.hasAudio) {
        sourceTranscript = await extractAndTranscribeAudio({
          tracker,
          sourcePath: source.localPath,
          audioWavPath,
          language: transcriptLang,
          jobId,
          clipId,
          transcribeFn,
          onProgress,
          signal,
          aiSelectBestMoments: true,
          sourceDuration: sourceMeta.duration,
          requestedClipCount: 1,
          clipDuration: duration,
          cacheResult: true,
        });
      }

      await onProgress('selecting_highlight', {
        progress: 60,
        message: 'Finding highlights across full timeline...',
      });
      throwIfAborted(signal);
      let highlightTiming = null;
      const highlight = await measureStage(
        tracker,
        'highlightSelectionMs',
        async () =>
          selectMomentFn({
            segments: sourceTranscript?.segments || [],
            sourceDuration: sourceMeta.duration,
            duration,
            onTiming: (t) => {
              highlightTiming = t;
            },
          }),
        { jobId, clipId, stage: 'selecting_highlight', message: 'Highlight selection completed' }
      );

      recordStage2Timings(tracker, {
        transcriptResult: sourceTranscript,
        highlightTiming,
        jobId,
        clipId,
        stage: 'selecting_highlight',
      });

      clipWindow = {
        startTime: highlight.start,
        duration: highlight.duration,
      };

      if (captionConfig.captions) {
        transcript = sourceTranscript
          ? sliceTranscriptToWindow(
              sourceTranscript,
              clipWindow.startTime,
              clipWindow.duration
            )
          : {
              language: captionConfig.captionLanguage,
              asrLanguage: captionConfig.transcriptionPlan?.asrLanguageCode || 'en',
              provider: 'none',
              duration: clipWindow.duration,
              text: '',
              segments: [],
            };
      }

      selectionMeta = {
        selectionMode: 'ai',
        highlightStart: highlight.start,
        highlightEnd: round2(
          Math.min(sourceMeta.duration, highlight.start + clipWindow.duration)
        ),
        highlightScore: highlight.score,
        highlightConfidence: highlight.confidence,
        highlightConfidenceLabel: highlight.confidenceLabel || null,
        highlightReason: highlight.reason,
        highlightFeatures: highlight.features || null,
        candidateCount: highlight.candidateCount ?? 1,
        rankedCandidates: highlight.rankedCandidates || [],
        selectedCandidateIndex: highlight.selectedCandidateIndex ?? 0,
        usedFallback: Boolean(highlight.usedFallback),
      };
    } else {
      clipWindow = resolveClipWindow(sourceMeta.duration, startTime, duration);

      // Extract & transcribe ONLY the chosen manual segment BEFORE video encoding so render stays single-pass
      if (captionConfig.captions) {
        if (sourceMeta.hasAudio) {
          transcript = await extractAndTranscribeAudio({
            tracker,
            sourcePath: source.localPath,
            audioWavPath,
            language: captionConfig.captionLanguage,
            jobId,
            clipId,
            transcribeFn,
            onProgress,
            signal,
            startTime: clipWindow.startTime,
            duration: clipWindow.duration,
            aiSelectBestMoments: false,
            requestedClipCount: 1,
            clipDuration: clipWindow.duration,
            cacheResult: false,
          });
          recordStage2Timings(tracker, {
            transcriptResult: transcript,
            highlightTiming: { highlightCandidateMs: 0, highlightRankingMs: 0 },
            jobId,
            clipId,
            stage: 'transcribing',
          });
        } else {
          transcript = {
            language: captionConfig.captionLanguage,
            asrLanguage: captionConfig.transcriptionPlan?.asrLanguageCode || 'en',
            provider: 'none',
            duration: clipWindow.duration,
            text: '',
            segments: [],
          };
        }
      }

      selectionMeta = {
        selectionMode: 'manual',
        highlightStart: clipWindow.startTime,
        highlightEnd: round2(clipWindow.startTime + clipWindow.duration),
        highlightScore: null,
        highlightConfidence: null,
        highlightConfidenceLabel: null,
        highlightReason: 'Manual / default clip window selected',
        highlightFeatures: null,
        candidateCount: 0,
        rankedCandidates: [],
        selectedCandidateIndex: null,
        usedFallback: false,
      };
    }

    if (captionConfig.captions) {
      await onProgress('generating_captions', {
        progress: 65,
        message: 'Generating timed captions...',
      });
    }

    const { captionResult, subtitleFileForPass } = await prepareCaptionsAndSrt({
      tracker,
      captionConfig,
      transcript,
      clipDuration: clipWindow.duration,
      width: targetWidth,
      height: targetHeight,
      subtitlePath,
      jobId,
      clipId,
      stage: 'generating_captions',
    });

    const captionRendered = Boolean(subtitleFileForPass);
    const renderStage = captionRendered ? 'burning_captions' : 'extracting_clip';
    const renderMessage = captionRendered
      ? 'Rendering vertical clip with burned captions...'
      : 'Creating your short...';

    await onProgress(renderStage, {
      progress: 65,
      message: renderMessage,
    });
    throwIfAborted(signal);

    // Single-pass FFmpeg crop + scale + optional subtitle burn directly to finalOutputPath
    await measureStage(
      tracker,
      'clipExtractionMs',
      () =>
        convertVideoToTargetRatio({
          inputPath: source.localPath,
          outputPath: finalOutputPath,
          startTime: clipWindow.startTime,
          duration: clipWindow.duration,
          targetAspectRatio: aspectRatio,
          sourceMetadata: sourceMeta,
          subtitleFilePath: subtitleFileForPass,
          subtitleStyle: captionResult.styleConfig,
          signal,
          onPercent: (pct) => {
            const mapped = 65 + Math.round((pct / 100) * 28);
            onProgress(renderStage, {
              progress: Math.min(93, mapped),
              message: renderMessage,
            });
          },
        }),
      {
        jobId,
        clipId,
        stage: renderStage,
        message: captionRendered
          ? 'Single-pass clip extraction & subtitle burn completed'
          : 'Clip extraction completed',
      }
    );
    throwIfAborted(signal);

    await onProgress('finalizing');
    const finalMeta = await measureStage(tracker, 'ffprobeMs', () =>
      getVideoMetadata(finalOutputPath)
    );
    selectionMeta.highlightEnd = round2(
      Math.min(sourceMeta.duration, clipWindow.startTime + finalMeta.duration)
    );

    return {
      jobId,
      clipId,
      outputPath: finalOutputPath,
      timings: finalizeVideoTimings(tracker),
      startTime: clipWindow.startTime,
      duration: finalMeta.duration,
      width: finalMeta.width,
      height: finalMeta.height,
      fps: finalMeta.fps,
      format: finalMeta.format,
      hasAudio: finalMeta.hasAudio,
      aspectRatio,
      captions: captionResult.captions,
      captionLanguage: captionResult.captionLanguage,
      captionCount: captionResult.captionCount,
      captionSegments: captionResult.captionSegments,
      captionStyle: captionResult.captionStyle,
      captionRendered,
      transcript,
      ...selectionMeta,
      sourceType: source.sourceType,
      sourceVideoId: source.sourceVideoId,
      sourceDuration: sourceMeta.duration,
      sourceWidth: sourceMeta.width,
      sourceHeight: sourceMeta.height,
      sourceLabel: source.sourceLabel,
      sourceMetadata: {
        duration: sourceMeta.duration,
        width: sourceMeta.width,
        height: sourceMeta.height,
        fps: sourceMeta.fps,
        format: sourceMeta.format,
      },
    };
  } catch (err) {
    if (err && typeof err === 'object' && !err.timings) {
      err.timings = finalizeVideoTimings(tracker);
    }
    throw err;
  } finally {
    // Always remove temporary input video, WAV audio, and SRT files
    await Promise.all([
      source?.cleanup ? source.cleanup().catch(() => {}) : Promise.resolve(),
      fs.rm(audioWavPath, { force: true }).catch(() => {}),
      fs.rm(subtitlePath, { force: true }).catch(() => {}),
    ]);
    await cleanupJobInput(jobId).catch(() => {});
  }
}

/**
 * Generates up to `clipCount` diverse clips from a single source video while running
 * audio extraction and Whisper transcription at most ONCE per job.
 * Continues processing remaining candidates if one clip fails.
 */
export async function processMultiClipJob(
  {
    jobId,
    baseClipId,
    userId = null,
    clipCount = 1,
    youtubeUrl = null,
    sourceId = null,
    uploadId = null,
    startTime = 0,
    duration = 30,
    aspectRatio = '9:16',
    autoCaptions = true,
    captionLanguage = 'en',
    aiSelectBestMoments = true,
  },
  {
    transcribeFn = transcribeAudio,
    selectMomentsFn = selectTopMoments,
    resolveSourceFn = resolveVideoSource,
    convertClipFn = convertVideoToTargetRatio,
    onProgress = () => {},
    onCandidatesSelected = async () => {},
    onClipProcessed = async () => {},
    onClipFailed = async () => {},
    signal = null,
  } = {}
) {
  assertSafeId(jobId, 'jobId');
  assertSafeId(baseClipId, 'clipId');
  throwIfAborted(signal);

  const requestedCount = Math.max(1, Number(clipCount) || 1);
  const captionConfig = buildCaptionPipelineConfig({
    enabled: autoCaptions,
    language: captionLanguage,
  });

  await assertFfmpegReady();
  throwIfAborted(signal);
  cleanupExpiredJobs().catch(() => {});

  const { inputDir, outputDir } = await createJobDirectories(jobId);
  const audioWavPath = path.join(inputDir, `${baseClipId}-audio-16k.wav`);

  let source = null;
  const tracker = createTimingTracker();

  try {
    await onProgress('resolving_source');
    throwIfAborted(signal);
    source = await measureStage(
      tracker,
      'sourceResolutionMs',
      () =>
        resolveSourceFn({
          youtubeUrl,
          sourceId: sourceId || uploadId,
          inputDir,
          signal,
        }),
      { jobId, clipId: baseClipId, stage: 'resolving_source', message: 'Source media resolved' }
    );
    throwIfAborted(signal);

    await onProgress('probing_video');
    const sourceMeta = {
      duration: source.duration,
      width: source.width,
      height: source.height,
      fps: source.fps,
      format: source.format,
      hasAudio: source.hasAudio,
    };
    assertValidSourceDuration(sourceMeta.duration);

    const { outputWidth: targetWidth, outputHeight: targetHeight } =
      buildAspectConversionFilter({
        sourceWidth: sourceMeta.width,
        sourceHeight: sourceMeta.height,
        targetAspectRatio: aspectRatio,
      });

    // Transcribe source audio ONCE regardless of requested clipCount (or reuse cached transcript)
    let sourceTranscript = null;
    const needsTranscript = aiSelectBestMoments || captionConfig.captions;
    if (needsTranscript && sourceMeta.hasAudio) {
      const transcriptLang = captionConfig.captions
        ? captionConfig.captionLanguage
        : 'en';
      const cached = getCachedSourceTranscript(jobId);

      if (cached?.transcript && cached.asrLanguage === transcriptLang) {
        sourceTranscript = cached.transcript;
      } else {
        sourceTranscript = await extractAndTranscribeAudio({
          tracker,
          sourcePath: source.localPath,
          audioWavPath,
          language: transcriptLang,
          jobId,
          clipId: baseClipId,
          transcribeFn,
          onProgress,
          signal,
          aiSelectBestMoments,
          sourceDuration: sourceMeta.duration,
          requestedClipCount: requestedCount,
          clipDuration: duration,
          cacheResult: true,
        });
      }
    }

    let selectedCandidates = [];
    let availabilityNote = null;
    let rankedCandidatesSummary = [];
    let candidateCount = 0;

    if (aiSelectBestMoments) {
      await onProgress('selecting_highlights', {
        progress: 60,
        message:
          requestedCount > 1
            ? `Finding top ${requestedCount} highlights across full timeline...`
            : 'Finding the best moment...',
      });
      throwIfAborted(signal);
      let highlightTiming = null;
      const selection = await measureStage(
        tracker,
        'highlightSelectionMs',
        async () =>
          selectMomentsFn({
            segments: sourceTranscript?.segments || [],
            sourceDuration: sourceMeta.duration,
            duration,
            clipCount: requestedCount,
            onTiming: (t) => {
              highlightTiming = t;
            },
          }),
        { jobId, clipId: baseClipId, stage: 'selecting_highlights', message: 'Highlight selection completed' }
      );
      selectedCandidates = selection.selectedCandidates || [];
      availabilityNote = selection.availabilityNote || null;
      rankedCandidatesSummary = selection.rankedCandidates || [];
      candidateCount = selection.candidateCount ?? selectedCandidates.length;

      recordStage2Timings(tracker, {
        transcriptResult: sourceTranscript,
        highlightTiming,
        jobId,
        clipId: baseClipId,
        stage: 'selecting_highlights',
      });
    } else {
      if (sourceTranscript) {
        recordStage2Timings(tracker, {
          transcriptResult: sourceTranscript,
          highlightTiming: { highlightCandidateMs: 0, highlightRankingMs: 0 },
          jobId,
          clipId: baseClipId,
          stage: 'extracting_clip',
        });
      }
      const effectiveDur = Math.min(Number(duration) || 30, sourceMeta.duration);
      const baseWin = resolveClipWindow(sourceMeta.duration, startTime, duration);
      let cursor = baseWin.startTime;
      for (let i = 0; i < requestedCount; i += 1) {
        if (i > 0 && cursor + Math.min(10, effectiveDur * 0.5) >= sourceMeta.duration) {
          break;
        }
        const win = resolveClipWindow(sourceMeta.duration, cursor, duration);
        selectedCandidates.push({
          rank: i + 1,
          start: win.startTime,
          end: round2(Math.min(sourceMeta.duration, win.startTime + win.duration)),
          duration: win.duration,
          score: null,
          confidence: null,
          confidenceLabel: null,
          reason: 'Manual / sequential clip window selected',
          features: null,
          selectedCandidateIndex: i,
        });
        cursor = win.startTime + win.duration;
      }
      if (selectedCandidates.length < requestedCount) {
        availabilityNote = `Source duration only allowed ${selectedCandidates.length} of ${requestedCount} non-overlapping segments.`;
      }
    }

    await onCandidatesSelected({
      requestedClipCount: requestedCount,
      targetClipCount: selectedCandidates.length,
      availabilityNote,
      selectedCandidates: selectedCandidates.map((c, idx) => ({
        index: idx + 1,
        start: c.start,
        end: c.end,
        score: c.score,
        confidence: c.confidence,
        reason: c.reason,
      })),
    });

    const succeededClips = [];
    const failedClips = [];
    const totalClips = selectedCandidates.length;
    const useSinglePass = convertClipFn === convertVideoToTargetRatio;
    const concurrency = Math.max(
      1,
      Math.min(totalClips, Number(env.multiClipConcurrency) || 2)
    );
    let startedCount = 0;
    let finishedCount = 0;

    if (totalClips > 0) {
      await onProgress('processing_clip_1', {
        progress: 65,
        message:
          totalClips > 1
            ? `Generating up to ${totalClips} shorts (up to ${concurrency} concurrent)...`
            : 'Generating your short...',
      });
    }

    await runWithConcurrencyPool(
      selectedCandidates,
      concurrency,
      async (cand, i) => {
        throwIfAborted(signal);
        const clipId = totalClips === 1 ? baseClipId : `${baseClipId}-c${i + 1}`;
        assertSafeId(clipId, 'clipId');

        const selectedClipPath = path.join(inputDir, `${clipId}-selected.mp4`);
        const subtitlePath = path.join(inputDir, `${clipId}-captions.srt`);
        const finalOutputPath = path.join(outputDir, `${clipId}.mp4`);

        const stageName = `processing_clip_${Math.min(15, i + 1)}`;
        startedCount += 1;

        try {
          let clipTranscript = null;
          let captionResult = {
            captions: false,
            captionLanguage: null,
            captionCount: 0,
            captionSegments: [],
            captionStyle: null,
            styleConfig: null,
          };
          let captionRendered = false;

          if (useSinglePass) {
            if (captionConfig.captions) {
              clipTranscript = sourceTranscript
                ? sliceTranscriptToWindow(
                    sourceTranscript,
                    cand.start,
                    cand.duration
                  )
                : {
                    language: captionConfig.captionLanguage,
                    asrLanguage:
                      captionConfig.transcriptionPlan?.asrLanguageCode || 'en',
                    provider: 'none',
                    duration: cand.duration,
                    text: '',
                    segments: [],
                  };
            }

            const prepared = await prepareCaptionsAndSrt({
              tracker,
              captionConfig,
              transcript: clipTranscript,
              clipDuration: cand.duration,
              width: targetWidth,
              height: targetHeight,
              subtitlePath,
              jobId,
              clipId,
              stage: stageName,
            });
            captionResult = prepared.captionResult;
            captionRendered = Boolean(prepared.subtitleFileForPass);

            throwIfAborted(signal);
            await measureStage(
              tracker,
              'clipExtractionMs',
              () =>
                convertClipFn({
                  inputPath: source.localPath,
                  outputPath: finalOutputPath,
                  startTime: cand.start,
                  duration: cand.duration,
                  targetAspectRatio: aspectRatio,
                  sourceMetadata: sourceMeta,
                  subtitleFilePath: prepared.subtitleFileForPass,
                  subtitleStyle: captionResult.styleConfig,
                  signal,
                }),
              {
                jobId,
                clipId,
                stage: stageName,
                message: captionRendered
                  ? 'Single-pass clip extraction & subtitle burn completed'
                  : 'Clip extraction completed',
              }
            );
          } else {
            // Compatibility path when tests inject custom convertClipFn
            const renderTargetPath = captionConfig.captions
              ? selectedClipPath
              : finalOutputPath;

            await measureStage(
              tracker,
              'clipExtractionMs',
              () =>
                convertClipFn({
                  inputPath: source.localPath,
                  outputPath: renderTargetPath,
                  startTime: cand.start,
                  duration: cand.duration,
                  targetAspectRatio: aspectRatio,
                  sourceMetadata: sourceMeta,
                  clipIndex: i,
                  signal,
                }),
              { jobId, clipId, stage: stageName, message: 'Clip extraction completed' }
            );

            const selectedMeta = await measureStage(tracker, 'ffprobeMs', () =>
              getVideoMetadata(renderTargetPath)
            );

            if (captionConfig.captions) {
              clipTranscript = sourceTranscript
                ? sliceTranscriptToWindow(
                    sourceTranscript,
                    cand.start,
                    selectedMeta.duration
                  )
                : {
                    language: captionConfig.captionLanguage,
                    asrLanguage:
                      captionConfig.transcriptionPlan?.asrLanguageCode || 'en',
                    provider: 'none',
                    duration: selectedMeta.duration,
                    text: '',
                    segments: [],
                  };

              const prepared = await prepareCaptionsAndSrt({
                tracker,
                captionConfig,
                transcript: clipTranscript,
                clipDuration: selectedMeta.duration,
                width: selectedMeta.width,
                height: selectedMeta.height,
                subtitlePath,
                jobId,
                clipId,
                stage: stageName,
              });
              captionResult = prepared.captionResult;

              if (prepared.subtitleFileForPass) {
                await measureStage(
                  tracker,
                  'captionBurnMs',
                  () =>
                    burnSubtitlesIntoVideo(
                      selectedClipPath,
                      prepared.subtitleFileForPass,
                      finalOutputPath,
                      {
                        style: captionResult.styleConfig,
                        width: selectedMeta.width,
                        height: selectedMeta.height,
                        hasAudio: selectedMeta.hasAudio,
                        signal,
                      }
                    ),
                  { jobId, clipId, stage: stageName, message: 'Subtitle burning completed' }
                );
                captionRendered = true;
              } else {
                await fs.rename(selectedClipPath, finalOutputPath);
                captionRendered = false;
              }
            }
          }

          throwIfAborted(signal);
          const finalMeta = await measureStage(tracker, 'ffprobeMs', () =>
            getVideoMetadata(finalOutputPath)
          );

          const processedClip = {
            jobId,
            clipId,
            clipIndex: i + 1,
            totalClipsInBatch: totalClips,
            outputPath: finalOutputPath,
            startTime: cand.start,
            duration: finalMeta.duration,
            width: finalMeta.width,
            height: finalMeta.height,
            fps: finalMeta.fps,
            format: finalMeta.format,
            hasAudio: finalMeta.hasAudio,
            aspectRatio,
            captions: captionResult.captions,
            captionLanguage: captionResult.captionLanguage,
            captionCount: captionResult.captionCount,
            captionSegments: captionResult.captionSegments,
            captionStyle: captionResult.captionStyle,
            captionRendered,
            transcript: clipTranscript,
            selectionMode: aiSelectBestMoments ? 'ai' : 'manual',
            highlightStart: cand.start,
            highlightEnd: round2(
              Math.min(sourceMeta.duration, cand.start + finalMeta.duration)
            ),
            highlightScore: cand.score,
            highlightConfidence: cand.confidence,
            highlightConfidenceLabel: cand.confidenceLabel || null,
            highlightReason: cand.reason,
            highlightFeatures: cand.features || null,
            candidateCount,
            rankedCandidates: rankedCandidatesSummary,
            selectedCandidateIndex:
              cand.selectedCandidateIndex !== undefined
                ? cand.selectedCandidateIndex
                : i,
            usedFallback: Boolean(cand.usedFallback),
            sourceType: source.sourceType,
            sourceVideoId: source.sourceVideoId,
            sourceDuration: sourceMeta.duration,
            sourceWidth: sourceMeta.width,
            sourceHeight: sourceMeta.height,
            sourceLabel: source.sourceLabel,
            sourceMetadata: {
              duration: sourceMeta.duration,
              width: sourceMeta.width,
              height: sourceMeta.height,
              fps: sourceMeta.fps,
              format: sourceMeta.format,
            },
          };

          const savedClip = await onClipProcessed(processedClip, i);
          succeededClips.push(savedClip || processedClip);
        } catch (clipErr) {
          if (clipErr?.errorCode === 'JOB_CANCELLED' || signal?.aborted) {
            throw clipErr;
          }
          const failureInfo = {
            index: i + 1,
            clipId,
            start: cand.start,
            end: cand.end,
            error: clipErr?.message || 'Clip rendering failed.',
          };
          failedClips.push(failureInfo);
          await onClipFailed(failureInfo, i);
        } finally {
          finishedCount += 1;
          if (!signal?.aborted) {
            const donePct = 65 + Math.round((finishedCount / Math.max(1, totalClips)) * 29);
            const nextStage = `processing_clip_${Math.min(15, Math.max(1, finishedCount))}`;
            await Promise.resolve(
              onProgress(nextStage, {
                progress: Math.min(94, donePct),
                message:
                  totalClips > 1
                    ? `Completed ${finishedCount} of ${totalClips} clips...`
                    : 'Creating your short...',
              })
            ).catch(() => {});
          }
          await Promise.all([
            fs.rm(audioWavPath, { force: true }).catch(() => {}),
            fs.rm(subtitlePath, { force: true }).catch(() => {}),
            fs.rm(selectedClipPath, { force: true }).catch(() => {}),
            fs.rm(finalOutputPath, { force: true }).catch(() => {}),
          ]);
        }
      },
      signal
    );

    succeededClips.sort((a, b) => (a.clipIndex || 0) - (b.clipIndex || 0));
    failedClips.sort((a, b) => (a.index || 0) - (b.index || 0));

    await onProgress('finalizing', {
      progress: 95,
      message:
        totalClips > 1
          ? `Finalizing ${succeededClips.length} generated clips...`
          : 'Finalizing your short...',
    });

    return {
      requestedClipCount: requestedCount,
      targetClipCount: totalClips,
      completedClipCount: succeededClips.length,
      failedClipCount: failedClips.length,
      partialFailure: succeededClips.length > 0 && failedClips.length > 0,
      availabilityNote,
      clips: succeededClips,
      failedClips,
      timings: finalizeVideoTimings(tracker),
    };
  } catch (err) {
    if (err && typeof err === 'object' && !err.timings) {
      err.timings = finalizeVideoTimings(tracker);
    }
    throw err;
  } finally {
    await Promise.all([
      source?.cleanup ? source.cleanup().catch(() => {}) : Promise.resolve(),
      fs.rm(audioWavPath, { force: true }).catch(() => {}),
    ]);
    await cleanupJobInput(jobId).catch(() => {});
  }
}

/**
 * Regenerates a new clip variant from an existing persisted clip without mutating
 * the original clip or re-running Whisper unnecessarily.
 */
export async function processRegenerateClipJob(
  {
    parentClip,
    userId = null,
    jobId,
    clipId,
    duration = 30,
    aspectRatio = '9:16',
    autoCaptions = true,
    captionLanguage = 'en',
  },
  {
    transcribeFn = transcribeAudio,
    resolveSourceFn = resolveVideoSource,
    onProgress = () => {},
    signal = null,
  } = {}
) {
  assertSafeId(jobId, 'jobId');
  assertSafeId(clipId, 'clipId');
  throwIfAborted(signal);

  const captionConfig = buildCaptionPipelineConfig({
    enabled: autoCaptions,
    language: captionLanguage,
  });

  await assertFfmpegReady();
  throwIfAborted(signal);
  cleanupExpiredJobs().catch(() => {});

  const { inputDir, outputDir } = await createJobDirectories(jobId);
  const fallbackParentPath = path.join(inputDir, `${clipId}-parent-source.mp4`);
  const audioWavPath = path.join(inputDir, `${clipId}-audio-16k.wav`);
  const subtitlePath = path.join(inputDir, `${clipId}-captions.srt`);
  const finalOutputPath = path.join(outputDir, `${clipId}.mp4`);

  let source = null;
  let usingClipMediaFallback = false;
  const tracker = createTimingTracker();

  try {
    await onProgress('resolving_source');
    throwIfAborted(signal);

    source = await measureStage(
      tracker,
      'sourceResolutionMs',
      async () => {
        let resolved = null;
        if (parentClip.sourceType === 'upload' && parentClip.sourceId) {
          const stillAvailable = await hasRegisteredUpload(
            parentClip.sourceId
          ).catch(() => false);
          if (stillAvailable) {
            resolved = await resolveSourceFn({
              sourceId: parentClip.sourceId,
              inputDir,
              signal,
            });
          }
        } else if (parentClip.sourceUrl && parentClip.sourceType !== 'upload') {
          resolved = await resolveSourceFn({
            youtubeUrl: parentClip.sourceUrl,
            inputDir,
            signal,
          });
        }

        if (!resolved) {
          // Reuse persisted media file cleanly through storageService (or legacy outputPath)
          if (parentClip.videoStorageKey) {
            const stored = await storageService.getFile(parentClip.videoStorageKey, {
              providerName: parentClip.videoStorageProvider || undefined,
            });
            await streamPipeline(stored.stream, fsSync.createWriteStream(fallbackParentPath));
          } else if (parentClip.outputPath) {
            await fs.copyFile(parentClip.outputPath, fallbackParentPath);
          } else {
            throw new Error('Parent clip source media is no longer available for regeneration.');
          }

          const fallbackMeta = await getVideoMetadata(fallbackParentPath);
          usingClipMediaFallback = true;
          resolved = {
            sourceType: parentClip.sourceType || 'upload',
            sourceId: parentClip.sourceId || null,
            sourceLabel: parentClip.sourceTitle || parentClip.title || 'Regenerated Clip',
            sourceVideoId: parentClip.sourceVideoId || null,
            localPath: fallbackParentPath,
            isTemporary: true,
            duration: fallbackMeta.duration,
            width: fallbackMeta.width,
            height: fallbackMeta.height,
            fps: fallbackMeta.fps,
            format: fallbackMeta.format,
            hasAudio: fallbackMeta.hasAudio,
            cleanup: async () => {
              await fs.rm(fallbackParentPath, { force: true }).catch(() => {});
            },
          };
        }
        return resolved;
      },
      { jobId, clipId, stage: 'resolving_source', message: 'Regeneration source resolved' }
    );
    throwIfAborted(signal);

    await onProgress('probing_video');
    const sourceMeta = {
      duration: source.duration,
      width: source.width,
      height: source.height,
      fps: source.fps,
      format: source.format,
      hasAudio: source.hasAudio,
    };
    assertValidSourceDuration(sourceMeta.duration);

    const { outputWidth: targetWidth, outputHeight: targetHeight } =
      buildAspectConversionFilter({
        sourceWidth: sourceMeta.width,
        sourceHeight: sourceMeta.height,
        targetAspectRatio: aspectRatio,
      });

    const targetStartTime = usingClipMediaFallback
      ? 0
      : Number(parentClip.highlightStart) || 0;
    const clipWindow = resolveClipWindow(
      sourceMeta.duration,
      targetStartTime,
      duration
    );

    let transcript = null;
    if (captionConfig.captions) {
      const targetLang = captionConfig.captionLanguage;
      const targetAsrLang = captionConfig.transcriptionPlan?.asrLanguageCode || 'en';
      const cached = getCachedSourceTranscript(
        parentClip.generationJobId || parentClip.jobId
      );

      // 1. Try reusing in-memory source transcript when ASR language matches
      if (
        !usingClipMediaFallback &&
        cached?.transcript?.segments?.length > 0 &&
        cached.asrLanguage === targetAsrLang
      ) {
        const sliced = sliceTranscriptToWindow(
          cached.transcript,
          clipWindow.startTime,
          clipWindow.duration
        );
        transcript = {
          ...sliced,
          language: targetLang,
        };
      } else if (
        parentClip.transcript?.segments?.length > 0 &&
        parentClip.transcript.language === targetLang
      ) {
        // 2. Reuse persisted clip-local transcript across restarts without calling Whisper again
        const baseSegs = parentClip.transcript.segments;
        transcript = sliceTranscriptToWindow(
          {
            language: targetLang,
            asrLanguage: targetAsrLang,
            provider: 'reused-clip-transcript',
            duration: clipWindow.duration,
            text: baseSegs.map((s) => s.text).join(' ').trim(),
            segments: baseSegs,
          },
          0,
          clipWindow.duration
        );
      } else if (sourceMeta.hasAudio) {
        // 3. Re-transcribe ONLY the target window directly from source.localPath BEFORE rendering
        transcript = await extractAndTranscribeAudio({
          tracker,
          sourcePath: source.localPath,
          audioWavPath,
          language: targetLang,
          jobId,
          clipId,
          transcribeFn,
          onProgress,
          signal,
          startTime: clipWindow.startTime,
          duration: clipWindow.duration,
          aiSelectBestMoments: false,
          requestedClipCount: 1,
          clipDuration: clipWindow.duration,
          cacheResult: false,
        });
        recordStage2Timings(tracker, {
          transcriptResult: transcript,
          highlightTiming: { highlightCandidateMs: 0, highlightRankingMs: 0 },
          jobId,
          clipId,
          stage: 'transcribing',
        });
      } else {
        transcript = {
          language: targetLang,
          asrLanguage: targetAsrLang,
          provider: 'none',
          duration: clipWindow.duration,
          text: '',
          segments: [],
        };
      }
    }

    if (captionConfig.captions) {
      await onProgress('generating_captions', {
        progress: 55,
        message: 'Generating updated captions...',
      });
    }

    const { captionResult, subtitleFileForPass } = await prepareCaptionsAndSrt({
      tracker,
      captionConfig,
      transcript,
      clipDuration: clipWindow.duration,
      width: targetWidth,
      height: targetHeight,
      subtitlePath,
      jobId,
      clipId,
      stage: 'generating_captions',
    });

    const captionRendered = Boolean(subtitleFileForPass);
    const renderStage = captionRendered ? 'burning_captions' : 'extracting_clip';
    const renderMessage = captionRendered
      ? 'Rendering regenerated clip with burned captions...'
      : 'Creating regenerated short...';

    await onProgress(renderStage, {
      progress: 65,
      message: renderMessage,
    });
    throwIfAborted(signal);

    // Single-pass crop + scale + optional subtitle burn directly to finalOutputPath
    await measureStage(
      tracker,
      'clipExtractionMs',
      () =>
        convertVideoToTargetRatio({
          inputPath: source.localPath,
          outputPath: finalOutputPath,
          startTime: clipWindow.startTime,
          duration: clipWindow.duration,
          targetAspectRatio: aspectRatio,
          sourceMetadata: sourceMeta,
          subtitleFilePath: subtitleFileForPass,
          subtitleStyle: captionResult.styleConfig,
          signal,
          onPercent: (pct) => {
            const mapped = 65 + Math.round((pct / 100) * 28);
            onProgress(renderStage, {
              progress: Math.min(93, mapped),
              message: renderMessage,
            });
          },
        }),
      {
        jobId,
        clipId,
        stage: renderStage,
        message: captionRendered
          ? 'Single-pass regeneration & subtitle burn completed'
          : 'Regeneration clip extraction completed',
      }
    );
    throwIfAborted(signal);

    await onProgress('finalizing');
    const finalMeta = await measureStage(tracker, 'ffprobeMs', () =>
      getVideoMetadata(finalOutputPath)
    );

    return {
      jobId,
      clipId,
      parentClipId: parentClip.clipId,
      clipIndex: 1,
      totalClipsInBatch: 1,
      outputPath: finalOutputPath,
      timings: finalizeVideoTimings(tracker),
      startTime: usingClipMediaFallback ? parentClip.highlightStart || 0 : clipWindow.startTime,
      duration: finalMeta.duration,
      width: finalMeta.width,
      height: finalMeta.height,
      fps: finalMeta.fps,
      format: finalMeta.format,
      hasAudio: finalMeta.hasAudio,
      aspectRatio,
      captions: captionResult.captions,
      captionLanguage: captionResult.captionLanguage,
      captionCount: captionResult.captionCount,
      captionSegments: captionResult.captionSegments,
      captionStyle: captionResult.captionStyle,
      captionRendered,
      transcript,
      selectionMode: parentClip.selectionMode || 'ai',
      highlightStart: usingClipMediaFallback
        ? parentClip.highlightStart || 0
        : clipWindow.startTime,
      highlightEnd: round2(
        (usingClipMediaFallback
          ? parentClip.highlightStart || 0
          : clipWindow.startTime) + finalMeta.duration
      ),
      highlightScore: parentClip.highlightScore ?? null,
      highlightConfidence: parentClip.highlightConfidence ?? null,
      highlightConfidenceLabel: parentClip.highlightConfidenceLabel || null,
      highlightReason:
        parentClip.highlightReason ||
        'Regenerated with updated duration/caption preferences',
      highlightFeatures: parentClip.highlightFeatures || null,
      candidateCount: parentClip.candidateCount || 0,
      rankedCandidates: parentClip.rankedCandidates || [],
      selectedCandidateIndex: parentClip.selectedCandidateIndex ?? null,
      sourceType: source.sourceType,
      sourceUrl: parentClip.sourceUrl || null,
      sourceId: parentClip.sourceId || null,
      sourceVideoId: source.sourceVideoId,
      sourceDuration: sourceMeta.duration,
      sourceWidth: sourceMeta.width,
      sourceHeight: sourceMeta.height,
      sourceLabel: source.sourceLabel,
    };
  } catch (err) {
    if (err && typeof err === 'object' && !err.timings) {
      err.timings = finalizeVideoTimings(tracker);
    }
    throw err;
  } finally {
    await Promise.all([
      source?.cleanup ? source.cleanup().catch(() => {}) : Promise.resolve(),
      fs.rm(fallbackParentPath, { force: true }).catch(() => {}),
      fs.rm(audioWavPath, { force: true }).catch(() => {}),
      fs.rm(subtitlePath, { force: true }).catch(() => {}),
    ]);
    await cleanupJobInput(jobId).catch(() => {});
  }
}
