import { pathToFileURL } from 'node:url';
import app from './app.js';
import { env, assertValidEnv } from './config/env.js';
import { connectDatabase, disconnectDatabase } from './config/database.js';
import { initMediaStorage } from './services/storage/storageService.js';
import {
  getActiveLocalJobIds,
  recoverInterruptedJobs,
  setJobSystemShuttingDown,
  stopAllHeartbeats,
} from './services/jobManager.js';
import { executeStoredJob } from './services/clipService.js';
import { cleanupExpiredTempData } from './services/tempCleanupService.js';
import { warmupLocalWhisper } from './services/providers/localWhisperProvider.js';
import { detectYtDlpBinary } from './services/providers/youtubeProvider.js';
import { logger } from './utils/logger.js';

let server = null;
let staleSweepTimer = null;
let tempCleanupTimer = null;
let isShuttingDown = false;

/**
 * Builds a testable graceful shutdown coordinator that halts new claims,
 * clears background timers, closes HTTP connections, and disconnects MongoDB
 * without corrupting active or completed persistent jobs.
 */
export function createShutdownHandler({
  getServer = () => server,
  clearStaleTimer = () => {
    if (staleSweepTimer) {
      clearInterval(staleSweepTimer);
      staleSweepTimer = null;
    }
    if (tempCleanupTimer) {
      clearInterval(tempCleanupTimer);
      tempCleanupTimer = null;
    }
  },
  setShuttingDownState = setJobSystemShuttingDown,
  stopHeartbeats = stopAllHeartbeats,
  disconnectDb = disconnectDatabase,
  exitFn = (code) => process.exit(code),
  log = logger,
} = {}) {
  let shuttingDownLocal = false;

  return async function shutdown(signal = 'SIGTERM') {
    if (shuttingDownLocal) return;
    shuttingDownLocal = true;
    isShuttingDown = true;

    log.info('Received shutdown signal, shutting down gracefully', {
      signal,
    });

    try {
      setShuttingDownState(true);
      clearStaleTimer();
      stopHeartbeats();

      const activeServer = getServer();
      if (activeServer) {
        activeServer.closeIdleConnections?.();
        await new Promise((resolve) => activeServer.close(resolve));
      }

      await disconnectDb();
      log.info('MongoDB connection closed and shutdown complete', { signal });
      exitFn(0);
    } catch (err) {
      log.error('Error during graceful shutdown', {
        signal,
        errorCode: 'SHUTDOWN_ERROR',
        detail: err?.message || 'Unknown error',
      });
      exitFn(1);
    }
  };
}

export async function startServer() {
  try {
    assertValidEnv();
    setJobSystemShuttingDown(false);

    await connectDatabase();
    logger.info('MongoDB connected successfully');

    const storageInfo = await initMediaStorage();
    logger.info('Media storage initialized', {
      storageProvider: storageInfo.provider,
    });

    const recovery = await recoverInterruptedJobs({
      mode: 'startup',
      staleTimeoutMs: env.jobStaleTimeoutMs,
      resumeExecutor: executeStoredJob,
    });
    if (
      recovery.requeued.length > 0 ||
      recovery.failed.length > 0 ||
      recovery.resumedQueued.length > 0
    ) {
      logger.info('Job startup recovery completed', {
        requeued: recovery.requeued.length,
        resumedQueued: recovery.resumedQueued.length,
        failed: recovery.failed.length,
      });
    }

    const sweepIntervalMs = Math.max(
      15000,
      Math.floor(env.jobStaleTimeoutMs / 2)
    );
    staleSweepTimer = setInterval(() => {
      if (isShuttingDown) return;
      recoverInterruptedJobs({
        mode: 'stale',
        staleTimeoutMs: env.jobStaleTimeoutMs,
        resumeExecutor: executeStoredJob,
      }).catch(() => {});
    }, sweepIntervalMs);
    staleSweepTimer.unref?.();

    // Run initial expired temp cleanup after startup recovery and schedule periodic sweeps
    cleanupExpiredTempData({
      retentionMs: env.tempDataRetentionMs,
      activeLocalJobIds: getActiveLocalJobIds(),
    }).catch(() => {});

    const cleanupIntervalMs = Math.min(
      60000,
      Math.max(15000, Math.floor(env.tempDataRetentionMs / 10))
    );
    tempCleanupTimer = setInterval(() => {
      if (isShuttingDown) return;
      cleanupExpiredTempData({
        retentionMs: env.tempDataRetentionMs,
        activeLocalJobIds: getActiveLocalJobIds(),
      }).catch(() => {});
    }, cleanupIntervalMs);
    tempCleanupTimer.unref?.();

    server = app.listen(env.port, () => {
      logger.info('ClipForge AI backend listening', {
        port: env.port,
        clientUrl: env.clientUrl,
        logLevel: logger.level,
      });

      if (
        env.nodeEnv !== 'test' &&
        env.videoSourceProvider === 'youtube'
      ) {
        detectYtDlpBinary()
          .then((ytStatus) => {
            if (ytStatus.ok) {
              logger.info('YouTube yt-dlp dependency verified', {
                source: ytStatus.source,
                version: ytStatus.version,
              });
            } else {
              logger.warn('YouTube yt-dlp binary unavailable at startup', {
                errorCode: 'DEPENDENCY_UNAVAILABLE',
                detail: ytStatus.reason,
              });
            }
          })
          .catch(() => {});
      }

      if (
        env.nodeEnv !== 'test' &&
        env.whisperWarmup &&
        env.transcriptionProvider === 'local-whisper'
      ) {
        warmupLocalWhisper()
          .then(() => {
            logger.info('Local Whisper ASR pipeline warmed up', {
              model: env.whisperModel,
            });
          })
          .catch((warmErr) => {
            logger.warn('Local Whisper warmup skipped', {
              detail: warmErr?.message || 'Warmup unavailable',
            });
          });
      }
    });

    return server;
  } catch (err) {
    logger.error('Failed to start ClipForge AI backend', {
      errorCode: 'STARTUP_FAILED',
      detail: err?.message || 'Unknown error',
    });
    process.exit(1);
  }
}

const shutdown = createShutdownHandler();

const isMainEntry =
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainEntry) {
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  startServer();
}
