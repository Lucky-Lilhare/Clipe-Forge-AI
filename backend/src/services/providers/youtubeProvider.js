import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import fsSync from 'fs';
import fs from 'fs/promises';
import path from 'path';
import { env } from '../../config/env.js';
import { AppError } from '../../middleware/notFound.js';
import {
  assertSafeId,
  ensureTmpRoot,
  fileExists,
  terminateProcessTree,
} from '../../utils/fileUtils.js';
import {
  assertValidSourceDuration,
  assertValidYouTubeUrl,
} from '../../utils/sourceUrlUtils.js';
import { detectFfmpegCapabilities, probeVideoMetadata } from '../ffmpegService.js';
import { logger } from '../../utils/logger.js';

const execFileAsync = promisify(execFile);

const SUPPORTED_FFPROBE_FORMATS = new Set(['mp4', 'mov', 'webm', 'matroska']);
const FORMAT_SELECTOR =
  'bv*[ext=mp4][vcodec^=avc1][height<=1080]+ba[ext=m4a]/b[ext=mp4][height<=1080]/bv*[height<=1080]+ba/b';
const MAX_LOG_TAIL_CHARS = 32768;
const VERSION_PROBE_TIMEOUT_MS = 15000;
const METADATA_PROBE_TIMEOUT_MS = 20000;

function appendTail(existing, chunk, maxChars = MAX_LOG_TAIL_CHARS) {
  const combined = existing + String(chunk || '');
  return combined.length > maxChars ? combined.slice(-maxChars) : combined;
}

let cachedYtDlpCheck = null;
let cachedConfiguredPath = null;

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw new AppError('Clip generation was cancelled.', 499, 'JOB_CANCELLED');
  }
}

