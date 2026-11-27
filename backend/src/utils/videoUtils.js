import { AppError } from '../middleware/notFound.js';

const TARGET_DIMENSIONS = {
  '9:16': { width: 1080, height: 1920 },
  '16:9': { width: 1920, height: 1080 },
  '1:1': { width: 1080, height: 1080 },
};

/**
 * Rounds down a pixel value to the nearest even integer (required for yuv420p H.264).
 */
export function toEvenDimension(value) {
  const rounded = Math.floor(Number(value) || 0);
  return Math.max(2, rounded - (rounded % 2));
}

/**
 * Parses FFprobe frame-rate strings (e.g., "30000/1001", "30/1", "25") into a rounded number.
 */
export function parseFps(rateString) {
  if (!rateString || typeof rateString !== 'string') return 30;
  if (rateString.includes('/')) {
    const [numStr, denStr] = rateString.split('/');
    const num = Number(numStr);
    const den = Number(denStr);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return Math.round((num / den) * 100) / 100;
    }
    return 30;
  }
  const parsed = Number(rateString);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed * 100) / 100 : 30;
}

/**
 * Normalizes FFprobe format_name (e.g., "mov,mp4,m4a,3gp,3g2,mj2" -> "mp4").
 */
export function normalizeFormatName(formatName, fallback = 'mp4') {
  if (!formatName || typeof formatName !== 'string') return fallback;
  const parts = formatName.split(',').map((p) => p.trim().toLowerCase());
  if (parts.includes('mp4')) return 'mp4';
  if (parts.includes('webm')) return 'webm';
  if (parts.includes('mov')) return 'mov';
  return parts[0] || fallback;
}

/**
 * Computes safe clip start time and duration within the source video's length.
 */
export function resolveClipWindow(sourceDuration, requestedStart = 0, requestedDuration = 30) {
  const total = Number(sourceDuration);
  if (!Number.isFinite(total) || total <= 0) {
    throw new AppError('Source video duration is invalid or zero.', 400);
  }

  const safeStart = Math.max(0, Number(requestedStart) || 0);
  const clampedStart = safeStart >= total ? 0 : safeStart;
  const targetDuration = Math.max(1, Number(requestedDuration) || 30);
  const available = Math.max(1, total - clampedStart);
  const effectiveDuration = Math.min(targetDuration, available);

  return {
    startTime: Math.round(clampedStart * 100) / 100,
    duration: Math.round(effectiveDuration * 100) / 100,
  };
}

/**
 * Builds a distortion-free FFmpeg crop + scale filter chain for the target aspect ratio.
 * Supports 16:9 -> 9:16, 9:16 -> 9:16, 1:1 -> 9:16 (and 16:9 / 1:1 targets).
 * `focusX` (0..1, default 0.5) is reserved for future AI subject-tracking crop offsets.
 */
export function buildAspectConversionFilter({
  sourceWidth,
  sourceHeight,
  targetAspectRatio = '9:16',
  focusX = 0.5,
}) {
  const srcW = Number(sourceWidth);
  const srcH = Number(sourceHeight);
  if (!Number.isFinite(srcW) || !Number.isFinite(srcH) || srcW <= 0 || srcH <= 0) {
    throw new AppError('Invalid source video dimensions for aspect conversion.', 400);
  }

  const target = TARGET_DIMENSIONS[targetAspectRatio] || TARGET_DIMENSIONS['9:16'];
  const srcRatio = srcW / srcH;
  const dstRatio = target.width / target.height;

  let cropW = toEvenDimension(srcW);
  let cropH = toEvenDimension(srcH);
  let cropX = 0;
  let cropY = 0;

  if (Math.abs(srcRatio - dstRatio) > 0.01) {
    if (srcRatio > dstRatio) {
      // Source is wider than target (e.g., 16:9 -> 9:16 or 1:1 -> 9:16): crop horizontally
      cropH = toEvenDimension(srcH);
      cropW = Math.min(toEvenDimension(srcW), toEvenDimension(cropH * dstRatio));
      const maxOffsetX = Math.max(0, srcW - cropW);
      const clampedFocus = Math.min(1, Math.max(0, Number(focusX) || 0.5));
      cropX = Math.round(maxOffsetX * clampedFocus);
      cropY = 0;
    } else {
      // Source is taller than target (e.g., 9:16 -> 16:9 or 9:16 -> 1:1): crop vertically
      cropW = toEvenDimension(srcW);
      cropH = Math.min(toEvenDimension(srcH), toEvenDimension(cropW / dstRatio));
      cropX = 0;
      cropY = Math.round(Math.max(0, srcH - cropH) / 2);
    }
  }

  const filterChain = `crop=${cropW}:${cropH}:${cropX}:${cropY},scale=${target.width}:${target.height}:flags=bilinear,setsar=1`;

  return {
    filterChain,
    outputWidth: target.width,
    outputHeight: target.height,
    crop: { width: cropW, height: cropH, x: cropX, y: cropY },
  };
}
