import fs from 'fs/promises';
import os from 'node:os';
import { pipeline, env as transformersEnv } from '@huggingface/transformers';
import wavefilePkg from 'wavefile';
import { env } from '../../config/env.js';
import { AppError } from '../../middleware/notFound.js';
import { logger } from '../../utils/logger.js';

const { WaveFile } = wavefilePkg;

const WHISPER_LANGUAGE_MAP = {
  en: 'english',
  hi: 'hindi',
};

const SAMPLE_RATE = 16000;
const VAD_FRAME_MS = 20;
const VAD_FRAME_SAMPLES = (SAMPLE_RATE * VAD_FRAME_MS) / 1000; // 320 samples
const MAX_WHISPER_CHUNK_SEC = 28.5;
const MIN_PAUSE_SPLIT_SEC = 22.0;
const SPEECH_BRIDGE_GAP_SEC = 2.2;
const CHUNK_PACK_MAX_GAP_SEC = 3.6;
const SPEECH_BOUNDARY_PAD_SEC = 0.25;
const SMART_SCREEN_ACTIVATION_SPEECH_SEC = 95;

let cachedPipelineEntry = null;

function round2(num) {
  return Math.round(num * 100) / 100;
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw new AppError('Clip generation was cancelled.', 499, 'JOB_CANCELLED');
  }
}

function isTinyWhisperModel(modelId = env.whisperModel) {
  return /\btiny\b/i.test(String(modelId || ''));
}

/**
 * Chooses target Whisper model for long videos (>= 10 min by default) while
 * keeping multilingual capabilities when Hindi transcription is required.
 */
export function resolveWhisperModel({
  language = 'en',
  sourceDurationSec = 0,
  audioDurationSec = 0,
  explicitModel = null,
} = {}) {
  if (explicitModel) return explicitModel;
  const effectiveDuration = Math.max(
    Number(sourceDurationSec) || 0,
    Number(audioDurationSec) || 0
  );
  const threshold = env.whisperLongVideoThresholdSeconds || 600;
  // Tiny Whisper models degrade non-English into English translation or repetition loops;
  // keep the base multilingual model for Hindi regardless of duration.
  if (
    language === 'en' &&
    effectiveDuration >= threshold &&
    env.whisperLongVideoModel
  ) {
    return env.whisperLongVideoModel;
  }
  if (language !== 'en' && String(env.whisperModel || '').endsWith('.en')) {
    return env.whisperModel.replace(/\.en$/i, '');
  }
  return env.whisperModel;
}

/**
 * Selects ONNX intra-op thread count and chunk worker concurrency tuned
 * from physical CPU topology benchmarks (2C/4T laptops thrash at threads=4).
 */
export function getOptimalWhisperThreads(modelId = env.whisperModel, chunkCount = 1) {
  if (env.whisperThreads > 0) {
    return env.whisperThreads;
  }
  const logicalCpus = Math.max(1, os.cpus()?.length || 2);
  if (logicalCpus <= 2) return 1;
  if (logicalCpus <= 4) {
    // Benchmarked on 2C/4T CPU: tiny=threads=2/conc=1 (0.32x RTF) vs base=threads=1/conc=2 (0.43x RTF)
    if (!isTinyWhisperModel(modelId) && chunkCount > 1 && env.whisperChunkConcurrency !== 1) {
      return 1;
    }
    return 2;
  }
  return Math.min(4, Math.max(2, Math.floor(logicalCpus / 2)));
}

/**
 * Resolves bounded chunk worker concurrency tuned per CPU + active Whisper model.
 */
export function getSafeChunkConcurrency(chunkCount, modelId = env.whisperModel) {
  if (chunkCount <= 1) return 1;
  if (env.whisperChunkConcurrency > 0) {
    return Math.min(chunkCount, Math.min(4, env.whisperChunkConcurrency));
  }
  const logicalCpus = Math.max(1, os.cpus()?.length || 2);
  if (logicalCpus < 4) return 1;
  if (logicalCpus < 8) {
    return isTinyWhisperModel(modelId) ? 1 : Math.min(2, chunkCount);
  }
  return Math.min(2, chunkCount);
}

/**
 * Lazily loads and caches the active local ONNX Whisper ASR pipeline, disposing any
 * previous distinct model session cleanly so RAM stays bounded on 8 GB systems.
 */
