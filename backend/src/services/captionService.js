import { resolveTranscriptionPlan } from './transcriptionService.js';
import {
  resolveCaptionStyle,
  toPublicCaptionStyle,
} from '../config/captionStyle.js';

/**
 * Configurable short-form caption segmentation limits.
 */
export const CAPTION_SEGMENTATION_CONFIG = {
  minDurationSeconds: 0.8,
  maxDurationSeconds: 3.5,
  minWordsPerCue: 2,
  maxWordsPerCue: 7,
  maxCharsPerLine: 26,
  maxLinesPerCue: 2,
};

function round2(num) {
  return Math.round(num * 100) / 100;
}

/**
 * Builds normalized caption pipeline configuration metadata for a clip job.
 */
export function buildCaptionPipelineConfig({
  enabled = true,
  language = 'en',
} = {}) {
  if (!enabled) {
    return {
      captions: false,
      captionLanguage: null,
      transcriptionPlan: null,
    };
  }

  const plan = resolveTranscriptionPlan(language || 'en');
  return {
    captions: true,
    captionLanguage: plan.captionLanguage,
    transcriptionPlan: plan,
  };
}

/**
 * Applies language-specific formatting rules without translating meaning.
 * - `en`: keeps English text
 * - `hi`: preserves Devanagari Hindi
 */
export function formatCaptionTextForLanguage(text, language = 'en') {
  const cleaned = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  return cleaned;
}

/**
 * Wraps a short phrase into at most 2 balanced lines suitable for 9:16 video captions.
 */
export function formatCueLines(
  words,
  maxCharsPerLine = CAPTION_SEGMENTATION_CONFIG.maxCharsPerLine,
  maxLines = CAPTION_SEGMENTATION_CONFIG.maxLinesPerCue
) {
  if (!Array.isArray(words) || words.length === 0) return '';
  const joined = words.join(' ');
  if (joined.length <= maxCharsPerLine || maxLines <= 1) {
    return joined;
  }

  // Find split index nearest the visual midpoint that keeps both lines balanced
  const mid = joined.length / 2;
  let bestSplit = -1;
  let bestDist = Infinity;
  let runningLen = 0;

  for (let i = 0; i < words.length - 1; i += 1) {
    runningLen += words[i].length + (i > 0 ? 1 : 0);
    const dist = Math.abs(runningLen - mid);
    if (dist < bestDist) {
      bestDist = dist;
      bestSplit = i + 1;
    }
  }

  if (bestSplit <= 0) return joined;

  const line1 = words.slice(0, bestSplit).join(' ');
  const line2 = words.slice(bestSplit).join(' ');
  return `${line1}\n${line2}`;
}

/**
 * Converts source-level or local transcript segments into clip-local timestamps
 * bounded within [0, clipDuration].
 */
export function convertTranscriptToClipTimeline({
  segments = [],
  highlightStart = 0,
  highlightEnd = null,
  clipDuration = 30,
  language = 'en',
  segmentsAreLocal = false,
}) {
  if (!Array.isArray(segments) || segments.length === 0) {
    return [];
  }

  const safeClipDuration = Math.max(0.5, Number(clipDuration) || 30);
  const offset = segmentsAreLocal ? 0 : Math.max(0, Number(highlightStart) || 0);
  const windowEnd = segmentsAreLocal
    ? safeClipDuration
    : Math.min(
        offset + safeClipDuration,
        Number.isFinite(Number(highlightEnd)) && Number(highlightEnd) > offset
          ? Number(highlightEnd)
          : offset + safeClipDuration
      );

  const normalized = [];

  for (const seg of segments) {
    const rawStart = Number(seg?.start);
    const rawEnd = Number(seg?.end);
    if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd) || rawEnd <= rawStart) {
      continue;
    }

    if (rawEnd <= offset || rawStart >= windowEnd) {
      continue;
    }

    const localStart = round2(Math.max(0, rawStart - offset));
    const localEnd = round2(Math.min(safeClipDuration, rawEnd - offset));
    const text = formatCaptionTextForLanguage(seg?.text, language);

    if (localEnd > localStart && text) {
      normalized.push({
        start: localStart,
        end: localEnd,
        text,
      });
    }
  }

  return normalized.sort((a, b) => a.start - b.start);
}

/**
 * Splits a single phrase into natural word chunks respecting sentence punctuation and maxWords.
 */
function splitTextIntoWordChunks(text, config = CAPTION_SEGMENTATION_CONFIG) {
  const tokens = text.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];

  const chunks = [];
  let current = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const word = tokens[i];
    current.push(word);

    const endsSentence = /[.!?।,;:]$/.test(word);
    const currentLen = current.join(' ').length;
    const remaining = tokens.length - (i + 1);

    const shouldFlushForPunctuation =
      endsSentence && current.length >= config.minWordsPerCue;
    const shouldFlushForSize =
      current.length >= config.maxWordsPerCue ||
      currentLen >= config.maxCharsPerLine * config.maxLinesPerCue;

    if (shouldFlushForPunctuation || shouldFlushForSize) {
      // Avoid stranding a single trailing word when possible
      if (remaining === 1 && current.length < config.maxWordsPerCue + 1) {
        continue;
      }
      chunks.push(current);
      current = [];
    }
  }

  if (current.length > 0) {
    if (
      chunks.length > 0 &&
      current.length < config.minWordsPerCue &&
      chunks[chunks.length - 1].length + current.length <= config.maxWordsPerCue + 1
    ) {
      chunks[chunks.length - 1].push(...current);
    } else {
      chunks.push(current);
    }
  }

  return chunks;
}

