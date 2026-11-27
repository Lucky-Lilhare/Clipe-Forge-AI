import fs from 'fs/promises';
import path from 'path';
import { AppError } from '../middleware/notFound.js';

/**
 * Formats seconds into standard SRT timestamp `HH:MM:SS,mmm`.
 */
export function formatSrtTimestamp(seconds) {
  const safeMs = Math.max(0, Math.round((Number(seconds) || 0) * 1000));
  const hours = Math.floor(safeMs / 3600000);
  const mins = Math.floor((safeMs % 3600000) / 60000);
  const secs = Math.floor((safeMs % 60000) / 1000);
  const ms = safeMs % 1000;

  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(
    secs
  ).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

/**
 * Sanitizes caption text so SRT delimiters or blank lines cannot corrupt subtitle parsing,
 * while preserving Unicode (including Hindi Devanagari) and explicit `\n` line breaks.
 */
export function sanitizeSubtitleText(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/-->/g, '->')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
}

/**
 * Converts timed caption segments into a valid UTF-8 SRT string.
 */
export function generateSrtContent(captionSegments = []) {
  if (!Array.isArray(captionSegments) || captionSegments.length === 0) {
    throw new AppError('Cannot generate SRT subtitles from empty caption segments.', 400);
  }

  const blocks = [];
  let prevEnd = 0;

  for (let i = 0; i < captionSegments.length; i += 1) {
    const seg = captionSegments[i];
    const start = Number(seg?.start);
    const end = Number(seg?.end);
    const cleanText = sanitizeSubtitleText(seg?.text);

    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
      throw new AppError(
        `Invalid caption timestamp range at cue ${i + 1}: start=${seg?.start}, end=${seg?.end}`,
        400
      );
    }

    if (start + 0.001 < prevEnd) {
      throw new AppError(
        `Overlapping caption timestamps detected at cue ${i + 1}: ${start} < ${prevEnd}`,
        400
      );
    }

    if (!cleanText) {
      continue;
    }

    blocks.push(
      `${blocks.length + 1}\n${formatSrtTimestamp(start)} --> ${formatSrtTimestamp(
        end
      )}\n${cleanText}`
    );
    prevEnd = end;
  }

  if (blocks.length === 0) {
    throw new AppError('No valid non-empty caption cues were available for SRT output.', 400);
  }

  return `${blocks.join('\n\n')}\n`;
}

/**
 * Writes UTF-8 SRT subtitle content to a temporary file inside the job directory.
 */
export async function writeSubtitleFile(captionSegments, outputSrtPath) {
  if (!outputSrtPath) {
    throw new AppError('Subtitle output path is required.', 400);
  }

  const srtContent = generateSrtContent(captionSegments);
  await fs.mkdir(path.dirname(outputSrtPath), { recursive: true });
  await fs.writeFile(outputSrtPath, srtContent, { encoding: 'utf8' });

  return {
    subtitlePath: outputSrtPath,
    format: 'srt',
    cueCount: captionSegments.length,
  };
}
