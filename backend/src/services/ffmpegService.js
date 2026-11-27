import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegStatic from 'ffmpeg-static';
import ffprobeStatic from 'ffprobe-static';
import { env } from '../config/env.js';
import { AppError } from '../middleware/notFound.js';
import { normalizeFormatName, parseFps } from '../utils/videoUtils.js';
import { terminateProcessTree } from '../utils/fileUtils.js';
import { buildAssForceStyle } from '../config/captionStyle.js';

const execFileAsync = promisify(execFile);

let cachedDetection = null;
let cachedSubtitleFilterCheck = null;

async function verifyExecutable(binaryPath, args = ['-version']) {
  if (!binaryPath) return { ok: false, reason: 'Path is empty' };
  try {
    const { stdout } = await execFileAsync(binaryPath, args, { timeout: 5000 });
    const firstLine = (stdout || '').split(/\r?\n/)[0]?.trim() || 'Detected';
    return { ok: true, version: firstLine, path: binaryPath };
  } catch (err) {
    return { ok: false, reason: err?.message || 'Executable check failed', path: binaryPath };
  }
}

async function resolveBinary(configuredPath, systemCommand, staticFallbackPath) {
  // 1. Explicit env override takes precedence
  if (configuredPath) {
    if (!fs.existsSync(configuredPath)) {
      return {
        ok: false,
        source: 'env',
        path: configuredPath,
        reason: `Configured binary path does not exist: ${configuredPath}`,
      };
    }
    const check = await verifyExecutable(configuredPath);
    return { ...check, source: 'env' };
  }

  // 2. System PATH binary
  const systemCheck = await verifyExecutable(systemCommand);
  if (systemCheck.ok) {
    return { ...systemCheck, source: 'system' };
  }

  // 3. Bundled static binary fallback
  if (staticFallbackPath && fs.existsSync(staticFallbackPath)) {
    const staticCheck = await verifyExecutable(staticFallbackPath);
    if (staticCheck.ok) {
      return { ...staticCheck, source: 'static' };
    }
  }

  return {
    ok: false,
    source: 'none',
    path: null,
    reason: `${systemCommand} is not installed on PATH and no valid static binary was found.`,
  };
}

/**
 * Detects FFmpeg and FFprobe binaries and configures fluent-ffmpeg safely.
 */
export async function detectFfmpegCapabilities(forceRefresh = false) {
  if (cachedDetection && !forceRefresh) {
    return cachedDetection;
  }

  const [ffmpegStatus, ffprobeStatus] = await Promise.all([
    resolveBinary(env.ffmpegPath, 'ffmpeg', ffmpegStatic),
    resolveBinary(env.ffprobePath, 'ffprobe', ffprobeStatic?.path),
  ]);

  if (ffmpegStatus.ok && ffmpegStatus.path !== 'ffmpeg') {
    ffmpeg.setFfmpegPath(ffmpegStatus.path);
  }
  if (ffprobeStatus.ok && ffprobeStatus.path !== 'ffprobe') {
    ffmpeg.setFfprobePath(ffprobeStatus.path);
  }

  const ready = ffmpegStatus.ok && ffprobeStatus.ok;
  let configurationMessage = null;

  if (!ready) {
    const missing = [];
    if (!ffmpegStatus.ok) missing.push(`FFmpeg (${ffmpegStatus.reason})`);
    if (!ffprobeStatus.ok) missing.push(`FFprobe (${ffprobeStatus.reason})`);
    configurationMessage =
      `Video processing is unavailable: missing ${missing.join(' and ')}. ` +
      `Install FFmpeg/FFprobe on your system PATH or set FFMPEG_PATH and FFPROBE_PATH in backend/.env.`;
  }

  cachedDetection = {
    ready,
    ffmpeg: ffmpegStatus,
    ffprobe: ffprobeStatus,
    configurationMessage,
  };

  return cachedDetection;
}

/**
 * Ensures both FFmpeg and FFprobe are available before running a video job.
 */
export async function assertFfmpegReady() {
  const status = await detectFfmpegCapabilities();
  if (!status.ready) {
    throw new AppError(status.configurationMessage, 503);
  }
  return status;
}

/**
 * Extracts normalized metadata from a video file using FFprobe.
 */
