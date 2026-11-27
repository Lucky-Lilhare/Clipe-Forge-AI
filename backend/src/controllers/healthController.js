import { detectFfmpegCapabilities } from '../services/ffmpegService.js';
import { getDatabaseStatus, pingDatabase } from '../config/database.js';
import { getStorageStatus } from '../services/storage/storageService.js';
import { isJobSystemShuttingDown } from '../services/jobManager.js';
import { env } from '../config/env.js';

/**
 * Lightweight liveness endpoint (`GET /api/health`).
 * Does not execute slow subprocesses or external network pings.
 */
export async function getHealthStatus(req, res) {
  const shuttingDown = isJobSystemShuttingDown();
  const database = getDatabaseStatus();
  const mediaStorage = await getStorageStatus();
  const ready =
    !shuttingDown &&
    database.status === 'connected' &&
    mediaStorage.ready;

  res.status(200).json({
    success: true,
    status: shuttingDown ? 'shutting_down' : 'ok',
    ready,
    message: 'ClipForge API is running',
    uptimeSeconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
    database,
    mediaStorage,
    videoSourceProvider: env.videoSourceProvider,
    requestId: req.requestId || null,
  });
}

/**
 * Dependency readiness endpoint (`GET /api/ready`).
 * Verifies live MongoDB ping, media storage readiness, FFmpeg/FFprobe availability,
 * and shutdown state. Returns HTTP 503 when alive but not ready to serve traffic.
 */
export async function getReadinessStatus(req, res) {
  const requestId = req.requestId || null;
  const shuttingDown = isJobSystemShuttingDown();

  const [dbPing, mediaStorage, mediaTools] = await Promise.all([
    pingDatabase(),
    getStorageStatus(),
    detectFfmpegCapabilities(),
  ]);

  const checks = {
    database: {
      ready: dbPing.ok,
      status: dbPing.status,
    },
    mediaStorage: {
      ready: Boolean(mediaStorage.ready),
      provider: mediaStorage.provider,
    },
    videoProcessing: {
      ready: Boolean(mediaTools.ready),
      ffmpeg: mediaTools.ffmpeg?.ok
        ? { available: true, source: mediaTools.ffmpeg.source }
        : { available: false, reason: mediaTools.ffmpeg?.reason || 'Unavailable' },
      ffprobe: mediaTools.ffprobe?.ok
        ? { available: true, source: mediaTools.ffprobe.source }
        : { available: false, reason: mediaTools.ffprobe?.reason || 'Unavailable' },
    },
    acceptingTraffic: !shuttingDown,
  };

  const ready =
    !shuttingDown &&
    checks.database.ready &&
    checks.mediaStorage.ready &&
    checks.videoProcessing.ready;

  if (!ready) {
    const failedDeps = [];
    if (shuttingDown) failedDeps.push('server shutting down');
    if (!checks.database.ready) failedDeps.push('database');
    if (!checks.mediaStorage.ready) failedDeps.push('mediaStorage');
    if (!checks.videoProcessing.ready) failedDeps.push('videoProcessing');

    const message = `Service is not ready: ${failedDeps.join(', ')} unavailable.`;
    return res.status(503).json({
      success: false,
      ready: false,
      status: 'not_ready',
      error: {
        code: 'DEPENDENCY_UNAVAILABLE',
        message,
      },
      message,
      checks,
      requestId,
    });
  }

  return res.status(200).json({
    success: true,
    ready: true,
    status: 'ready',
    checks,
    requestId,
  });
}
