import { env } from '../config/env.js';
import { AppError } from '../middleware/notFound.js';

const ALLOWED_YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
  'www.youtu.be',
]);

const YOUTUBE_VIDEO_ID_REGEX = /^[a-zA-Z0-9_-]{11}$/;
const WINDOWS_PATH_REGEX = /^[a-zA-Z]:[\\/]/;

/**
 * Validates a YouTube URL and safely extracts its 11-character video ID.
 * Recognizes watch?v=, youtu.be/, shorts/, embed/, and live/ formats.
 * Rejects local filesystem paths, non-YouTube domains, and missing/malformed IDs.
 */
export function validateAndParseYouTubeUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return {
      valid: false,
      error: 'youtubeUrl is required.',
    };
  }

  const trimmed = rawUrl.trim();

  if (
    WINDOWS_PATH_REGEX.test(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    /^file:\/\//i.test(trimmed)
  ) {
    return {
      valid: false,
      error: 'Local filesystem paths are not accepted. Enter a valid YouTube URL.',
    };
  }

  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return {
      valid: false,
      error: 'Malformed URL. Enter a valid YouTube link (e.g., https://youtube.com/watch?v=...).',
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      valid: false,
      error: 'Unsupported URL protocol. Only http and https YouTube URLs are allowed.',
    };
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_YOUTUBE_HOSTS.has(host)) {
    return {
      valid: false,
      error: 'Invalid domain. Please enter a youtube.com or youtu.be video link.',
    };
  }

  const pathSegments = parsed.pathname.split('/').filter(Boolean);
  let videoId = null;
  let urlFormat = null;

  if (host === 'youtu.be' || host === 'www.youtu.be') {
    videoId = pathSegments[0] || '';
    urlFormat = 'shortlink';
  } else if (pathSegments[0] === 'watch') {
    videoId = parsed.searchParams.get('v') || '';
    urlFormat = 'watch';
  } else if (
    pathSegments[0] === 'shorts' ||
    pathSegments[0] === 'embed' ||
    pathSegments[0] === 'live'
  ) {
    videoId = pathSegments[1] || '';
    urlFormat = pathSegments[0];
  } else {
    return {
      valid: false,
      error: 'Unsupported YouTube URL path. Use a /watch?v=, /shorts/, or youtu.be/ link.',
    };
  }

  if (!videoId) {
    return {
      valid: false,
      error: 'YouTube video ID is missing from the provided URL.',
    };
  }

  if (!YOUTUBE_VIDEO_ID_REGEX.test(videoId)) {
    return {
      valid: false,
      error: 'YouTube video ID is invalid or malformed (expected 11 characters).',
    };
  }

  return {
    valid: true,
    normalizedUrl: `https://www.youtube.com/watch?v=${videoId}`,
    sourceVideoId: videoId,
    urlFormat,
  };
}

/**
 * Validates a YouTube URL or throws an HTTP 400 AppError.
 */
export function assertValidYouTubeUrl(rawUrl) {
  const result = validateAndParseYouTubeUrl(rawUrl);
  if (!result.valid) {
    throw new AppError(result.error, 400);
  }
  return result;
}

/**
 * Validates that an acquired or probed source duration does not exceed
 * the configured MAX_SOURCE_DURATION_MINUTES limit without silently truncating.
 */
export function assertValidSourceDuration(
  durationSeconds,
  maxMinutes = env.resourceLimits.maxSourceDurationMinutes
) {
  const safeMaxMinutes =
    Number.isFinite(Number(maxMinutes)) && Number(maxMinutes) > 0
      ? Number(maxMinutes)
      : env.resourceLimits.maxSourceDurationMinutes || 30;
  const maxSeconds = safeMaxMinutes * 60;
  const actualDuration = Number(durationSeconds);

  if (!Number.isFinite(actualDuration) || actualDuration <= 0) {
    throw new AppError(
      'Source video contains invalid or missing duration metadata.',
      422,
      'INVALID_MEDIA'
    );
  }

  if (actualDuration > maxSeconds) {
    throw new AppError(
      `Source video duration (${Math.round(actualDuration)}s) exceeds the maximum allowed limit of ${safeMaxMinutes} minutes (${maxSeconds}s).`,
      422,
      'SOURCE_DURATION_EXCEEDED'
    );
  }

  return actualDuration;
}
