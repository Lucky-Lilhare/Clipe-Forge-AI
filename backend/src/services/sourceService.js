import { env } from '../config/env.js';
import { AppError } from '../middleware/notFound.js';
import { assertSafeId } from '../utils/fileUtils.js';
import {
  assertValidSourceDuration,
  assertValidYouTubeUrl,
} from '../utils/sourceUrlUtils.js';
import { localFileProvider } from './providers/localFileProvider.js';
import { authorizedRemoteProvider } from './providers/authorizedRemoteProvider.js';
import { uploadFileProvider } from './providers/uploadFileProvider.js';
import { youtubeProvider } from './providers/youtubeProvider.js';

export { assertValidSourceDuration };

const SOURCE_PROVIDERS = {
  local: localFileProvider,
  youtube: youtubeProvider,
  authorized_remote: authorizedRemoteProvider,
  upload: uploadFileProvider,
};

/**
 * Resolves a video source provider by name.
 */
export function getSourceProvider(providerName = env.videoSourceProvider) {
  const normalized =
    typeof providerName === 'string' ? providerName.trim().toLowerCase() : '';
  const provider = SOURCE_PROVIDERS[normalized];

  if (!provider) {
    throw new AppError(
      `Unsupported VIDEO_SOURCE_PROVIDER "${providerName}". Supported providers: ${Object.keys(
        SOURCE_PROVIDERS
      ).join(', ')}.`,
      400
    );
  }

  return provider;
}

/**
 * Video Source Orchestrator (Steps 8–9)
 * -------------------------------------
 * Supports either:
 * 1. An uploaded video reference (`sourceId` / `uploadId`) via `uploadFileProvider`, OR
 * 2. A validated YouTube URL (`youtubeUrl`) via the configured `VIDEO_SOURCE_PROVIDER`.
 *
 * Returns the normalized source contract consumed by downstream services.
 */
export async function resolveVideoSource({
  youtubeUrl,
  sourceId,
  uploadId,
  inputDir,
  providerName = env.videoSourceProvider,
  providerOptions = {},
  signal = null,
} = {}) {
  const resolvedUploadId = sourceId || uploadId;

  if (resolvedUploadId) {
    assertSafeId(resolvedUploadId, 'sourceId');
    const uploadProvider = getSourceProvider('upload');
    const acquired = await uploadProvider.acquireSource({
      sourceId: resolvedUploadId,
      inputDir,
      signal,
      ...providerOptions,
    });

    return {
      sourceType: acquired.sourceType,
      sourceId: acquired.sourceId,
      sourceLabel: acquired.sourceLabel,
      sourceVideoId: null,
      referenceUrl: null,
      localPath: acquired.localPath,
      isTemporary: Boolean(acquired.isTemporary),
      duration: acquired.duration,
      width: acquired.width,
      height: acquired.height,
      fps: acquired.fps,
      format: acquired.format,
      hasAudio: Boolean(acquired.hasAudio),
      audioCodec: acquired.audioCodec || null,
      audioSampleRate: acquired.audioSampleRate || 0,
      audioChannels: acquired.audioChannels || 0,
      audioDuration: acquired.audioDuration || 0,
      cleanup: acquired.cleanup || (async () => { }),
    };
  }

  const parsedUrl = assertValidYouTubeUrl(youtubeUrl);
  const provider = getSourceProvider(providerName);

  const acquired = await provider.acquireSource({
    youtubeUrl: parsedUrl.normalizedUrl,
    sourceVideoId: parsedUrl.sourceVideoId,
    inputDir,
    signal,
    ...providerOptions,
  });

  return {
    sourceType: acquired.sourceType,
    sourceId: acquired.sourceId,
    sourceLabel: acquired.sourceLabel,
    sourceVideoId: parsedUrl.sourceVideoId,
    referenceUrl: parsedUrl.normalizedUrl,
    localPath: acquired.localPath,
    isTemporary: Boolean(acquired.isTemporary),
    duration: acquired.duration,
    width: acquired.width,
    height: acquired.height,
    fps: acquired.fps,
    format: acquired.format,
    hasAudio: Boolean(acquired.hasAudio),
    audioCodec: acquired.audioCodec || null,
    audioSampleRate: acquired.audioSampleRate || 0,
    audioChannels: acquired.audioChannels || 0,
    audioDuration: acquired.audioDuration || 0,
    cleanup: acquired.cleanup || (async () => { }),
  };
}

/**
 * Backwards-compatible alias for earlier steps.
 */
export const resolveAuthorizedVideoSource = resolveVideoSource;