export async function probeVideoMetadata(filePath) {
  await assertFfmpegReady();

  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(filePath, (err, metadata) => {
      if (err) {
        return reject(
          new AppError(`Failed to inspect video metadata: ${err.message}`, 422)
        );
      }

      const streams = Array.isArray(metadata?.streams) ? metadata.streams : [];
      const videoStream = streams.find((s) => s.codec_type === 'video');
      const audioStream = streams.find((s) => s.codec_type === 'audio');

      if (!videoStream) {
        return reject(
          new AppError('Input file does not contain a valid video stream.', 422)
        );
      }

      const rawDuration =
        Number(metadata?.format?.duration) || Number(videoStream.duration) || 0;
      const duration = Math.round(rawDuration * 100) / 100;
      const width = Number(videoStream.width) || 0;
      const height = Number(videoStream.height) || 0;
      const fps = parseFps(videoStream.avg_frame_rate || videoStream.r_frame_rate);
      const format = normalizeFormatName(metadata?.format?.format_name, 'mp4');
      const codec = videoStream.codec_name
        ? String(videoStream.codec_name).toLowerCase()
        : null;
      const audioCodec = audioStream?.codec_name
        ? String(audioStream.codec_name).toLowerCase()
        : null;
      const audioSampleRate = Number(audioStream?.sample_rate) || 0;
      const audioChannels = Number(audioStream?.channels) || 0;
      const rawAudioDur =
        Number(audioStream?.duration) || rawDuration || 0;
      const audioDuration = Math.round(rawAudioDur * 100) / 100;
      const fileSizeBytes = Number(metadata?.format?.size) || 0;

      return resolve({
        duration,
        width,
        height,
        fps,
        format,
        codec,
        hasAudio: Boolean(audioStream),
        audioCodec,
        audioSampleRate,
        audioChannels,
        audioDuration,
        fileSizeBytes,
      });
    });
  });
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw new AppError('Clip generation was cancelled.', 499, 'JOB_CANCELLED');
  }
}

function escapeFilterValue(value) {
  return String(value)
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'");
}

/**
 * Parses FFmpeg timemark strings ("HH:MM:SS.xx") into seconds.
 */
function parseTimemarkSeconds(timemark) {
  if (typeof timemark !== 'string') return 0;
  const parts = timemark.split(':').map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return 0;
  return parts[0] * 3600 + parts[1] * 60 + parts[2];
}

/**
 * Runs a configured fluent-ffmpeg command with cooperative AbortSignal cancellation
 * (killing the spawned child process cleanly without zombies) and optional throttled progress.
 */
function runFfmpegCommand(
  command,
  outputPath,
  {
    signal = null,
    errorPrefix = 'FFmpeg processing failed',
    targetDuration = 0,
    onPercent = null,
  } = {}
) {
  if (signal?.aborted) {
    return Promise.reject(
      new AppError('Clip generation was cancelled.', 499, 'JOB_CANCELLED')
    );
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let lastEmitAt = 0;
    let lastPct = -1;

    const cleanupSignal = () => {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      reject(err);
    };

    const succeed = () => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      resolve(outputPath);
    };

    const onAbort = () => {
      terminateProcessTree(command?.ffmpegProc, () => command.kill('SIGKILL'));
      fail(new AppError('Clip generation was cancelled.', 499, 'JOB_CANCELLED'));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    if (typeof onPercent === 'function' && targetDuration > 0) {
      command.on('progress', (prog) => {
        if (settled || signal?.aborted) return;
        const now = Date.now();
        if (now - lastEmitAt < 1200) return;
        const sec = parseTimemarkSeconds(prog?.timemark);
        const pct = Math.min(99, Math.max(0, Math.round((sec / targetDuration) * 100)));
        if (pct >= lastPct + 3) {
          lastEmitAt = now;
          lastPct = pct;
          onPercent(pct);
        }
      });
    }

    command
      .output(outputPath)
      .on('end', () => {
        if (signal?.aborted) {
          fail(new AppError('Clip generation was cancelled.', 499, 'JOB_CANCELLED'));
          return;
        }
        succeed();
      })
      .on('error', (err) => {
        if (signal?.aborted) {
          fail(new AppError('Clip generation was cancelled.', 499, 'JOB_CANCELLED'));
          return;
        }
        fail(new AppError(`${errorPrefix}: ${err.message}`, 500, 'FFMPEG_FAILED'));
      })
      .run();
  });
}

