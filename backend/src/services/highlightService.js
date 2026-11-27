import { AppError } from '../middleware/notFound.js';
import {
  ANSWER_SIGNAL_WORDS,
  FILLER_PHRASES,
  FILLER_WORDS,
  HIGHLIGHT_HOOK_PHRASES,
  HIGHLIGHT_HOOK_WORDS,
  HIGHLIGHT_SCORING_WEIGHTS,
  NUMERIC_FACT_REGEX,
  QUESTION_START_WORDS,
  STOPWORDS,
  TOPIC_TRANSITION_PHRASES,
} from '../config/highlightConfig.js';

const ALLOWED_CLIP_DURATIONS = new Set([30, 45, 60]);
const TERMINAL_PUNCTUATION_REGEX = /[.!?।]\s*$/;
const QUESTION_MARK_REGEX = /[?؟]/;
const ALL_HOOK_PHRASES = [
  ...HIGHLIGHT_HOOK_PHRASES.en,
  ...HIGHLIGHT_HOOK_PHRASES.hinglish,
  ...HIGHLIGHT_HOOK_PHRASES.hi,
];

function round2(num) {
  return Math.round(num * 100) / 100;
}

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

function tokenizeWords(text) {
  if (typeof text !== 'string') return [];
  return text
    .toLowerCase()
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N}\s']/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

function normalizeSegments(segments, sourceDuration) {
  if (!Array.isArray(segments)) return [];
  const normalized = [];
  for (const seg of segments) {
    const start = clamp(Number(seg?.start) || 0, 0, sourceDuration);
    const end = clamp(Number(seg?.end) || start, start, sourceDuration);
    const text = typeof seg?.text === 'string' ? seg.text.trim() : '';
    if (end > start && text.length > 0) {
      normalized.push({ start, end, text });
    }
  }
  normalized.sort((a, b) => a.start - b.start);
  return normalized;
}

/**
 * Precomputes per-segment lexical, filler, hook, punctuation, and boundary signals ONCE
 * so scoring dozens of overlapping windows avoids repeated NFC/regex/tokenization passes.
 */
function buildPreparedTranscript(normalizedSegments) {
  const count = normalizedSegments.length;
  const maxSegDuration = normalizedSegments.reduce(
    (maxD, seg) => Math.max(maxD, seg.end - seg.start),
    0
  );

  const segmentMeta = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const seg = normalizedSegments[i];
    const rawText = seg.text;
    const lower = rawText.toLowerCase();
    const tokens = tokenizeWords(lower);

    let fillerPhraseHits = 0;
    for (let f = 0; f < FILLER_PHRASES.length; f += 1) {
      if (lower.includes(FILLER_PHRASES[f])) {
        fillerPhraseHits += 1;
      }
    }

    const signals = detectHookSignals(rawText);
    const endsWithTerminal = TERMINAL_PUNCTUATION_REGEX.test(rawText);
    const endsWithQuestion = QUESTION_MARK_REGEX.test(rawText);
    const pauseBefore =
      i > 0 ? seg.start - normalizedSegments[i - 1].end : 0;

    segmentMeta[i] = {
      index: i,
      seg,
      tokens,
      fillerPhraseHits,
      signals,
      endsWithTerminal,
      endsWithQuestion,
      pauseBefore,
    };
  }

  return {
    segments: normalizedSegments,
    segmentMeta,
    maxSegDuration,
  };
}

/**
 * Finds the lowest segment index that could possibly overlap `winStart` using binary search
 * over start-sorted segments bounded by `maxSegDuration`.
 */