function stripOuterQuotes(rawPath) {
  const trimmed = String(rawPath || '').trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function getProjectLocalYtDlpCandidates(backendRoot = env.backendRoot) {
  if (!backendRoot) return [];
  const exeName = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
  const candidates = [
    path.join(backendRoot, 'bin', exeName),
    path.join(backendRoot, 'node_modules', 'yt-dlp-exec', 'bin', exeName),
    path.join(backendRoot, 'node_modules', 'youtube-dl-exec', 'bin', exeName),
  ];
  if (process.platform === 'win32') {
    candidates.push(path.join(backendRoot, 'node_modules', '.bin', 'yt-dlp.exe'));
  } else {
    candidates.push(path.join(backendRoot, 'node_modules', '.bin', 'yt-dlp'));
  }
  return candidates;
}

function isBatchScript(filePath) {
  return process.platform === 'win32' && /\.(cmd|bat)$/i.test(String(filePath || ''));
}

async function execBinary(binPath, args, { execFn = execFileAsync, timeout = VERSION_PROBE_TIMEOUT_MS } = {}) {
  if (isBatchScript(binPath)) {
    return execFn('cmd.exe', ['/c', binPath, ...args], { timeout, windowsHide: true });
  }
  return execFn(binPath, args, { timeout, windowsHide: true });
}

function spawnBinary(binPath, args) {
  if (isBatchScript(binPath)) {
    return spawn('cmd.exe', ['/c', binPath, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  }
  return spawn(binPath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

async function probeCandidateExecutable(binPath, sourceLabel, execFn) {
  try {
    const { stdout } = await execBinary(binPath, ['--version'], {
      execFn,
      timeout: VERSION_PROBE_TIMEOUT_MS,
    });
    const version = String(stdout || '').split(/\r?\n/)[0]?.trim();
    if (version) {
      return { ok: true, path: binPath, version, source: sourceLabel };
    }
  } catch {
    // Probe failed for this candidate
  }
  return null;
}

async function resolveSystemPathBinaries(execFn) {
  const lookupCmd = process.platform === 'win32' ? 'where.exe' : 'which';
  const candidates = [];
  try {
    const { stdout } = await execFn(lookupCmd, ['yt-dlp'], {
      timeout: 5000,
      windowsHide: true,
    });
    for (const line of String(stdout || '').split(/\r?\n/)) {
      const cleaned = line.trim();
      if (cleaned) candidates.push(cleaned);
    }
  } catch {
    // Fallback to bare PATH name if where/which didn't locate it
  }
  candidates.push('yt-dlp');
  return [...new Set(candidates)];
}

/**
 * Detects an available yt-dlp CLI binary for public non-DRM YouTube acquisition.
 * Resolution order:
 * 1. Explicit YT_DLP_PATH environment override
 * 2. Project-local executable (backend/bin or node_modules)
 * 3. System PATH lookup
 *
 * Only successful detections are cached so fixes/installs take effect without hanging failures.
 */
export async function detectYtDlpBinary(optionsOrForce = false) {
  const opts =
    typeof optionsOrForce === 'boolean'
      ? { forceRefresh: optionsOrForce }
      : optionsOrForce || {};

  const forceRefresh = Boolean(opts.forceRefresh);
  const useDefaultConfig =
    opts.configuredPath === undefined &&
    opts.backendRoot === undefined &&
    opts.execFn === undefined;

  const configuredPath = stripOuterQuotes(
    opts.configuredPath !== undefined ? opts.configuredPath : env.ytDlpPath
  );
  const backendRoot =
    opts.backendRoot !== undefined ? opts.backendRoot : env.backendRoot;
  const execFn = opts.execFn || execFileAsync;
  const existsFn = opts.existsFn || fsSync.existsSync;

  const canUseCache =
    useDefaultConfig &&
    opts.existsFn === undefined &&
    cachedYtDlpCheck?.ok &&
    cachedConfiguredPath === configuredPath &&
    !forceRefresh;

  if (canUseCache) {
    return cachedYtDlpCheck;
  }

  // 1. Explicit YT_DLP_PATH takes strict precedence
  if (configuredPath) {
    const resolvedExplicit = path.resolve(configuredPath);
    if (!existsFn(resolvedExplicit)) {
      if (useDefaultConfig) {
        cachedYtDlpCheck = null;
        cachedConfiguredPath = configuredPath;
      }
      return {
        ok: false,
        path: null,
        source: 'env',
        reason:
          'Configured YT_DLP_PATH binary does not exist. Verify YT_DLP_PATH in backend/.env or install yt-dlp on PATH.',
      };
    }
    const check = await probeCandidateExecutable(resolvedExplicit, 'env', execFn);
    if (check) {
      if (useDefaultConfig && opts.existsFn === undefined) {
        cachedYtDlpCheck = check;
        cachedConfiguredPath = configuredPath;
      }
      return check;
    }
    if (useDefaultConfig) {
      cachedYtDlpCheck = null;
      cachedConfiguredPath = configuredPath;
    }
    return {
      ok: false,
      path: null,
      source: 'env',
      reason:
        'Configured YT_DLP_PATH binary failed to execute. Verify yt-dlp works or fix YT_DLP_PATH in backend/.env.',
    };
  }

  // 2. Project-local executable lookup
  for (const localCandidate of getProjectLocalYtDlpCandidates(backendRoot)) {
    if (!existsFn(localCandidate)) continue;
    const check = await probeCandidateExecutable(localCandidate, 'local', execFn);
    if (check) {
      if (useDefaultConfig && opts.existsFn === undefined) {
        cachedYtDlpCheck = check;
        cachedConfiguredPath = configuredPath;
      }
      return check;
    }
  }

  // 3. System PATH lookup (preserving spaces in resolved Windows paths)
  const pathCandidates = await resolveSystemPathBinaries(execFn);
  for (const sysCandidate of pathCandidates) {
    const check = await probeCandidateExecutable(sysCandidate, 'system', execFn);
    if (check) {
      if (useDefaultConfig && opts.existsFn === undefined) {
        cachedYtDlpCheck = check;
        cachedConfiguredPath = configuredPath;
      }
      return check;
    }
  }

  if (useDefaultConfig) {
    cachedYtDlpCheck = null;
    cachedConfiguredPath = configuredPath;
  }

  return {
    ok: false,
    path: null,
    source: 'none',
    reason:
      'yt-dlp binary is not installed or not found on PATH. Install yt-dlp or set YT_DLP_PATH in backend/.env.',
  };
}

/**
 * Translates yt-dlp stderr into clear, safe user-facing errors without bypassing access controls
 * or leaking local filesystem paths.
 */
export function classifyYouTubeDownloadError(stderrText = '') {
  const lower = String(stderrText || '').toLowerCase();

  if (
    lower.includes('private video') ||
    lower.includes('members-only') ||
    lower.includes('join this channel') ||
    lower.includes('sign in to confirm your age') ||
    lower.includes('sign in to confirm you’re not a bot') ||
    lower.includes("sign in to confirm you're not a bot") ||
    lower.includes('authentication') ||
    lower.includes('drm') ||
    lower.includes('protected')
  ) {
    return new AppError(
      'This YouTube video is private, restricted, or requires authentication and cannot be downloaded automatically. Please upload the video file directly or use an accessible public YouTube video.',
      403,
      'YOUTUBE_ACCESS_RESTRICTED'
    );
  }

  if (
    lower.includes('video unavailable') ||
    lower.includes('this video is not available') ||
    lower.includes('does not exist') ||
    lower.includes('removed by the uploader') ||
    lower.includes('http error 404')
  ) {
    return new AppError(
      'This YouTube video is unavailable or removed.',
      404,
      'YOUTUBE_VIDEO_UNAVAILABLE'
    );
  }

  if (lower.includes('file is larger than max-filesize')) {
    return new AppError(
      `Source YouTube video exceeds the maximum ${env.youtubeMaxDownloadSizeMb || 1024} MB download limit.`,
      413,
      'PAYLOAD_TOO_LARGE'
    );
  }

  if (lower.includes('unsupported url') || lower.includes('is not a valid url')) {
    return new AppError(
      'Invalid or unsupported YouTube URL.',
      400,
      'INVALID_YOUTUBE_URL'
    );
  }

  return new AppError(
    'Failed to acquire video from YouTube. Ensure the URL points to an accessible public non-DRM video or upload the video file directly.',
    502,
    'YOUTUBE_ACQUISITION_FAILED'
  );
}

async function probeRemoteDurationSeconds(ytDlpBin, youtubeUrl, signal = null) {
  throwIfAborted(signal);
  try {
    const args = [
      '--no-playlist',
      '--no-warnings',
      '--no-cookies',
      '--no-call-home',
      '--skip-download',
      '--print',
      '%(duration)s',
      youtubeUrl,
    ];
    const { stdout } = await execBinary(ytDlpBin, args, {
      timeout: METADATA_PROBE_TIMEOUT_MS,
    });
    const raw = String(stdout || '').trim().split(/\r?\n/)[0]?.trim();
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

async function runYtDlpDownload({
  ytDlpBin,
  ffmpegDir,
  youtubeUrl,
  outputPath,
  signal = null,
  timeoutMs = env.youtubeDownloadTimeoutMs || 600000,
  maxFileSize = `${env.youtubeMaxDownloadSizeMb || 1024}M`,
}) {
  throwIfAborted(signal);

  const args = [
    '--no-playlist',
    '--no-warnings',
    '--no-cookies',
    '--no-call-home',
    '--restrict-filenames',
    '--max-filesize',
    maxFileSize,
    '-f',
    FORMAT_SELECTOR,
    '--merge-output-format',
    'mp4',
    ...(ffmpegDir ? ['--ffmpeg-location', ffmpegDir] : []),
    '--print',
    'after_move:__CLIPFORGE_TITLE__:%(title)s',
    '-o',
    outputPath,
    youtubeUrl,
  ];

  return new Promise((resolve, reject) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let timeoutHandle = null;

    const child = spawnBinary(ytDlpBin, args);

    const killChild = () => {
      terminateProcessTree(child);
    };

    const cleanup = () => {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const finishError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const finishSuccess = () => {
      if (settled) return;
      settled = true;
      cleanup();
      let title = null;
      for (const line of stdout.split(/\r?\n/)) {
        if (line.startsWith('__CLIPFORGE_TITLE__:')) {
          title = line.slice('__CLIPFORGE_TITLE__:'.length).trim() || null;
        }
      }
      resolve({ title, stdout, stderr });
    };

    const onAbort = () => {
      killChild();
      finishError(
        new AppError('Clip generation was cancelled.', 499, 'JOB_CANCELLED')
      );
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    if (timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        killChild();
        finishError(
          new AppError(
            'Timed out downloading source video from YouTube.',
            504,
            'YOUTUBE_DOWNLOAD_TIMEOUT'
          )
        );
      }, timeoutMs);
      timeoutHandle.unref?.();
    }

    child.stdout?.on('data', (chunk) => {
      stdout = appendTail(stdout, chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr = appendTail(stderr, chunk);
    });
    child.on('error', (err) => {
      finishError(
        new AppError(
          `Failed to invoke yt-dlp: ${err.message}`,
          503,
          'DEPENDENCY_UNAVAILABLE'
        )
      );
    });
    child.on('close', (code) => {
      if (signal?.aborted) {
        finishError(
          new AppError('Clip generation was cancelled.', 499, 'JOB_CANCELLED')
        );
        return;
      }
      if (code !== 0) {
        logger.error('yt-dlp download failed', {
         exitCode: code,
         stderr,
         stdout,
         youtubeUrl,
       });

      finishError(classifyYouTubeDownloadError(stderr || stdout));
      return;
}
      finishSuccess();
    });
  });
}

async function cleanupPartialFiles(baseOutputPath) {
  const dir = path.dirname(baseOutputPath);
  const base = path.basename(baseOutputPath, path.extname(baseOutputPath));
  try {
    const entries = await fs.readdir(dir);
    await Promise.all(
      entries
        .filter((name) => name.startsWith(base))
        .map((name) => fs.rm(path.join(dir, name), { force: true }).catch(() => {}))
    );
  } catch {
    // Ignore cleanup errors
  }
}

/**
 * YouTube Source Provider
 * -----------------------
 * Downloads public/authorized non-DRM YouTube videos cleanly into the job's isolated `inputDir`
 * via `yt-dlp` + bundled `ffmpeg`, verifies video + audio streams via FFprobe, logs structured
 * source diagnostics, and cleans up the downloaded source when the job finishes.
 * Never bypasses private, age-gated, authenticated, or DRM-protected access controls.
 */
export const youtubeProvider = {
  sourceType: 'youtube',

  validateUrl(youtubeUrl) {
    return assertValidYouTubeUrl(youtubeUrl);
  },

  async acquireSource({
    youtubeUrl,
    sourceVideoId = null,
    inputDir = null,
    signal = null,
    downloadFn = null,
  } = {}) {
    throwIfAborted(signal);
    const parsed = this.validateUrl(youtubeUrl);
    const resolvedVideoId = assertSafeId(
      sourceVideoId || parsed.sourceVideoId,
      'sourceVideoId'
    );

    const targetDir = inputDir
      ? path.resolve(inputDir)
      : path.join(await ensureTmpRoot(), `yt-${Date.now()}`);
    await fs.mkdir(targetDir, { recursive: true });

    const suffix = Math.random().toString(36).slice(2, 7);
    const outputPath = path.join(targetDir, `yt-${resolvedVideoId}-${suffix}.mp4`);

    let downloadedTitle = null;

    try {
      if (typeof downloadFn === 'function') {
        const customRes = await downloadFn({
          youtubeUrl: parsed.normalizedUrl,
          sourceVideoId: resolvedVideoId,
          outputPath,
          signal,
        });
        downloadedTitle = customRes?.title || null;
      } else {
        const ytDlp = await detectYtDlpBinary();
        if (!ytDlp.ok) {
          throw new AppError(ytDlp.reason, 503, 'DEPENDENCY_UNAVAILABLE');
        }
        const remoteDuration = await probeRemoteDurationSeconds(
          ytDlp.path,
          parsed.normalizedUrl,
          signal
        );
        if (remoteDuration !== null) {
          assertValidSourceDuration(remoteDuration);
        }

        const caps = await detectFfmpegCapabilities();
        const ffmpegDir = caps.ffmpeg?.path
          ? path.dirname(caps.ffmpeg.path)
          : null;

        const dlRes = await runYtDlpDownload({
          ytDlpBin: ytDlp.path,
          ffmpegDir,
          youtubeUrl: parsed.normalizedUrl,
          outputPath,
          signal,
        });
        downloadedTitle = dlRes.title || null;
      }

      throwIfAborted(signal);

      const exists = await fileExists(outputPath);
      if (!exists) {
        throw new AppError(
          'Downloaded YouTube source file is missing or empty.',
          502,
          'YOUTUBE_EMPTY_FILE'
        );
      }

      const stat = await fs.stat(outputPath);
      const metadata = await probeVideoMetadata(outputPath);

      if (!SUPPORTED_FFPROBE_FORMATS.has(metadata.format)) {
        throw new AppError(
          `Downloaded YouTube media has unsupported container format "${metadata.format}".`,
          422,
          'INVALID_MEDIA'
        );
      }
      if (!metadata.duration || metadata.duration <= 0 || metadata.width <= 0 || metadata.height <= 0) {
        throw new AppError(
          'Downloaded YouTube media does not contain valid video dimensions or duration.',
          422,
          'INVALID_MEDIA'
        );
      }
      assertValidSourceDuration(metadata.duration);

      logger.info('YouTube source downloaded and verified via FFprobe', {
        sourceVideoId: resolvedVideoId,
        fileSizeBytes: stat.size,
        duration: metadata.duration,
        videoCodec: metadata.codec,
        width: metadata.width,
        height: metadata.height,
        fps: metadata.fps,
        hasAudio: metadata.hasAudio,
        audioCodec: metadata.audioCodec,
        audioSampleRate: metadata.audioSampleRate,
        audioChannels: metadata.audioChannels,
        audioDuration: metadata.audioDuration,
      });

      return {
        sourceType: 'youtube',
        sourceId: `youtube:${resolvedVideoId}`,
        sourceLabel: downloadedTitle
          ? downloadedTitle.slice(0, 120)
          : `YouTube Video (${resolvedVideoId})`,
        localPath: outputPath,
        isTemporary: true,
        duration: metadata.duration,
        width: metadata.width,
        height: metadata.height,
        fps: metadata.fps,
        format: metadata.format,
        hasAudio: metadata.hasAudio,
        audioCodec: metadata.audioCodec,
        audioSampleRate: metadata.audioSampleRate,
        audioChannels: metadata.audioChannels,
        audioDuration: metadata.audioDuration,
        async cleanup() {
          await cleanupPartialFiles(outputPath);
        },
      };
    } catch (err) {
      await cleanupPartialFiles(outputPath);
      throw err;
    }
  },
};