export async function getLocalWhisperPipeline(
  modelId = env.whisperModel,
  threadsOverride = null
) {
  const targetModel = modelId || env.whisperModel;
  const intraOpNumThreads =
    Number(threadsOverride) > 0
      ? Number(threadsOverride)
      : getOptimalWhisperThreads(targetModel, 2);
  const cacheKey = `${targetModel}::${intraOpNumThreads}`;

  if (cachedPipelineEntry && cachedPipelineEntry.key === cacheKey) {
    return cachedPipelineEntry.promise;
  }

  const prevEntry = cachedPipelineEntry;
  if (prevEntry?.promise) {
    prevEntry.promise
      .then((inst) => inst?.dispose?.())
      .catch(() => {});
  }

  transformersEnv.cacheDir = env.whisperCacheDir;
  transformersEnv.allowLocalModels = true;

  const loadPromise = pipeline('automatic-speech-recognition', targetModel, {
    dtype: 'q8',
    session_options: {
      intraOpNumThreads,
      interOpNumThreads: 1,
    },
  }).catch((err) => {
    if (cachedPipelineEntry?.key === cacheKey) {
      cachedPipelineEntry = null;
    }
    throw new AppError(
      `Failed to initialize local Whisper model "${targetModel}": ${err.message}`,
      503
    );
  });

  cachedPipelineEntry = { key: cacheKey, promise: loadPromise };
  return loadPromise;
}

/**
 * Preloads the Whisper ONNX pipeline in background so first generation request avoids cold load delay.
 */
export async function warmupLocalWhisper() {
  return getLocalWhisperPipeline(env.whisperModel);
}

/**
 * Fast-path parser for mono 16 kHz PCM16 WAV produced by extractAudioForTranscription.
 * Avoids synchronous WaveFile resampling/converting overhead (10-30s savings on longer audio).
 */
function tryFastDecodePcm16Mono16k(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 44) return null;
  if (
    buffer.toString('ascii', 0, 4) !== 'RIFF' ||
    buffer.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    return null;
  }

  let pos = 12;
  let audioFormat = null;
  let channels = null;
  let sampleRate = null;
  let bitsPerSample = null;
  let dataOffset = -1;
  let dataLen = 0;

  while (pos + 8 <= buffer.length) {
    const chunkId = buffer.toString('ascii', pos, pos + 4);
    const chunkSize = buffer.readUInt32LE(pos + 4);
    const bodyStart = pos + 8;

    if (chunkId === 'fmt ' && bodyStart + 16 <= buffer.length) {
      audioFormat = buffer.readUInt16LE(bodyStart);
      channels = buffer.readUInt16LE(bodyStart + 2);
      sampleRate = buffer.readUInt32LE(bodyStart + 4);
      bitsPerSample = buffer.readUInt16LE(bodyStart + 14);
    } else if (chunkId === 'data') {
      dataOffset = bodyStart;
      dataLen = Math.min(chunkSize, buffer.length - bodyStart);
      break;
    }

    pos = bodyStart + chunkSize + (chunkSize % 2);
  }

  if (
    audioFormat !== 1 ||
    channels !== 1 ||
    sampleRate !== 16000 ||
    bitsPerSample !== 16 ||
    dataOffset < 0
  ) {
    return null;
  }

  const sampleCount = Math.floor(dataLen / 2);
  const audioData = new Float32Array(sampleCount);
  const scale = 1 / 32768;
  for (let i = 0; i < sampleCount; i += 1) {
    audioData[i] = buffer.readInt16LE(dataOffset + i * 2) * scale;
  }
  return audioData;
}

/**
 * Decodes a WAV file into mono 16 kHz normalized Float32Array samples and duration.
 */
async function decodeWavToFloat32(wavPath) {
  const buffer = await fs.readFile(wavPath);
  const fastSamples = tryFastDecodePcm16Mono16k(buffer);
  if (fastSamples) {
    const duration = Math.round((fastSamples.length / 16000) * 100) / 100;
    return { audioData: fastSamples, duration };
  }

  const wav = new WaveFile(buffer);
  wav.toBitDepth('32f');
  wav.toSampleRate(16000);

  let audioData = wav.getSamples(false, Float32Array);

  // If multi-channel, average down to mono
  if (Array.isArray(audioData)) {
    if (audioData.length > 1) {
      const mono = new Float32Array(audioData[0].length);
      for (let i = 0; i < audioData[0].length; i += 1) {
        mono[i] = (audioData[0][i] + audioData[1][i]) / 2;
      }
      audioData = mono;
    } else {
      audioData = audioData[0] || new Float32Array(0);
    }
  }

  return {
    duration,
    audioData,
  };
}

/**
 * Parses the first 4 KB of a WAV file to fast-path stream 16 kHz mono PCM16 audio
 * from disk without reading a full 20-30 minute WAV into RAM.
 */