function findFirstPotentialOverlapIndex(segments, winStart, maxSegDuration) {
  const minStart = winStart - maxSegDuration;
  let lo = 0;
  let hi = segments.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (segments[mid].start < minStart) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/**
 * Lightweight deterministic hook & rhetorical cue detector supporting English,
 * Hinglish, and Hindi (Devanagari).
 */
export function detectHookSignals(
  text = '',
  { customPhrases = [], customWords = [] } = {}
) {
  const safeText = typeof text === 'string' ? text.trim().normalize('NFC') : '';
  if (!safeText) {
    return {
      hookPhraseHits: 0,
      hookWordHits: 0,
      hasQuestion: false,
      questionCount: 0,
      hasAnswerCue: false,
      numericFactHits: 0,
      transitionHits: 0,
      hookScore: 0,
    };
  }

  const lower = safeText.toLowerCase();
  const tokens = tokenizeWords(lower);
  const phraseBank =
    customPhrases.length > 0 ? [...ALL_HOOK_PHRASES, ...customPhrases] : ALL_HOOK_PHRASES;
  const wordBank =
    customWords.length > 0
      ? new Set([...HIGHLIGHT_HOOK_WORDS, ...customWords.map((w) => String(w).toLowerCase())])
      : HIGHLIGHT_HOOK_WORDS;

  let hookPhraseHits = 0;
  for (const phrase of phraseBank) {
    if (lower.includes(phrase)) {
      hookPhraseHits += 1;
    }
  }

  let hookWordHits = 0;
  let answerWordHits = 0;
  for (const token of tokens) {
    if (wordBank.has(token)) hookWordHits += 1;
    if (ANSWER_SIGNAL_WORDS.has(token)) answerWordHits += 1;
  }

  const questionMarks = (safeText.match(/[?؟]/g) || []).length;
  const startsWithQuestionWord =
    tokens.length > 0 && QUESTION_START_WORDS.has(tokens[0]);
  const hasQuestion = questionMarks > 0 || startsWithQuestionWord;
  const questionCount = Math.max(questionMarks, startsWithQuestionWord ? 1 : 0);

  NUMERIC_FACT_REGEX.lastIndex = 0;
  const numericMatches = safeText.match(NUMERIC_FACT_REGEX) || [];
  const numericFactHits = numericMatches.length;

  let transitionHits = 0;
  for (const phrase of TOPIC_TRANSITION_PHRASES) {
    if (lower.includes(phrase)) {
      transitionHits += 1;
    }
  }

  const hookWeight =
    hookPhraseHits * 2.2 +
    hookWordHits * 0.75 +
    questionCount * 1.1 +
    numericFactHits * 0.9 +
    transitionHits * 0.5;
  const hookScore = round2(1 - Math.exp(-hookWeight / 3.0));

  return {
    hookPhraseHits,
    hookWordHits,
    hasQuestion,
    questionCount,
    hasAnswerCue: answerWordHits > 0,
    numericFactHits,
    transitionHits,
    hookScore,
  };
}

/**
 * Generates deduplicated candidate windows [start, end] across the source duration.
 * Aligns with sliding steps, speech starts, speech ends, and topic-pause transitions,
 * while discarding mostly-silent windows when speech candidates exist.
 */
export function generateCandidateWindows(
  sourceDuration,
  requestedDuration,
  segments = [],
  stepSeconds = 3
) {
  const effectiveDuration = Math.min(requestedDuration, sourceDuration);
  if (sourceDuration <= effectiveDuration) {
    return [{ start: 0, end: round2(sourceDuration) }];
  }

  const normalized = normalizeSegments(segments, sourceDuration);
  const maxStart = sourceDuration - effectiveDuration;
  const candidateStarts = new Set();

  // 1. Sliding window grid across the entire video
  const safeStep = Math.max(1, Number(stepSeconds) || 3);
  for (let t = 0; t <= maxStart; t += safeStep) {
    candidateStarts.add(round2(t));
  }
  candidateStarts.add(round2(maxStart));

  // 2. Speech starts, post-pause topic transitions, and speech-end anchor windows
  for (let i = 0; i < normalized.length; i += 1) {
    const seg = normalized[i];
    candidateStarts.add(round2(clamp(seg.start, 0, maxStart)));

    const pauseBefore = i === 0 ? seg.start : seg.start - normalized[i - 1].end;
    if (pauseBefore >= 1.2) {
      candidateStarts.add(round2(clamp(seg.start, 0, maxStart)));
    }

    const endAnchored = clamp(seg.end - effectiveDuration, 0, maxStart);
    candidateStarts.add(round2(endAnchored));
  }

  // Merge ultra-close candidate starts (within 0.6s) while preserving 0 and maxStart
  const sortedStarts = Array.from(candidateStarts).sort((a, b) => a - b);
  const dedupedStarts = [];
  for (const s of sortedStarts) {
    const prev = dedupedStarts[dedupedStarts.length - 1];
    if (
      prev === undefined ||
      s === 0 ||
      Math.abs(s - maxStart) < 0.05 ||
      s - prev >= 0.6
    ) {
      dedupedStarts.push(s);
    }
  }

  const allWindows = dedupedStarts.map((start) => ({
    start,
    end: round2(Math.min(sourceDuration, start + effectiveDuration)),
  }));

  if (normalized.length === 0) {
    return allWindows;
  }

  // Avoid keeping mostly-silent candidate windows unless all candidates are quiet
  const maxSegDuration = normalized.reduce(
    (maxD, seg) => Math.max(maxD, seg.end - seg.start),
    0
  );
  const activeWindows = allWindows.filter((win) => {
    let spoken = 0;
    const startIdx = findFirstPotentialOverlapIndex(normalized, win.start, maxSegDuration);
    for (let i = startIdx; i < normalized.length; i += 1) {
      const seg = normalized[i];
      if (seg.start >= win.end) break;
      if (seg.end <= win.start) continue;
      spoken += Math.min(win.end, seg.end) - Math.max(win.start, seg.start);
    }
    return spoken / Math.max(0.5, win.end - win.start) >= 0.15;
  });

  return activeWindows.length > 0 ? activeWindows : allWindows;
}

function measureWindowSpeechAndGaps(overlapping, winStart, winEnd, winDuration) {
  let spokenSeconds = 0;
  let maxSilenceGap = Math.max(0, overlapping[0].clippedStart - winStart);
  let cursor = overlapping[0].clippedEnd;
  spokenSeconds += overlapping[0].clippedDuration;

  for (let i = 1; i < overlapping.length; i += 1) {
    const item = overlapping[i];
    if (item.clippedStart > cursor) {
      maxSilenceGap = Math.max(maxSilenceGap, item.clippedStart - cursor);
      spokenSeconds += item.clippedDuration;
      cursor = item.clippedEnd;
    } else if (item.clippedEnd > cursor) {
      spokenSeconds += item.clippedEnd - cursor;
      cursor = item.clippedEnd;
    }
  }

  maxSilenceGap = Math.max(maxSilenceGap, Math.max(0, winEnd - cursor));
  const speechRatio = clamp(spokenSeconds / winDuration, 0, 1);

  return { spokenSeconds, speechRatio, maxSilenceGap };
}

/**
 * Computes transparent, deterministic features and engagement score for a candidate window.
 * Accepts either normalized segment array or precomputed transcript metadata (`buildPreparedTranscript`).
 */
export function scoreCandidateWindow(window, segmentsOrPrepared, sourceDuration) {
  const prepared = Array.isArray(segmentsOrPrepared)
    ? buildPreparedTranscript(segmentsOrPrepared)
    : segmentsOrPrepared;
  const { segments: normalizedSegments, segmentMeta, maxSegDuration } = prepared;
  const { start: winStart, end: winEnd } = window;
  const winDuration = Math.max(0.5, winEnd - winStart);

  const overlapping = [];
  const startIdx = findFirstPotentialOverlapIndex(
    normalizedSegments,
    winStart,
    maxSegDuration
  );
  for (let i = startIdx; i < normalizedSegments.length; i += 1) {
    const seg = normalizedSegments[i];
    if (seg.start >= winEnd) break;
    if (seg.end <= winStart) continue;
    const clippedStart = Math.max(winStart, seg.start);
    const clippedEnd = Math.min(winEnd, seg.end);
    const segDuration = Math.max(0.01, seg.end - seg.start);
    const overlapRatio = clamp((clippedEnd - clippedStart) / segDuration, 0, 1);

    overlapping.push({
      meta: segmentMeta[i],
      original: seg,
      clippedStart,
      clippedEnd,
      clippedDuration: clippedEnd - clippedStart,
      overlapRatio,
    });
  }

  if (overlapping.length === 0) {
    const features = {
      speechDensity: 0,
      informationDensity: 0,
      keywordStrength: 0,
      hookStrength: 0,
      questionAnswerScore: 0,
      numericFactualScore: 0,
      topicTransitionScore: 0,
      beginningQuality: 0,
      endingQuality: 0,
      boundaryQuality: 0,
      silencePenalty: 0.35,
      repetitionPenalty: 0,
      fillerPenalty: 0,
      diversityBonus: 0,
    };

    return {
      start: winStart,
      end: winEnd,
      duration: round2(winDuration),
      score: 0,
      scorePercent: 0,
      speechRatio: 0,
      wordCount: 0,
      maxSilenceGap: round2(winDuration),
      features,
      breakdown: {
        speechDensity: 0,
        infoDensity: 0,
        keywordScore: 0,
        boundaryScore: 0,
        silencePenalty: 0.35,
        diversityBonus: 0,
      },
    };
  }

  const { speechRatio, maxSilenceGap } = measureWindowSpeechAndGaps(
    overlapping,
    winStart,
    winEnd,
    winDuration
  );

  // Extract lexical, filler, repetition, question/answer, and hook signals
  const allWords = [];
  const meaningfulWords = new Set();
  const seenBigrams = new Set();
  let duplicateBigrams = 0;
  let fillerWordHits = 0;
  let fillerPhraseHits = 0;
  let hookPhraseHits = 0;
  let openingHookHits = 0;
  let hookWordHits = 0;
  let questionSegments = 0;
  let answerSegments = 0;
  let numericFactHits = 0;
  let transitionHits = 0;
  let terminalSentenceCount = 0;

  for (const item of overlapping) {
    const { meta } = item;
    const tokens = meta.tokens;
    const keepCount = Math.max(1, Math.round(tokens.length * item.overlapRatio));
    const slicedTokens =
      item.clippedStart > item.original.start && item.clippedEnd === item.original.end
        ? tokens.slice(tokens.length - keepCount)
        : tokens.slice(0, keepCount);

    for (let i = 0; i < slicedTokens.length; i += 1) {
      const token = slicedTokens[i];
      allWords.push(token);
      if (token.length >= 4 && !STOPWORDS.has(token) && !FILLER_WORDS.has(token)) {
        meaningfulWords.add(token);
      }
      if (FILLER_WORDS.has(token)) {
        fillerWordHits += 1;
      }
      if (i > 0) {
        const bigram = `${slicedTokens[i - 1]} ${token}`;
        if (seenBigrams.has(bigram)) {
          duplicateBigrams += 1;
        } else {
          seenBigrams.add(bigram);
        }
      }
    }

    fillerPhraseHits += meta.fillerPhraseHits;

    const segSignals = meta.signals;
    hookPhraseHits += segSignals.hookPhraseHits * item.overlapRatio;
    hookWordHits += segSignals.hookWordHits;
    numericFactHits += segSignals.numericFactHits * item.overlapRatio;
    transitionHits += segSignals.transitionHits * item.overlapRatio;

    if (segSignals.hasQuestion) questionSegments += 1;
    if (segSignals.hasAnswerCue) answerSegments += 1;

    // Hooks appearing in the first 8 seconds make stronger short-form openings
    const relOffset = item.clippedStart - winStart;
    if (relOffset <= 8) {
      openingHookHits +=
        segSignals.hookPhraseHits * 1.5 +
        (segSignals.hasQuestion ? 1 : 0) +
        Math.min(2, segSignals.hookWordHits * 0.5) +
        (segSignals.numericFactHits > 0 ? 0.75 : 0);
    }

    if (meta.endsWithTerminal && item.original.end <= winEnd + 0.75) {
      terminalSentenceCount += 1;
    }
  }

  const wordCount = allWords.length;
  const wpm = (wordCount / winDuration) * 60;
  const wpmScore = clamp(wpm / 145, 0, 1);
  const speechDensity = clamp(0.65 * speechRatio + 0.35 * wpmScore, 0, 1);

  const uniqueMeaningfulRatio = clamp(
    meaningfulWords.size / Math.max(8, winDuration * 0.75),
    0,
    1
  );
  const ideaPacing = clamp(overlapping.length / Math.max(2, winDuration / 7), 0, 1);
  const informationDensity = clamp(
    0.65 * uniqueMeaningfulRatio + 0.35 * ideaPacing,
    0,
    1
  );

  // Hook & keyword strength
  const weightedKeywords =
    hookWordHits + hookPhraseHits * 2 + terminalSentenceCount * 0.25;
  const rawKeywordStrength = 1 - Math.exp(-weightedKeywords / 3.0);
  const keywordStrength = clamp(
    rawKeywordStrength * clamp(speechRatio * 1.4, 0.15, 1),
    0,
    1
  );

  const hookWeight =
    openingHookHits * 1.3 + hookPhraseHits * 1.8 + numericFactHits * 0.7 + questionSegments * 0.8;
  const hookStrength = clamp(
    (1 - Math.exp(-hookWeight / 2.8)) * clamp(speechRatio * 1.4, 0.15, 1),
    0,
    1
  );

  const questionAnswerScore = clamp(
    questionSegments > 0 && answerSegments > 0
      ? 1.0
      : questionSegments > 0
        ? 0.65
        : answerSegments > 0
          ? 0.35
          : 0,
    0,
    1
  );

  const numericFactualScore = clamp(1 - Math.exp(-numericFactHits / 1.5), 0, 1);

  // Pause-resume boundary near start indicates clean topic transition
  const pauseBeforeStart = overlapping[0].meta.pauseBefore;
  const pauseTransition = pauseBeforeStart >= 1.2 ? 0.5 : 0;
  const topicTransitionScore = clamp(
    pauseTransition + Math.min(0.6, transitionHits * 0.4),
    0,
    1
  );

  // Beginning and ending quality
  const firstItem = overlapping[0];
  const lastItem = overlapping[overlapping.length - 1];
  const firstCutThroughMiddle =
    firstItem.original.start < winStart - 1.2 &&
    firstItem.original.end > winStart + 1.2;
  const cleanStartGap = Math.abs(firstItem.original.start - winStart) <= 1.25;
  const rawStartBoundary = firstCutThroughMiddle ? 0.2 : cleanStartGap ? 1.0 : 0.7;
  const openingHookBoost = clamp(openingHookHits * 0.08, 0, 0.15);
  const beginningQuality = clamp(rawStartBoundary * 0.85 + openingHookBoost, 0, 1);

  const lastCutThroughMiddle =
    lastItem.original.end > winEnd + 1.2 &&
    lastItem.original.start < winEnd - 1.2;
  const endsWithConclusion =
    lastItem.meta.endsWithTerminal || lastItem.meta.endsWithQuestion;
  const cleanEndAlignment = Math.abs(lastItem.original.end - winEnd) <= 1.5;
  const endingQuality = lastCutThroughMiddle
    ? 0.25
    : cleanEndAlignment && endsWithConclusion
      ? 1.0
      : endsWithConclusion
        ? 0.85
        : 0.55;

  const boundaryQuality = clamp(0.5 * rawStartBoundary + 0.5 * endingQuality, 0, 1);

  // Penalties: dead-air silence, filler clutter, lexical repetition
  const gapRatio = clamp(Math.max(0, maxSilenceGap - 3) / (winDuration * 0.6), 0, 1);
  const lowSpeechPenalty = speechRatio < 0.35 ? (0.35 - speechRatio) * 0.7 : 0;
  const silencePenalty = clamp(gapRatio * 0.32 + lowSpeechPenalty, 0, 0.45);

  const fillerRate = (fillerWordHits + fillerPhraseHits * 2) / Math.max(6, wordCount);
  const fillerPenalty = clamp(fillerRate * 0.45, 0, 0.18);

  const uniqueRatio = wordCount >= 10 ? new Set(allWords).size / wordCount : 1;
  const bigramDupRatio = duplicateBigrams / Math.max(4, wordCount - 1);
  const lowVarietyPenalty = uniqueRatio < 0.5 ? (0.5 - uniqueRatio) * 0.35 : 0;
  const repetitionPenalty = clamp(lowVarietyPenalty + bigramDupRatio * 0.25, 0, 0.18);

  // Small middle-window balance
  const centerRatio = (winStart + winDuration / 2) / Math.max(1, sourceDuration);
  const diversityBonus = 0.03 * Math.sin(Math.PI * clamp(centerRatio, 0, 1));

  const w = HIGHLIGHT_SCORING_WEIGHTS;
  const weightedPositive =
    w.speechDensity * speechDensity +
    w.informationDensity * informationDensity +
    w.hookStrength * hookStrength +
    w.keywordStrength * keywordStrength +
    w.boundaryQuality * (0.5 * beginningQuality + 0.5 * endingQuality) +
    w.questionAnswerScore * questionAnswerScore +
    w.numericFactualScore * numericFactualScore +
    w.topicTransitionScore * topicTransitionScore;

  const rawScore =
    weightedPositive +
    diversityBonus -
    silencePenalty -
    fillerPenalty -
    repetitionPenalty;

  const score = round2(clamp(rawScore, 0, 1));

  const features = {
    speechDensity: round2(speechDensity),
    informationDensity: round2(informationDensity),
    keywordStrength: round2(keywordStrength),
    hookStrength: round2(hookStrength),
    questionAnswerScore: round2(questionAnswerScore),
    numericFactualScore: round2(numericFactualScore),
    topicTransitionScore: round2(topicTransitionScore),
    beginningQuality: round2(beginningQuality),
    endingQuality: round2(endingQuality),
    boundaryQuality: round2(boundaryQuality),
    silencePenalty: round2(silencePenalty),
    repetitionPenalty: round2(repetitionPenalty),
    fillerPenalty: round2(fillerPenalty),
    diversityBonus: round2(diversityBonus),
  };

  return {
    start: winStart,
    end: winEnd,
    duration: round2(winDuration),
    score,
    scorePercent: Math.round(score * 100),
    speechRatio: round2(speechRatio),
    wordCount,
    maxSilenceGap: round2(maxSilenceGap),
    features,
    // Preserve Step 6/11 breakdown keys for complete backward compatibility
    breakdown: {
      speechDensity: features.speechDensity,
      infoDensity: features.informationDensity,
      keywordScore: features.keywordStrength,
      boundaryScore: features.boundaryQuality,
      silencePenalty: features.silencePenalty,
      diversityBonus: features.diversityBonus,
    },
  };
}

/**
 * Computes normalized Intersection-over-Union (IoU) time overlap in [0, 1].
 */
export function computeTimeIoU(winA, winB) {
  if (!winA || !winB) return 0;
  const intersection = Math.max(0, Math.min(winA.end, winB.end) - Math.max(winA.start, winB.start));
  if (intersection <= 0) return 0;
  const union = Math.max(winA.end, winB.end) - Math.min(winA.start, winB.start);
  return union > 0 ? round2(intersection / union) : 0;
}

/**
 * Greedily selects diverse top-ranked candidates whose pairwise time IoU does not
 * exceed `maxIoU`. Candidate #1 (highest score) is always retained.
 * On longer videos (`spreadWindowSec > 0`), applies diminishing returns to crowded
 * local neighborhoods so multi-clip batches spread across strong moments video-wide
 * while keeping quality primary.
 */
export function filterDiverseCandidates(
  sortedCandidates,
  {
    maxCandidates = 5,
    maxIoU = 0.45,
    spreadWindowSec = 0,
    saturationPenalty = 0.045,
  } = {}
) {
  if (!Array.isArray(sortedCandidates) || sortedCandidates.length === 0) {
    return [];
  }

  if (!spreadWindowSec || spreadWindowSec <= 0 || maxCandidates <= 1) {
    const selected = [];
    for (const candidate of sortedCandidates) {
      if (selected.length >= maxCandidates) break;
      const tooSimilar = selected.some(
        (picked) => computeTimeIoU(picked, candidate) > maxIoU
      );
      if (!tooSimilar) {
        selected.push(candidate);
      }
    }
    return selected;
  }

  const selected = [];
  const usedIndices = new Set();
  const regionCounts = new Map();

  while (selected.length < maxCandidates) {
    let bestIdx = -1;
    let bestAdjustedScore = -Infinity;

    for (let i = 0; i < sortedCandidates.length; i += 1) {
      if (usedIndices.has(i)) continue;
      const cand = sortedCandidates[i];
      const tooSimilar = selected.some(
        (picked) => computeTimeIoU(picked, cand) > maxIoU
      );
      if (tooSimilar) continue;

      const mid = (cand.start + cand.end) / 2;
      const region = Math.floor(mid / spreadWindowSec);
      const countInRegion = regionCounts.get(region) || 0;
      const penalty = Math.min(0.18, countInRegion * saturationPenalty);
      const adjusted = (cand.score || 0) - penalty;

      if (
        bestIdx === -1 ||
        adjusted > bestAdjustedScore + 1e-9 ||
        (Math.abs(adjusted - bestAdjustedScore) <= 1e-9 &&
          (cand.score || 0) > (sortedCandidates[bestIdx].score || 0))
      ) {
        bestIdx = i;
        bestAdjustedScore = adjusted;
      }
    }

    if (bestIdx === -1) break;
    usedIndices.add(bestIdx);
    const chosen = sortedCandidates[bestIdx];
    selected.push(chosen);
    const chosenRegion = Math.floor(((chosen.start + chosen.end) / 2) / spreadWindowSec);
    regionCounts.set(chosenRegion, (regionCounts.get(chosenRegion) || 0) + 1);
  }

  return selected;
}

function getConfidenceLabel(confidenceNum) {
  if (confidenceNum >= 0.72) return 'high';
  if (confidenceNum >= 0.48) return 'medium';
  return 'low';
}

function buildSelectionReason(candidate, usedFallback, isShortSource) {
  if (usedFallback) {
    if (candidate.wordCount === 0) {
      return 'Fallback to opening segment because no speech transcript was available';
    }
    return 'Fallback to highest speech-density window due to sparse transcript coverage';
  }

  const f = candidate.features;
  const parts = [];

  if (f.hookStrength >= 0.45 && f.beginningQuality >= 0.75) {
    parts.push('strong opening hook');
  } else if (f.hookStrength >= 0.45 || f.keywordStrength >= 0.45) {
    parts.push('strong emphasis and hook signals');
  }

  if (f.questionAnswerScore >= 0.65) {
    parts.push('question-answer payoff');
  }
  if (f.numericFactualScore >= 0.45) {
    parts.push('concrete factual numbers');
  }
  if (f.informationDensity >= 0.5) {
    parts.push('high information density');
  }
  if (f.speechDensity >= 0.65) {
    parts.push('consistent speech density');
  }
  if (f.endingQuality >= 0.85 && f.boundaryQuality >= 0.7) {
    parts.push('complete sentence ending');
  } else if (f.boundaryQuality >= 0.75) {
    parts.push('clean sentence boundaries');
  }
  if (f.silencePenalty <= 0.05 && candidate.speechRatio >= 0.6) {
    parts.push('low silence');
  }
  if (isShortSource) {
    parts.push('full source duration used');
  }

  if (parts.length === 0) {
    return 'Balanced speech cadence and sentence structure across candidate windows.';
  }

  const topParts = parts.slice(0, 4);
  const joined = topParts.join(' + ');
  return `${joined.charAt(0).toUpperCase() + joined.slice(1)}.`;
}

/**
 * Generates, scores, ranks, and diversity-filters candidate clip windows.
 * Designed so future steps can attach optional AI/LLM re-ranking on `rankedCandidates`.
 */
export function rankCandidateWindows({
  segments = [],
  sourceDuration,
  duration = 30,
  stepSeconds = 3,
  maxCandidates = 5,
  maxIoU = 0.45,
  onTiming = null,
} = {}) {
  const requestedDuration = Number(duration);
  if (!ALLOWED_CLIP_DURATIONS.has(requestedDuration)) {
    throw new AppError('Highlight duration must be 30, 45, or 60 seconds.', 400);
  }

  const totalSourceDuration = Number(sourceDuration);
  if (!Number.isFinite(totalSourceDuration) || totalSourceDuration <= 0) {
    throw new AppError('sourceDuration must be a positive number.', 400);
  }

  const isShortSource = totalSourceDuration <= requestedDuration;
  const normalized = normalizeSegments(segments, totalSourceDuration);

  if (normalized.length === 0) {
    if (typeof onTiming === 'function') {
      onTiming({ highlightCandidateMs: 0, highlightRankingMs: 0 });
    }
    const end = round2(Math.min(requestedDuration, totalSourceDuration));
    const fallbackCandidate = {
      rank: 1,
      start: 0,
      end,
      duration: end,
      score: 0.25,
      scorePercent: 25,
      confidence: 0.2,
      confidenceLabel: 'low',
      usedFallback: true,
      reason: 'Fallback to opening segment because no speech transcript was available',
      features: {
        speechDensity: 0,
        informationDensity: 0,
        keywordStrength: 0,
        hookStrength: 0,
        questionAnswerScore: 0,
        numericFactualScore: 0,
        topicTransitionScore: 0,
        beginningQuality: 0,
        endingQuality: 0,
        boundaryQuality: 0,
        silencePenalty: 0,
        repetitionPenalty: 0,
        fillerPenalty: 0,
        diversityBonus: 0,
      },
      breakdown: {
        speechDensity: 0,
        infoDensity: 0,
        keywordScore: 0,
        boundaryScore: 0,
        silencePenalty: 0,
        diversityBonus: 0,
      },
    };
    return {
      isShortSource,
      usedFallback: true,
      fallbackReason: 'empty_transcript',
      candidatesEvaluated: 1,
      rankedCandidates: [fallbackCandidate],
      best: fallbackCandidate,
    };
  }

  const candStartMs = Date.now();
  const rawWindows = generateCandidateWindows(
    totalSourceDuration,
    requestedDuration,
    normalized,
    stepSeconds
  );
  const highlightCandidateMs = Math.max(0, Date.now() - candStartMs);

  const rankStartMs = Date.now();
  // Precompute token/hook/filler metadata ONCE for all segments before scoring windows
  const prepared = buildPreparedTranscript(normalized);
  const scored = rawWindows.map((win) =>
    scoreCandidateWindow(win, prepared, totalSourceDuration)
  );

  // Deterministic ranking: score desc, hookStrength desc, speechRatio desc, earliest start asc
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.features.hookStrength !== a.features.hookStrength) {
      return b.features.hookStrength - a.features.hookStrength;
    }
    if (b.speechRatio !== a.speechRatio) return b.speechRatio - a.speechRatio;
    return a.start - b.start;
  });

  const spreadWindowSec =
    totalSourceDuration >= 600 && maxCandidates > 1
      ? Math.max(180, totalSourceDuration / Math.max(6, Math.min(12, maxCandidates)))
      : 0;
  const diverse = filterDiverseCandidates(scored, {
    maxCandidates,
    maxIoU,
    spreadWindowSec,
  });
  const medianCandidate = scored[Math.floor(scored.length / 2)] || scored[0];
  const topBest = diverse[0];
  const isSparse = topBest.speechRatio < 0.12 && topBest.wordCount < 5;

  const rankedCandidates = diverse.map((cand, index) => {
    const usedFallback = index === 0 ? isSparse : cand.speechRatio < 0.12 && cand.wordCount < 5;
    const margin = Math.max(0, cand.score - medianCandidate.score);
    const rawConf = usedFallback
      ? 0.28
      : 0.45 + 0.35 * cand.score + 0.2 * clamp(margin * 3, 0, 1);
    const confidence = round2(clamp(rawConf, 0.2, 0.98));

    return {
      rank: index + 1,
      start: cand.start,
      end: cand.end,
      duration: cand.duration,
      score: usedFallback ? Math.max(0.25, cand.score) : cand.score,
      scorePercent: Math.round((usedFallback ? Math.max(0.25, cand.score) : cand.score) * 100),
      confidence,
      confidenceLabel: getConfidenceLabel(confidence),
      usedFallback,
      speechRatio: cand.speechRatio,
      wordCount: cand.wordCount,
      reason: buildSelectionReason(cand, usedFallback, isShortSource),
      features: cand.features,
      breakdown: cand.breakdown,
    };
  });
  const highlightRankingMs = Math.max(0, Date.now() - rankStartMs);

  if (typeof onTiming === 'function') {
    onTiming({ highlightCandidateMs, highlightRankingMs });
  }

  return {
    isShortSource,
    usedFallback: isSparse,
    fallbackReason: isSparse ? 'sparse_transcript' : null,
    candidatesEvaluated: scored.length,
    rankedCandidates,
    best: rankedCandidates[0],
  };
}

