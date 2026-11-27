import fs from 'fs/promises';
import path from 'path';
import { env } from '../../config/env.js';
import { AppError } from '../../middleware/notFound.js';
import { fileExists } from '../../utils/fileUtils.js';
import {
  generateDeveloperSampleVideo,
  probeVideoMetadata,
} from '../ffmpegService.js';

export const DEFAULT_SAMPLE_FILENAME = 'sample-video.mp4';
export const SUPPORTED_LOCAL_VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.webm']);
const SUPPORTED_FFPROBE_FORMATS = new Set(['mp4', 'mov', 'webm', 'matroska']);

const MAX_PROBE_CACHE_ENTRIES = 24;
const localProbeCache = new Map();

async function probeLocalFileWithCache(resolvedPath) {
  const stat = await fs.stat(resolvedPath).catch(() => null);
  const cached = localProbeCache.get(resolvedPath);
  if (
    cached &&
    stat &&
    cached.size === stat.size &&
    cached.mtimeMs === stat.mtimeMs
  ) {
    return cached.metadata;
  }

  const metadata = await probeVideoMetadata(resolvedPath);
  if (stat) {
    if (localProbeCache.has(resolvedPath)) {
      localProbeCache.delete(resolvedPath);
    }
    localProbeCache.set(resolvedPath, {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      metadata,
    });
    if (localProbeCache.size > MAX_PROBE_CACHE_ENTRIES) {
      const oldestKey = localProbeCache.keys().next().value;
      localProbeCache.delete(oldestKey);
    }
  }
  return metadata;
}

/**
 * Local File Source Provider (Step 8)
 * ----------------------------------
 * Resolves a configured local video file (SAMPLE_VIDEO_PATH or developer sample MP4),
 * validates existence and supported format, probes metadata via FFprobe, and returns
 * the normalized source contract without unnecessarily copying the file.
 */
export const localFileProvider = {
  sourceType: 'local',

  async acquireSource({
    sourceVideoId = null,
    configuredPath = env.sampleVideoPath,
    defaultSampleDir = env.samplesDir,
  } = {}) {
    let resolvedPath = null;
    let sourceLabel = 'Developer Sample Video (16:9)';

    const explicitPath = typeof configuredPath === 'string' ? configuredPath.trim() : '';

    if (explicitPath) {
      resolvedPath = path.resolve(explicitPath);
      const exists = await fileExists(resolvedPath);
      if (!exists) {
        throw new AppError(
          `Configured local video source was not found or is empty: ${path.basename(
            resolvedPath
          )}`,
          404
        );
      }
      sourceLabel = path.basename(resolvedPath);
    } else {
      await fs.mkdir(defaultSampleDir, { recursive: true });
      resolvedPath = path.join(defaultSampleDir, DEFAULT_SAMPLE_FILENAME);
      const hasDefaultSample = await fileExists(resolvedPath);
      if (!hasDefaultSample) {
        await generateDeveloperSampleVideo(resolvedPath, 75);
      }
    }

    const ext = path.extname(resolvedPath).toLowerCase();
    if (!SUPPORTED_LOCAL_VIDEO_EXTENSIONS.has(ext)) {
      throw new AppError(
        `Unsupported local video format "${ext || 'unknown'}". Supported formats: MP4, MOV, WebM.`,
        400
      );
    }

    const metadata = await probeLocalFileWithCache(resolvedPath);
    if (!SUPPORTED_FFPROBE_FORMATS.has(metadata.format)) {
      throw new AppError(
        `Unsupported container format "${metadata.format}". Supported formats: MP4, MOV, WebM.`,
        400
      );
    }

    return {
      sourceType: 'local',
      sourceId: sourceVideoId
        ? `local:${sourceVideoId}`
        : `local:${path.basename(resolvedPath)}`,
      sourceLabel,
      localPath: resolvedPath,
      isTemporary: false,
      duration: metadata.duration,
      width: metadata.width,
      height: metadata.height,
      fps: metadata.fps,
      format: metadata.format,
      hasAudio: metadata.hasAudio,
      async cleanup() {
        // Local configured files are never deleted or unnecessarily copied
      },
    };
  },
};