async function openStreamingPcm16Mono16kWav(wavPath) {
  const handle = await fs.open(wavPath, 'r');
  try {
    const headerBuf = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(headerBuf, 0, headerBuf.length, 0);
    if (bytesRead < 44) {
      await handle.close().catch(() => {});
      return null;
    }
    if (
      headerBuf.toString('ascii', 0, 4) !== 'RIFF' ||
      headerBuf.toString('ascii', 8, 12) !== 'WAVE'
    ) {
      await handle.close().catch(() => {});
      return null;
    }

    let pos = 12;
    let audioFormat = null;
    let channels = null;
    let sampleRate = null;
    let bitsPerSample = null;
    let dataOffset = -1;
    let dataLen = 0;

    while (pos + 8 <= bytesRead) {
      const chunkId = headerBuf.toString('ascii', pos, pos + 4);
      const chunkSize = headerBuf.readUInt32LE(pos + 4);
      const bodyStart = pos + 8;

      if (chunkId === 'fmt ' && bodyStart + 16 <= bytesRead) {
        audioFormat = headerBuf.readUInt16LE(bodyStart);
        channels = headerBuf.readUInt16LE(bodyStart + 2);
        sampleRate = headerBuf.readUInt32LE(bodyStart + 4);
        bitsPerSample = headerBuf.readUInt16LE(bodyStart + 14);
      } else if (chunkId === 'data') {
        dataOffset = bodyStart;
        dataLen = chunkSize;
        break;
      }

      pos = bodyStart + chunkSize + (chunkSize % 2);
    }

    if (
      audioFormat !== 1 ||
      channels !== 1 ||
      sampleRate !== SAMPLE_RATE ||
      bitsPerSample !== 16 ||
      dataOffset < 0
    ) {
      await handle.close().catch(() => {});
      return null;
    }

    const stat = await handle.stat();
    const availableDataBytes = Math.max(0, Math.min(dataLen, stat.size - dataOffset));
    const totalSamples = Math.floor(availableDataBytes / 2);
    const duration = round2(totalSamples / SAMPLE_RATE);

    return {
      handle,
      dataOffset,
      totalSamples,
      duration,
    };
  } catch (err) {
    await handle.close().catch(() => {});
    throw err;
  }
}

/**
 * Computes 20ms-frame envelope & RMS/peak stats by streaming ~1 MB blocks sequentially
 * so analyzing a 30-minute WAV keeps heap usage under a few megabytes.
 */
async function analyzeWavEnvelopeStreaming(handle, { dataOffset, totalSamples }, signal = null) {
  const numFrames = Math.floor(totalSamples / VAD_FRAME_SAMPLES);
  if (totalSamples <= 0 || numFrames === 0) {
    return { rmsLevel: 0, peakLevel: 0, meanFrameRms: 0, frameRms: new Float32Array(0) };
  }

  const frameRms = new Float32Array(numFrames);
  const blockFrames = 1600; // 1600 * 320 samples * 2 bytes = ~1.024 MB (~32s per disk read)
  const blockBytes = blockFrames * VAD_FRAME_SAMPLES * 2;
  const ioBuffer = Buffer.allocUnsafe(blockBytes);
  const scale = 1 / 32768;
  const samplesPerFrameMeasured = VAD_FRAME_SAMPLES / 4;

  let totalSumSq = 0;
  let totalCount = 0;
  let peak = 0;
  let sumFrameRms = 0;
  let frameIdx = 0;

  while (frameIdx < numFrames) {
    throwIfAborted(signal);
    const framesToRead = Math.min(blockFrames, numFrames - frameIdx);
    const bytesToRead = framesToRead * VAD_FRAME_SAMPLES * 2;
    const filePos = dataOffset + frameIdx * VAD_FRAME_SAMPLES * 2;

    let filled = 0;
    while (filled < bytesToRead) {
      const { bytesRead } = await handle.read(ioBuffer, filled, bytesToRead - filled, filePos + filled);
      if (bytesRead <= 0) break;
      filled += bytesRead;
    }
    const framesRead = Math.floor(filled / (VAD_FRAME_SAMPLES * 2));
    if (framesRead <= 0) break;

    for (let lf = 0; lf < framesRead; lf += 1) {
      let frameSumSq = 0;
      const byteBase = lf * VAD_FRAME_SAMPLES * 2;
      for (let j = 0; j < VAD_FRAME_SAMPLES; j += 4) {
        const s = ioBuffer.readInt16LE(byteBase + j * 2) * scale;
        const abs = s < 0 ? -s : s;
        if (abs > peak) peak = abs;
        frameSumSq += s * s;
      }
      const r = Math.sqrt(frameSumSq / samplesPerFrameMeasured);
      frameRms[frameIdx + lf] = r;
      sumFrameRms += r;
      totalSumSq += frameSumSq;
      totalCount += samplesPerFrameMeasured;
    }

    frameIdx += framesRead;
  }

  const rmsLevel = totalCount > 0 ? Math.round(Math.sqrt(totalSumSq / totalCount) * 10000) / 10000 : 0;
  const peakLevel = Math.round(peak * 10000) / 10000;
  const meanFrameRms = numFrames > 0 ? sumFrameRms / numFrames : 0;

  return { rmsLevel, peakLevel, meanFrameRms, frameRms };
}