/**
 * Selects the strongest continuous highlight window of `duration` (30, 45, or 60s)
 * and returns both the top selection and diverse ranked candidate metadata.
 */
export function selectBestMoment(options = {}) {
  const ranked = rankCandidateWindows(options);
  const { best, rankedCandidates, candidatesEvaluated, usedFallback, fallbackReason } = ranked;

  return {
    start: best.start,
    end: best.end,
    duration: best.duration,
    score: best.score,
    scorePercent: best.scorePercent,
    confidence: best.confidence,
    confidenceLabel: best.confidenceLabel,
    usedFallback,
    fallbackReason,
    reason: best.reason,
    features: best.features,
    candidatesEvaluated,
    candidateCount: candidatesEvaluated,
    selectedCandidateIndex: 0,
    rankedCandidates: rankedCandidates.map((cand) => ({
      rank: cand.rank,
      start: cand.start,
      end: cand.end,
      duration: cand.duration,
      score: cand.score,
      scorePercent: cand.scorePercent,
      confidence: cand.confidence,
      confidenceLabel: cand.confidenceLabel,
      reason: cand.reason,
      features: cand.features,
    })),
    breakdown: best.breakdown,
  };
}

/**
 * Selects up to `clipCount` diverse, non-overlapping high-quality candidates
 * from a single transcript without fabricating duplicate or filler clips.
 */