async function buildSubtitleFilterString(subtitleFilePath, style) {
  if (!fs.existsSync(subtitleFilePath)) {
    throw new AppError(`Subtitle file not found: ${subtitleFilePath}`, 404);
  }
  const filterCheck = await detectSubtitleFilterSupport();
  if (!filterCheck.available) {
    throw new AppError(filterCheck.reason, 500);
  }
  const escapedSubPath = escapeFilterValue(subtitleFilePath);
  const forceStyle = buildAssForceStyle(style).replace(/'/g, "\\'");
  return `subtitles='${escapedSubPath}':charenc=UTF-8:force_style='${forceStyle}'`;
}

/**
 * Executes a single-pass or video-only FFmpeg clip cut, optional crop/scale filter chain,
 * and optional libass subtitle burn with cooperative cancellation support.
 */
export async function createClip(
  inputPath,
  outputPath,
  startTime = 0,
  duration = 30,
  {
    videoFilter = null,
    hasAudio = true,
    subtitleFilePath = null,
    subtitleStyle = null,
    preset = env.ffmpegPreset || 'superfast',
    crf = subtitleFilePath ? 23 : 24,
    signal = null,
    onPercent = null,
  } = {}
) {
  throwIfAborted(signal);
  await assertFfmpegReady();
  throwIfAborted(signal);

  const safeStart = Math.max(0, Number(startTime) || 0);
  const safeDuration = Math.max(1, Number(duration) || 30);

  let combinedFilter = videoFilter ? String(videoFilter) : null;
  if (subtitleFilePath) {
    const subFilter = await buildSubtitleFilterString(subtitleFilePath, subtitleStyle);
    combinedFilter = combinedFilter ? `${combinedFilter},${subFilter}` : subFilter;
  }

  const command = ffmpeg(inputPath)
    .inputOptions([`-ss ${safeStart}`])
    .outputOptions([
      `-t ${safeDuration}`,
      '-c:v libx264',
      `-preset ${preset}`,
      `-crf ${crf}`,
      '-pix_fmt yuv420p',
      '-movflags +faststart',
    ]);

  if (combinedFilter) {
    command.videoFilters(combinedFilter);
  }

  if (hasAudio) {
    command.outputOptions(['-c:a aac', '-b:a 128k', '-ac 2']);
  } else {
    command.noAudio();
  }

  return runFfmpegCommand(command, outputPath, {
    signal,
    errorPrefix: 'FFmpeg processing failed',
    targetDuration: safeDuration,
    onPercent,
  });
}

/**
 * Extracts mono 16 kHz PCM WAV audio (full file or targeted [startTime, duration] slice)
 * for speech-to-text transcription.
 */
export async function extractAudioForTranscription(
  inputPath,
  outputWavPath,
  {
    sampleRate = 16000,
    channels = 1,
    startTime = null,
    duration = null,
    targetDuration = 0,
    onPercent = null,
    signal = null,
  } = {}
) {
  throwIfAborted(signal);
  await assertFfmpegReady();
  throwIfAborted(signal);

  const command = ffmpeg(inputPath).noVideo();
  if (Number.isFinite(Number(startTime)) && Number(startTime) > 0) {
    command.inputOptions([`-ss ${Number(startTime)}`]);
  }
  const outputOpts = [
    '-map 0:a:0',
    '-acodec pcm_s16le',
    `-ar ${Number(sampleRate) || 16000}`,
    `-ac ${Number(channels) || 1}`,
  ];
  const explicitDur = Number.isFinite(Number(duration)) && Number(duration) > 0 ? Number(duration) : 0;
  if (explicitDur > 0) {
    outputOpts.push(`-t ${explicitDur}`);
  }

  command.outputOptions(outputOpts).format('wav');

  await runFfmpegCommand(command, outputWavPath, {
    signal,
    errorPrefix: 'FFmpeg audio extraction failed',
    targetDuration: explicitDur || (Number.isFinite(Number(targetDuration)) ? Number(targetDuration) : 0),
    onPercent,
  });

  // Validate extracted WAV header & non-zero payload so silent/corrupt streams fail loudly
  let wavStat = null;
  try {
    wavStat = await fs.promises.stat(outputWavPath);
  } catch {
    throw new AppError('Extracted audio WAV file was not created.', 500, 'FFMPEG_EMPTY_AUDIO');
  }
  if (!wavStat || wavStat.size <= 44) {
    await fs.promises.rm(outputWavPath, { force: true }).catch(() => {});
    throw new AppError(
      'Extracted audio file contains no audio samples.',
      422,
      'FFMPEG_EMPTY_AUDIO'
    );
  }

  return outputWavPath;
}

/**
 * Detects whether the active FFmpeg binary supports the `subtitles` (libass) filter.
 */
export async function detectSubtitleFilterSupport(forceRefresh = false) {
  if (cachedSubtitleFilterCheck && !forceRefresh) {
    return cachedSubtitleFilterCheck;
  }

  const caps = await assertFfmpegReady();
  const ffmpegBinary = caps.ffmpeg.path;

  try {
    const { stdout } = await execFileAsync(ffmpegBinary, ['-hide_banner', '-filters'], {
      timeout: 5000,
    });
    const hasSubtitles = /\bsubtitles\s+V->V\b/.test(stdout || '');
    cachedSubtitleFilterCheck = hasSubtitles
      ? { available: true }
      : {
        available: false,
        reason:
          'Installed FFmpeg build does not include the libass `subtitles` filter required for burning captions.',
      };
    return cachedSubtitleFilterCheck;
  } catch (err) {
    cachedSubtitleFilterCheck = {
      available: false,
      reason: `Failed to inspect FFmpeg filters: ${err.message}`,
    };
    return cachedSubtitleFilterCheck;
  }
}

/**
 * Burns a UTF-8 SRT subtitle file into a video using FFmpeg's libass `subtitles` filter.
 */
export async function burnSubtitlesIntoVideo(
  inputVideoPath,
  subtitleFilePath,
  outputVideoPath,
  {
    style,
    width = 1080,
    height = 1920,
    hasAudio = true,
    preset = env.ffmpegPreset || 'superfast',
    signal = null,
  } = {}
) {
  throwIfAborted(signal);
  await assertFfmpegReady();
  throwIfAborted(signal);

  if (!fs.existsSync(inputVideoPath)) {
    throw new AppError(`Source clip for subtitle rendering not found: ${inputVideoPath}`, 404);
  }

  const subtitleFilter = await buildSubtitleFilterString(subtitleFilePath, style);

  const command = ffmpeg(inputVideoPath)
    .outputOptions([
      '-vf',
      subtitleFilter,
      '-c:v libx264',
      `-preset ${preset}`,
      '-crf 23',
      '-pix_fmt yuv420p',
      '-movflags +faststart',
    ]);

  if (hasAudio) {
    command.outputOptions(['-c:a copy']);
  } else {
    command.noAudio();
  }

  return runFfmpegCommand(command, outputVideoPath, {
    signal,
    errorPrefix: 'FFmpeg subtitle rendering failed',
  });
}

/**
 * Generates a compliant, non-copyrighted synthetic 16:9 sample MP4 with audio
 * for local development and testing when no custom developer sample is supplied.
 */
export async function generateDeveloperSampleVideo(outputPath, durationSeconds = 75) {
  await assertFfmpegReady();

  return new Promise((resolve, reject) => {
    ffmpeg()
      .input(`testsrc=size=1280x720:rate=24`)
      .inputFormat('lavfi')
      .input(`sine=frequency=440:sample_rate=44100`)
      .inputFormat('lavfi')
      .outputOptions([
        `-t ${durationSeconds}`,
        '-c:v libx264',
        '-preset ultrafast',
        '-crf 28',
        '-pix_fmt yuv420p',
        '-c:a aac',
        '-b:a 96k',
        '-movflags +faststart',
      ])
      .output(outputPath)
      .on('end', () => resolve(outputPath))
      .on('error', (err) => {
        reject(
          new AppError(`Failed to generate developer sample video: ${err.message}`, 500)
        );
      })
      .run();
  });
}
