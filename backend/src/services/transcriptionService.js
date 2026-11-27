import { env } from '../config/env.js';
import { AppError } from '../middleware/notFound.js';
import { fileExists } from '../utils/fileUtils.js';
import { transcribeWithLocalWhisper } from './providers/localWhisperProvider.js';

export const ALLOWED_CAPTION_LANGUAGES = ['en', 'hi'];

const CAPTION_LANGUAGE_ALIASES = {
  en: 'en',
  english: 'en',
  hi: 'hi',
  hindi: 'hi',
};

/**
 * Normalizes supported caption language variants (`en`, `english`, `hi`, `hindi`)
 * without silently falling back Hindi to `en`.
 */
export function normalizeCaptionLanguage(language) {
  if (typeof language !== 'string') return null;
  const normalized = language.trim().toLowerCase();
  return CAPTION_LANGUAGE_ALIASES[normalized] || null;
}

/**
 * Maps internal caption language identifiers to speech-recognition
 * and post-processing strategies.
 */
export const TRANSCRIPTION_STRATEGIES = {
  en: {
    captionLanguage: 'en',
    displayName: 'English',
    asrLanguageCode: 'en',
    stages: ['speech_recognition(en)'],
  },
  hi: {
    captionLanguage: 'hi',
    displayName: 'Hindi',
    asrLanguageCode: 'hi',
    stages: ['speech_recognition(hi)', 'devanagari_formatting'],
  },
};

const PROVIDERS = {
  'local-whisper': transcribeWithLocalWhisper,
};

/**
 * Resolves the transcription strategy for a validated caption language.
 */
export function resolveTranscriptionPlan(language = 'en') {
  const normalized = normalizeCaptionLanguage(language);
  const strategy = normalized ? TRANSCRIPTION_STRATEGIES[normalized] : null;
  if (!strategy) {
    throw new AppError(
      `Unsupported captionLanguage "${language}". Supported values: ${ALLOWED_CAPTION_LANGUAGES.join(', ')}.`,
      400
    );
  }
  return strategy;
}

/**
 * Runs speech-to-text on an extracted audio file using the configured provider,
 * returning structured timestamped segments in the requested caption language.
 */
export async function transcribeAudio(
  audioPath,
  {
    language = 'en',
    jobId = null,
    provider = env.transcriptionProvider,
    signal = null,
    aiSelectBestMoments = true,
    requestedClipCount = 1,
    clipDuration = 30,
    sourceDuration = 0,
    onSpeechDetection = null,
    onChunkProgress = null,
    onTimings = null,
  } = {}
) {
  if (signal?.aborted) {
    throw new AppError('Clip generation was cancelled.', 499, 'JOB_CANCELLED');
  }
  const plan = resolveTranscriptionPlan(language);

  if (!audioPath || !(await fileExists(audioPath))) {
    throw new AppError(
      `Transcription audio file not found${jobId ? ` for job ${jobId}` : ''}.`,
      404
    );
  }

  const providerFn = PROVIDERS[provider];
  if (!providerFn) {
    throw new AppError(
      `Unsupported transcription provider "${provider}". Available providers: ${Object.keys(
        PROVIDERS
      ).join(', ')}.`,
      500
    );
  }

  const totalStart = Date.now();
  const rawTranscript = await providerFn(audioPath, {
    language: plan.asrLanguageCode,
    jobId,
    signal,
    aiSelectBestMoments,
    requestedClipCount,
    clipDuration,
    sourceDuration,
    onSpeechDetection,
    onChunkProgress,
  });

  const providerTimings = rawTranscript.timings || {};
  const result = {
    language: plan.captionLanguage,
    asrLanguage: plan.asrLanguageCode,
    provider,
    duration: rawTranscript.duration,
    text: rawTranscript.text,
    segments: rawTranscript.segments,
  };

  const transcriptProcessingMs = providerTimings.transcriptProcessingMs || 0;
  const speechDetectionMs = providerTimings.speechDetectionMs || 0;
  const whisperInferenceMs = providerTimings.whisperInferenceMs || 0;
  const transcriptionTotalMs =
    providerTimings.transcriptionTotalMs ?? Math.max(0, Date.now() - totalStart);

  const combinedTimings = {
    audioPrepMs: providerTimings.audioPrepMs || 0,
    speechDetectionMs,
    whisperInferenceMs,
    transcriptProcessingMs,
    transcriptionTotalMs,
    vadSpeechSec: providerTimings.vadSpeechSec ?? rawTranscript.duration ?? 0,
    transcribedSec: providerTimings.transcribedSec ?? rawTranscript.duration ?? 0,
    chunkCount: providerTimings.chunkCount ?? 1,
    skippedSilenceSec: providerTimings.skippedSilenceSec ?? 0,
    durationAwarePruned: Boolean(providerTimings.durationAwarePruned),
    ...(providerTimings.modelId ? { modelId: providerTimings.modelId } : {}),
    ...(providerTimings.threads ? { threads: providerTimings.threads } : {}),
    ...(providerTimings.chunkConcurrency
      ? { chunkConcurrency: providerTimings.chunkConcurrency }
      : {}),
  };

  if (typeof onTimings === 'function') {
    onTimings(combinedTimings);
  }

  result.timings = combinedTimings;
  return result;
}