/**
 * Segments clip-local transcript cues into readable, non-overlapping short-form captions
 * honoring min/max duration and line-length bounds.
 */
export function segmentCaptionCues(
  localSegments = [],
  clipDuration = 30,
  config = CAPTION_SEGMENTATION_CONFIG
) {
  if (!Array.isArray(localSegments) || localSegments.length === 0) {
    return [];
  }

  const safeMaxEnd = Math.max(0.5, Number(clipDuration) || 30);
  const rawCues = [];

  for (const seg of localSegments) {
    const segStart = Math.max(0, Number(seg.start) || 0);
    const segEnd = Math.min(safeMaxEnd, Number(seg.end) || 0);
    const segDuration = segEnd - segStart;
    if (segDuration <= 0.05) continue;

    let wordChunks = splitTextIntoWordChunks(seg.text, config);
    if (wordChunks.length === 0) continue;

    // If a segment is longer than maxDurationSeconds even with few words, split evenly if possible
    if (
      wordChunks.length === 1 &&
      segDuration > config.maxDurationSeconds &&
      wordChunks[0].length >= 4
    ) {
      const splitCount = Math.min(
        Math.ceil(segDuration / config.maxDurationSeconds),
        Math.floor(wordChunks[0].length / 2)
      );
      if (splitCount > 1) {
        const allWords = wordChunks[0];
        const perChunk = Math.ceil(allWords.length / splitCount);
        wordChunks = [];
        for (let idx = 0; idx < allWords.length; idx += perChunk) {
          wordChunks.push(allWords.slice(idx, idx + perChunk));
        }
      }
    }

    // Also cap number of chunks so each chunk remains at least minDurationSeconds when feasible
    while (
      wordChunks.length > 1 &&
      segDuration / wordChunks.length < config.minDurationSeconds
    ) {
      const last = wordChunks.pop();
      wordChunks[wordChunks.length - 1].push(...last);
    }

    const totalWeight = wordChunks.reduce(
      (sum, words) => sum + words.join(' ').length,
      0
    );

    let cursor = segStart;
    for (let i = 0; i < wordChunks.length; i += 1) {
      const words = wordChunks[i];
      const weight = words.join(' ').length;
      const isLast = i === wordChunks.length - 1;
      const proportionalDur =
        totalWeight > 0 ? (segDuration * weight) / totalWeight : segDuration / wordChunks.length;

      let end = isLast
        ? segEnd
        : Math.min(segEnd, cursor + Math.min(config.maxDurationSeconds, proportionalDur));

      // Enforce max duration cap per chunk
      if (end - cursor > config.maxDurationSeconds) {
        end = cursor + config.maxDurationSeconds;
      }

      if (end > cursor + 0.05) {
        rawCues.push({
          start: round2(cursor),
          end: round2(end),
          text: formatCueLines(words, config.maxCharsPerLine, config.maxLinesPerCue),
        });
      }
      cursor = end;
    }
  }

  // Final pass: enforce minDuration where space allows and strictly eliminate overlaps
  const finalized = [];
  for (let i = 0; i < rawCues.length; i += 1) {
    const cue = rawCues[i];
    const prevEnd = finalized.length > 0 ? finalized[finalized.length - 1].end : 0;
    const nextStart = i + 1 < rawCues.length ? rawCues[i + 1].start : safeMaxEnd;

    let start = round2(Math.max(prevEnd, cue.start));
    let end = round2(Math.min(safeMaxEnd, Math.max(start, cue.end)));

    const maxAllowedEnd = Math.min(safeMaxEnd, nextStart);
    if (end - start < config.minDurationSeconds && maxAllowedEnd - start >= config.minDurationSeconds) {
      end = round2(Math.min(maxAllowedEnd, start + config.minDurationSeconds));
    }

    if (end - start > config.maxDurationSeconds) {
      end = round2(start + config.maxDurationSeconds);
    }

    if (end > start + 0.05 && cue.text) {
      finalized.push({
        start,
        end,
        text: cue.text,
      });
    }
  }

  return finalized;
}

/**
 * Full Step 7 caption preparation pipeline:
 * transcript segments -> clip-local timeline -> segmented readable cues + resolved style.
 */
export async function generateCaptions(
  transcriptInput,
  {
    enabled = true,
    language = 'en',
    highlightStart = 0,
    highlightEnd = null,
    clipDuration = 30,
    width = 1080,
    height = 1920,
    segmentsAreLocal = false,
  } = {}
) {
  if (!enabled) {
    return {
      captions: false,
      captionLanguage: null,
      captionCount: 0,
      captionSegments: [],
      captionStyle: null,
      styleConfig: null,
    };
  }

  const plan = resolveTranscriptionPlan(language || 'en');
  const styleConfig = resolveCaptionStyle({ width, height });
  const rawSegments = Array.isArray(transcriptInput)
    ? transcriptInput
    : Array.isArray(transcriptInput?.segments)
      ? transcriptInput.segments
      : [];

  const localSegments = convertTranscriptToClipTimeline({
    segments: rawSegments,
    highlightStart,
    highlightEnd,
    clipDuration,
    language: plan.captionLanguage,
    segmentsAreLocal,
  });

  const captionSegments = segmentCaptionCues(localSegments, clipDuration);

  return {
    captions: true,
    captionLanguage: plan.captionLanguage,
    captionCount: captionSegments.length,
    captionSegments,
    captionStyle: toPublicCaptionStyle(styleConfig),
    styleConfig,
  };
}
