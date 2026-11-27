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
 * Validates whether a string is a supported YouTube video/Shorts URL
 * and safely extracts its 11-character video ID.
 * Returns { valid: boolean, error?: string, sourceVideoId?: string }.
 */
export function validateYouTubeUrl(rawUrl) {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) {
    return {
      valid: false,
      error: 'Please paste a YouTube video link to generate Shorts.',
    };
  }

  if (
    WINDOWS_PATH_REGEX.test(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^file:\/\//i.test(trimmed)
  ) {
    return {
      valid: false,
      error: 'Local file paths are not supported. Paste a valid YouTube URL.',
    };
  }

  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return {
      valid: false,
      error: 'Enter a valid YouTube URL (e.g., https://youtube.com/watch?v=... or youtu.be/...).',
    };
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_YOUTUBE_HOSTS.has(host)) {
    return {
      valid: false,
      error: 'Please enter a valid youtube.com or youtu.be link.',
    };
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  let videoId = '';

  if (host === 'youtu.be' || host === 'www.youtu.be') {
    videoId = segments[0] || '';
  } else if (segments[0] === 'watch') {
    videoId = parsed.searchParams.get('v') || '';
  } else if (
    segments[0] === 'shorts' ||
    segments[0] === 'embed' ||
    segments[0] === 'live'
  ) {
    videoId = segments[1] || '';
  } else {
    return {
      valid: false,
      error: 'Use a YouTube video link (/watch?v=..., /shorts/..., or youtu.be/...).',
    };
  }

  if (!videoId) {
    return {
      valid: false,
      error: 'This YouTube link is missing a video ID.',
    };
  }

  if (!YOUTUBE_VIDEO_ID_REGEX.test(videoId)) {
    return {
      valid: false,
      error: 'The YouTube video ID looks invalid (expected 11 characters).',
    };
  }

  return {
    valid: true,
    sourceVideoId: videoId,
  };
}

const ALLOWED_UPLOAD_EXTENSIONS = ['.mp4', '.mov', '.webm'];
const DEFAULT_MAX_UPLOAD_BYTES = 250 * 1024 * 1024;

/**
 * Formats byte size into a readable KB/MB label.
 */
export function formatFileSize(bytes = 0) {
  const safe = Number(bytes) || 0;
  if (safe < 1024) return `${safe} B`;
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`;
  return `${(safe / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Validates a local video file selected for upload (.mp4, .mov, .webm).
 */
export function validateUploadFile(file, maxSizeBytes = DEFAULT_MAX_UPLOAD_BYTES) {
  if (!file) {
    return {
      valid: false,
      error: 'Please select a local video file (.mp4, .mov, or .webm).',
    };
  }

  const name = (file.name || '').toLowerCase();
  const hasAllowedExt = ALLOWED_UPLOAD_EXTENSIONS.some((ext) => name.endsWith(ext));

  if (!hasAllowedExt) {
    return {
      valid: false,
      error: 'Unsupported file format. Please choose a .mp4, .mov, or .webm video.',
    };
  }

  if (!file.size || file.size <= 0) {
    return {
      valid: false,
      error: 'Selected video file is empty.',
    };
  }

  if (file.size > maxSizeBytes) {
    const maxMb = Math.round(maxSizeBytes / (1024 * 1024));
    return {
      valid: false,
      error: `File exceeds the maximum allowed size of ${maxMb} MB.`,
    };
  }

  return { valid: true };
}