export function selectTopMoments({
  segments = [],
  sourceDuration,
  duration = 30,
  clipCount = 1,
  minScoreThreshold = 0.34,
  stepSeconds = 3,
  maxIoU = clipCount > 1 ? 0.2 : 0.45,
  onTiming = null,
} = {}) {
  const requestedCount = Math.max(1, Number(clipCount) || 1);

  if (requestedCount === 1) {
    const single = selectBestMoment({
      segments,
      sourceDuration,
      duration,
      stepSeconds,
      maxIoU,
      onTiming,
    });
    return {
      requestedClipCount: 1,
      selectedCount: 1,
      usedFallback: single.usedFallback,
      fallbackReason: single.fallbackReason,
      availabilityNote: null,
      candidateCount: single.candidateCount,
      rankedCandidates: single.rankedCandidates,
      selectedCandidates: [
        {
          ...single,
          rank: 1,
          selectedCandidateIndex: 0,
        },
      ],
    };
  }

  const ranked = rankCandidateWindows({
    segments,
    sourceDuration,
    duration,
    stepSeconds,
    maxCandidates: Math.max(10, requestedCount),
    maxIoU,
    onTiming,
  });

  const mappedRanked = ranked.rankedCandidates.map((cand) => ({
    rank: cand.rank,
    start: cand.start,
    end: cand.end,
    duration: cand.duration,
    score: cand.score,
    scorePercent: cand.scorePercent,
    confidence: cand.confidence,
    confidenceLabel: cand.confidenceLabel,
    reason: cand.reason,
    features: cand.features,
    breakdown: cand.breakdown,
    speechRatio: cand.speechRatio,
    wordCount: cand.wordCount,
    usedFallback: cand.usedFallback,
  }));

  let chosen;
  if (ranked.isShortSource || ranked.fallbackReason === 'empty_transcript') {
    chosen = [mappedRanked[0]];
  } else {
    const qualified = mappedRanked.filter(
      (cand) =>
        !cand.usedFallback &&
        cand.score >= minScoreThreshold &&
        (cand.speechRatio === undefined || cand.speechRatio >= 0.15)
    );
    chosen =
      qualified.length > 0
        ? qualified.slice(0, requestedCount)
        : [mappedRanked[0]];
  }

  const selectedCandidates = chosen.map((cand, idx) => ({
    start: cand.start,
    end: cand.end,
    duration: cand.duration,
    score: cand.score,
    scorePercent: cand.scorePercent,
    confidence: cand.confidence,
    confidenceLabel: cand.confidenceLabel,
    usedFallback: ranked.isShortSource ? ranked.usedFallback : Boolean(cand.usedFallback),
    fallbackReason: ranked.fallbackReason,
    reason: cand.reason,
    features: cand.features,
    breakdown: cand.breakdown,
    candidateCount: ranked.candidatesEvaluated,
    candidatesEvaluated: ranked.candidatesEvaluated,
    selectedCandidateIndex: idx,
    rank: idx + 1,
  }));

  let availabilityNote = null;
  if (selectedCandidates.length < requestedCount) {
    availabilityNote = `Only ${selectedCandidates.length} of ${requestedCount} requested non-overlapping high-quality candidates were available for this source video.`;
  }

  return {
    requestedClipCount: requestedCount,
    selectedCount: selectedCandidates.length,
    usedFallback: ranked.usedFallback,
    fallbackReason: ranked.fallbackReason,
    availabilityNote,
    candidateCount: ranked.candidatesEvaluated,
    rankedCandidates: mappedRanked.map((c) => ({
      rank: c.rank,
      start: c.start,
      end: c.end,
      duration: c.duration,
      score: c.score,
      scorePercent: c.scorePercent,
      confidence: c.confidence,
      confidenceLabel: c.confidenceLabel,
      reason: c.reason,
      features: c.features,
    })),
    selectedCandidates,
  };
}