/**
 * Reads only the bounded Float32 PCM slice for one VAD chunk (<= 28.5s / < 1.8 MB) from disk.
 */
async function readWavSampleSlice(handle, { dataOffset }, startSample, endSample) {
  const count = Math.max(0, endSample - startSample);
  if (count === 0) return new Float32Array(0);
  const byteOffset = dataOffset + startSample * 2;
  const byteLength = count * 2;
  const rawBuf = Buffer.allocUnsafe(byteLength);

  let filled = 0;
  while (filled < byteLength) {
    const { bytesRead } = await handle.read(rawBuf, filled, byteLength - filled, byteOffset + filled);
    if (bytesRead <= 0) break;
    filled += bytesRead;
  }

  const actualSamples = Math.floor(filled / 2);
  const out = new Float32Array(actualSamples);
  const scale = 1 / 32768;
  for (let i = 0; i < actualSamples; i += 1) {
    out[i] = rawBuf.readInt16LE(i * 2) * scale;
  }
  return out;
}

function cleanRecognizedText(raw = '') {
  return String(raw || '')
    .replace(/\[(?:blank_audio|silence|applause|music|laughter)\]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hasSpokenCharacters(text = '') {
  return /[\p{L}\p{N}]/u.test(text);
}

/**
 * Normalizes Whisper chunk timestamps into clean { start, end, text } segments.
 */
function normalizeChunks(chunks, chunkOffsetSec, chunkDurationSec, fallbackText) {
  const chunkEndSec = round2(chunkOffsetSec + chunkDurationSec);
  if (Array.isArray(chunks) && chunks.length > 0) {
    const cleaned = chunks
      .map((chunk) => {
        const rawStart = Number(chunk?.timestamp?.[0]);
        const rawEnd = Number(chunk?.timestamp?.[1]);
        const relStart = Number.isFinite(rawStart) ? Math.max(0, rawStart) : 0;
        const relEnd =
          Number.isFinite(rawEnd) && rawEnd > relStart
            ? Math.min(chunkDurationSec, rawEnd)
            : Math.min(chunkDurationSec, Math.max(relStart + 0.5, chunkDurationSec));
        const start = round2(chunkOffsetSec + relStart);
        const end = round2(Math.min(chunkEndSec, chunkOffsetSec + relEnd));
        const text = cleanRecognizedText(chunk?.text || '');
        return { start, end, text };
      })
      .filter((seg) => seg.end > seg.start && seg.text.length > 0 && hasSpokenCharacters(seg.text));

    if (cleaned.length > 0) {
      return cleaned;
    }
  }

  const trimmed = cleanRecognizedText(fallbackText || '');
  if (!trimmed || !hasSpokenCharacters(trimmed)) return [];

  return [
    {
      start: round2(chunkOffsetSec),
      end: round2(Math.max(chunkOffsetSec + 0.5, chunkEndSec)),
      text: trimmed,
    },
  ];
}

/**
 * Single O(N/4) 20ms-frame envelope pass computing track RMS, peak level,
 * and per-frame RMS energy for adaptive VAD and pause-aligned splitting.
 */
function analyzeAudioEnvelope(audioData) {
  const numFrames = Math.floor((audioData?.length || 0) / VAD_FRAME_SAMPLES);
  if (!audioData || audioData.length === 0 || numFrames === 0) {
    return { rmsLevel: 0, peakLevel: 0, meanFrameRms: 0, frameRms: new Float32Array(0) };
  }

  const frameRms = new Float32Array(numFrames);
  let totalSumSq = 0;
  let totalCount = 0;
  let peak = 0;
  let sumFrameRms = 0;
  const samplesPerFrameMeasured = VAD_FRAME_SAMPLES / 4;

  for (let f = 0; f < numFrames; f += 1) {
    let frameSumSq = 0;
    const base = f * VAD_FRAME_SAMPLES;
    for (let j = 0; j < VAD_FRAME_SAMPLES; j += 4) {
      const s = audioData[base + j];
      const abs = s < 0 ? -s : s;
      if (abs > peak) peak = abs;
      frameSumSq += s * s;
    }
    const r = Math.sqrt(frameSumSq / samplesPerFrameMeasured);
    frameRms[f] = r;
    sumFrameRms += r;
    totalSumSq += frameSumSq;
    totalCount += samplesPerFrameMeasured;
  }

  const rmsLevel = totalCount > 0 ? Math.round(Math.sqrt(totalSumSq / totalCount) * 10000) / 10000 : 0;
  const peakLevel = Math.round(peak * 10000) / 10000;
  const meanFrameRms = sumFrameRms / numFrames;

  return { rmsLevel, peakLevel, meanFrameRms, frameRms };
}

/**
 * Detects active speech spans via energy VAD, bridges pauses <= 2.2s so Whisper's
 * 30s encoder isn't fragmented, and splits longer spans at lowest-energy pauses <= 28.5s.
 */
export function detectSpeechChunks(audioDataOrInfo, envelope = null) {
  const totalSamples =
    typeof audioDataOrInfo?.totalSamples === 'number'
      ? audioDataOrInfo.totalSamples
      : audioDataOrInfo?.length || 0;
  const envData =
    envelope ||
    (audioDataOrInfo instanceof Float32Array
      ? analyzeAudioEnvelope(audioDataOrInfo)
      : { rmsLevel: 0, peakLevel: 0, meanFrameRms: 0, frameRms: new Float32Array(0) });
  const { frameRms, meanFrameRms, rmsLevel, peakLevel } = envData;
  const numFrames = frameRms.length;

  if (totalSamples === 0 || numFrames === 0) {
    return { chunks: [], speechDurationSec: 0, skippedSilenceSec: 0, envelope: envData };
  }

  // Adaptive energy floor preserves soft narration while dropping true silence/room noise
  const speechThreshold = Math.max(0.006, Math.min(0.03, meanFrameRms * 0.18));
  const maxBridgeFrames = Math.round((SPEECH_BRIDGE_GAP_SEC * 1000) / VAD_FRAME_MS);
  const padSamples = Math.round(SPEECH_BOUNDARY_PAD_SEC * SAMPLE_RATE);

  const mergedSpans = [];
  let inSpeech = false;
  let spanStartFrame = 0;
  let lastActiveFrame = 0;

  for (let f = 0; f < numFrames; f += 1) {
    if (frameRms[f] >= speechThreshold) {
      if (!inSpeech) {
        inSpeech = true;
        spanStartFrame = f;
      }
      lastActiveFrame = f;
    } else if (inSpeech && f - lastActiveFrame > maxBridgeFrames) {
      mergedSpans.push([
        Math.max(0, spanStartFrame * VAD_FRAME_SAMPLES - padSamples),
        Math.min(totalSamples, (lastActiveFrame + 1) * VAD_FRAME_SAMPLES + padSamples),
      ]);
      inSpeech = false;
    }
  }

  if (inSpeech) {
    mergedSpans.push([
      Math.max(0, spanStartFrame * VAD_FRAME_SAMPLES - padSamples),
      Math.min(totalSamples, (lastActiveFrame + 1) * VAD_FRAME_SAMPLES + padSamples),
    ]);
  }

  // Fallback for quiet but non-silent tracks where adaptive threshold filtered everything
  if (mergedSpans.length === 0 && (rmsLevel >= 0.0005 || peakLevel >= 0.002)) {
    mergedSpans.push([0, totalSamples]);
  }

  // Merge adjacent padded spans that now overlap
  const coalesced = [];
  for (const span of mergedSpans) {
    const prev = coalesced[coalesced.length - 1];
    if (prev && span[0] <= prev[1] + padSamples) {
      prev[1] = Math.max(prev[1], span[1]);
    } else {
      coalesced.push([span[0], span[1]]);
    }
  }

  // Split any speech span > 28.5s at its lowest-energy frame in [22s..28.5s]
  const maxChunkSamples = Math.round(MAX_WHISPER_CHUNK_SEC * SAMPLE_RATE);
  const minSplitSamples = Math.round(MIN_PAUSE_SPLIT_SEC * SAMPLE_RATE);
  const minTailSamples = Math.round(0.35 * SAMPLE_RATE);
  const chunks = [];

  for (const [spanStart, spanEnd] of coalesced) {
    let cursor = spanStart;
    while (spanEnd - cursor > maxChunkSamples) {
      const searchStartF = Math.min(
        numFrames - 1,
        Math.floor((cursor + minSplitSamples) / VAD_FRAME_SAMPLES)
      );
      const searchEndF = Math.min(
        numFrames - 1,
        Math.floor((cursor + maxChunkSamples) / VAD_FRAME_SAMPLES)
      );
      let bestFrame = searchEndF;
      let minEnergy = Infinity;
      for (let f = searchStartF; f <= searchEndF; f += 1) {
        if (frameRms[f] < minEnergy) {
          minEnergy = frameRms[f];
          bestFrame = f;
        }
      }
      let splitSample = Math.min(spanEnd, (bestFrame + 1) * VAD_FRAME_SAMPLES);
      if (splitSample <= cursor + minTailSamples) {
        splitSample = Math.min(spanEnd, cursor + maxChunkSamples);
      }
      chunks.push([cursor, splitSample]);
      cursor = splitSample;
    }
    if (spanEnd - cursor >= minTailSamples) {
      chunks.push([cursor, spanEnd]);
    }
  }

  // Pack consecutive speech chunks separated by short pauses <= 3.6s up to 28.5s
  // so Whisper's fixed 30s Mel encoder runs fewer, fuller windows without skipping real speech.
  const maxPackGapSamples = Math.round(CHUNK_PACK_MAX_GAP_SEC * SAMPLE_RATE);
  const packedChunks = [];
  for (const seg of chunks) {
    const prev = packedChunks[packedChunks.length - 1];
    if (
      prev &&
      seg[0] - prev[1] <= maxPackGapSamples &&
      seg[1] - prev[0] <= maxChunkSamples
    ) {
      prev[1] = seg[1];
    } else {
      packedChunks.push([seg[0], seg[1]]);
    }
  }

  // Score each chunk acoustically (speech frame density + energy modulation contrast)
  const enrichedChunks = packedChunks.map(([startSample, endSample], index) => {
    const startF = Math.floor(startSample / VAD_FRAME_SAMPLES);
    const endF = Math.min(numFrames, Math.ceil(endSample / VAD_FRAME_SAMPLES));
    let activeF = 0;
    let sumRms = 0;
    let sumRmsSq = 0;
    const fCount = Math.max(1, endF - startF);

    for (let f = startF; f < endF; f += 1) {
      const r = frameRms[f];
      if (r >= speechThreshold) activeF += 1;
      sumRms += r;
      sumRmsSq += r * r;
    }

    const avgR = sumRms / fCount;
    const variance = Math.max(0, sumRmsSq / fCount - avgR * avgR);
    const stdDev = Math.sqrt(variance);
    const activeRatio = activeF / fCount;
    const acousticScore = activeRatio * 0.6 + Math.min(1, stdDev * 18) * 0.4;

    return {
      index,
      startSample,
      endSample,
      startSec: startSample / SAMPLE_RATE,
      endSec: endSample / SAMPLE_RATE,
      durationSec: (endSample - startSample) / SAMPLE_RATE,
      activeRatio,
      acousticScore,
    };
  });

  const speechDurationSec = round2(
    enrichedChunks.reduce((sum, c) => sum + c.durationSec, 0)
  );
  const totalSec = totalSamples / SAMPLE_RATE;
  const skippedSilenceSec = round2(Math.max(0, totalSec - speechDurationSec));

  return {
    chunks: enrichedChunks,
    speechDurationSec,
    skippedSilenceSec,
    envelope: envData,
  };
}

/**
 * Duration-aware screening for long videos: preserves full-timeline speech coverage
 * across beginning, middle, and end (never dropping real spoken sections via a short cap),
 * while trimming ultra-brief, low-speech acoustic noise slivers when ample speech exists.
 */
function selectDurationAwareSpeechChunks(
  chunks,
  totalSpeechSec,
  { aiSelectBestMoments = true, requestedClipCount = 1 } = {}
) {
  if (
    !aiSelectBestMoments ||
    requestedClipCount > 1 ||
    chunks.length <= 6 ||
    totalSpeechSec <= SMART_SCREEN_ACTIVATION_SPEECH_SEC
  ) {
    return { selectedChunks: chunks, durationAwarePruned: false };
  }

  // Keep every genuine spoken chunk across the full 20-30 min timeline;
  // Stage B filter drops brief/flat ambient noise slivers while keeping speech intact.
  const kept = chunks.filter(
    (chunk) =>
      chunk.activeRatio >= 0.14 ||
      chunk.durationSec >= 2.5 ||
      (chunk.acousticScore >= 0.22 && chunk.durationSec >= 1.1)
  );

  // Safety fallback: never prune down to empty/sparse if the track is uniformly quiet
  if (kept.length < Math.min(3, chunks.length)) {
    return { selectedChunks: chunks, durationAwarePruned: false };
  }

  return {
    selectedChunks: kept,
    durationAwarePruned: kept.length < chunks.length,
  };
}

export async function transcribeWithLocalWhisper(
  audioPath,
  {
    language = 'en',
    jobId = null,
    signal = null,
    aiSelectBestMoments = true,
    requestedClipCount = 1,
    clipDuration = 30,
    sourceDuration = 0,
    onSpeechDetection = null,
    onChunkProgress = null,
  } = {}
) {
  throwIfAborted(signal);
  const whisperLanguage = WHISPER_LANGUAGE_MAP[language];
  if (!whisperLanguage) {
    throw new AppError(
      `Unsupported ASR language "${language}" for Whisper provider.`,
      400
    );
  }

  const decodeStart = Date.now();
  const streamingWav = await openStreamingPcm16Mono16kWav(audioPath);
  let fallbackAudio = null;
  let totalSamples = 0;
  let duration = 0;
  let envelope = null;
  let audioPrepMs = 0;
  let vadStart = 0;

  try {
    if (streamingWav) {
      totalSamples = streamingWav.totalSamples;
      duration = streamingWav.duration;
      audioPrepMs = Math.max(0, Date.now() - decodeStart);
      throwIfAborted(signal);

      vadStart = Date.now();
      envelope = await analyzeWavEnvelopeStreaming(
        streamingWav.handle,
        streamingWav,
        signal
      );
    } else {
      const decoded = await decodeWavToFloat32(audioPath);
      fallbackAudio = decoded.audioData;
      totalSamples = fallbackAudio.length;
      duration = decoded.duration;
      audioPrepMs = Math.max(0, Date.now() - decodeStart);
      throwIfAborted(signal);

      vadStart = Date.now();
      envelope = analyzeAudioEnvelope(fallbackAudio);
    }

    const { rmsLevel, peakLevel } = envelope;

    if (totalSamples === 0 || duration <= 0) {
      const speechDetectionMs = Math.max(0, Date.now() - vadStart);
      logger.warn('Whisper received zero decoded audio samples', {
        jobId,
        language,
        audioDuration: duration,
        sampleCount: totalSamples,
      });
      return {
        duration: 0,
        text: '',
        segments: [],
        timings: {
          audioPrepMs,
          speechDetectionMs,
          whisperInferenceMs: 0,
          transcriptProcessingMs: 0,
          transcriptionTotalMs: audioPrepMs + speechDetectionMs,
          vadSpeechSec: 0,
          transcribedSec: 0,
          chunkCount: 0,
          skippedSilenceSec: 0,
          durationAwarePruned: false,
        },
      };
    }

    // Skip inference on true digital silence (< -66 dBFS) to avoid Whisper hallucinating filler tokens
    if (rmsLevel < 0.0005 && peakLevel < 0.002) {
      const speechDetectionMs = Math.max(0, Date.now() - vadStart);
      logger.info('Whisper skipped inference on silent audio track', {
        jobId,
        language,
        audioDuration: duration,
        sampleCount: totalSamples,
        rmsLevel,
        peakLevel,
        speechDetectionMs,
      });
      return {
        duration,
        text: '',
        segments: [],
        timings: {
          audioPrepMs,
          speechDetectionMs,
          whisperInferenceMs: 0,
          transcriptProcessingMs: 0,
          transcriptionTotalMs: audioPrepMs + speechDetectionMs,
          vadSpeechSec: 0,
          transcribedSec: 0,
          chunkCount: 0,
          skippedSilenceSec: round2(duration),
          durationAwarePruned: false,
        },
      };
    }

    const { chunks, speechDurationSec, skippedSilenceSec } = detectSpeechChunks(
      streamingWav ? { totalSamples } : fallbackAudio,
      envelope
    );
    const { selectedChunks, durationAwarePruned } = selectDurationAwareSpeechChunks(
      chunks,
      speechDurationSec,
      { aiSelectBestMoments, requestedClipCount, clipDuration }
    );
    const speechDetectionMs = Math.max(0, Date.now() - vadStart);
    throwIfAborted(signal);

    const targetModelId = resolveWhisperModel({
      language,
      sourceDurationSec: sourceDuration,
      audioDurationSec: duration,
    });
    const chunkConcurrency = getSafeChunkConcurrency(selectedChunks.length, targetModelId);
    const optimalThreads = getOptimalWhisperThreads(targetModelId, selectedChunks.length);
    const totalSelectedSec = selectedChunks.reduce((sum, c) => sum + c.durationSec, 0);

    if (typeof onSpeechDetection === 'function') {
      await Promise.resolve(
        onSpeechDetection({
          chunkCount: chunks.length,
          selectedChunkCount: selectedChunks.length,
          speechDurationSec,
          transcribedSec: round2(totalSelectedSec),
          skippedSilenceSec,
          totalDurationSec: duration,
          modelId: targetModelId,
        })
      ).catch(() => {});
    }
    throwIfAborted(signal);

    const transcriber = await getLocalWhisperPipeline(targetModelId, optimalThreads);
    throwIfAborted(signal);

    const inferenceStart = Date.now();
    const chunkResults = new Array(selectedChunks.length);
    const isEnglishOnlyModel = targetModelId.endsWith('.en');
    let cursor = 0;
    let completedChunks = 0;
    let transcribedSecDone = 0;

    async function runChunkWorker() {
      while (true) {
        throwIfAborted(signal);
        const idx = cursor;
        cursor += 1;
        if (idx >= selectedChunks.length) return;

        const chunk = selectedChunks[idx];
        const slice = streamingWav
          ? await readWavSampleSlice(
              streamingWav.handle,
              streamingWav,
              chunk.startSample,
              chunk.endSample
            )
          : fallbackAudio.subarray(chunk.startSample, chunk.endSample);

        const output = await transcriber(slice, {
          ...(isEnglishOnlyModel ? {} : { language: whisperLanguage, task: 'transcribe' }),
          return_timestamps: true,
          chunk_length_s: 30,
          stride_length_s: 0,
          num_beams: 1,
          condition_on_previous_text: false,
        });
        throwIfAborted(signal);
        chunkResults[idx] = { chunk, output };

        completedChunks += 1;
        transcribedSecDone += chunk.durationSec;
        if (typeof onChunkProgress === 'function') {
          await Promise.resolve(
            onChunkProgress({
              completedChunks,
              totalChunks: selectedChunks.length,
              transcribedSec: round2(transcribedSecDone),
              totalSpeechSec: round2(totalSelectedSec),
              timelinePositionSec: round2(chunk.endSec),
              totalDurationSec: duration,
            })
          ).catch(() => {});
        }
      }
    }

    await Promise.all(Array.from({ length: chunkConcurrency }, () => runChunkWorker()));
    const whisperInferenceMs = Math.max(0, Date.now() - inferenceStart);
    throwIfAborted(signal);

    const postStart = Date.now();
    const segments = [];
    for (const entry of chunkResults) {
      if (!entry) continue;
      const { chunk, output } = entry;
      const normalized = normalizeChunks(
        output?.chunks,
        chunk.startSec,
        chunk.durationSec,
        (output?.text || '').trim()
      );
      segments.push(...normalized);
    }
    segments.sort((a, b) => a.start - b.start);
    const joinedText = segments.map((s) => s.text).join(' ').trim();
    const transcriptProcessingMs = Math.max(0, Date.now() - postStart);

    const transcribedSec = round2(totalSelectedSec);
    const transcriptionTotalMs =
      audioPrepMs + speechDetectionMs + whisperInferenceMs + transcriptProcessingMs;

    logger.info('Whisper transcription diagnostics', {
      jobId,
      language,
      modelId: targetModelId,
      streamingDiskRead: Boolean(streamingWav),
      audioDuration: duration,
      sampleCount: totalSamples,
      rmsLevel,
      peakLevel,
      threads: optimalThreads,
      chunkConcurrency,
      chunkCount: selectedChunks.length,
      totalVadChunks: chunks.length,
      vadSpeechSec: speechDurationSec,
      transcribedSec,
      skippedSilenceSec,
      durationAwarePruned,
      audioPrepMs,
      speechDetectionMs,
      whisperInferenceMs,
      transcriptProcessingMs,
      transcriptionTotalMs,
      invokeDurationMs: whisperInferenceMs,
      segmentCount: segments.length,
      charCount: joinedText.length,
      firstTimestamp: segments[0]?.start ?? null,
      lastTimestamp: segments[segments.length - 1]?.end ?? null,
    });

    return {
      duration,
      text: joinedText,
      segments,
      timings: {
        modelId: targetModelId,
        threads: optimalThreads,
        chunkConcurrency,
        audioPrepMs,
        speechDetectionMs,
        whisperInferenceMs,
        transcriptProcessingMs,
        transcriptionTotalMs,
        vadSpeechSec: speechDurationSec,
        transcribedSec,
        chunkCount: selectedChunks.length,
        skippedSilenceSec,
        durationAwarePruned,
      },
    };
  } finally {
    await streamingWav?.handle?.close().catch(() => {});
  }
}
