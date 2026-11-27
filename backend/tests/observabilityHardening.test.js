import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import app from '../src/app.js';
import { env, validateEnv, assertValidEnv } from '../src/config/env.js';
import { createLogger, runWithLogContext } from '../src/utils/logger.js';
import { requestIdMiddleware } from '../src/middleware/requestId.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { createShutdownHandler } from '../src/server.js';
import {
  createJob,
  completeJob,
  getJobStatus,
  tryClaimAndRunJob,
  getActiveHeartbeatCount,
  isJobSystemShuttingDown,
  setJobSystemShuttingDown,
  stopAllHeartbeats,
} from '../src/services/jobManager.js';
import { startClipGenerationJob } from '../src/services/clipService.js';
import { generationJobRepository } from '../src/repositories/generationJobRepository.js';
import { generateDeveloperSampleVideo } from '../src/services/ffmpegService.js';
import {
  getStorageProvider,
  registerStorageProvider,
} from '../src/services/storage/storageService.js';
import { localStorageProvider } from '../src/services/storage/localStorageProvider.js';
import {
  createAuthenticatedTestServer,
  createSafeTestServer,
  createTestAuthSession,
} from './setupTestDb.js';

async function pollUntilTerminal(baseUrl, jobId, headers = {}, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() - deadline) {
    const res = await fetch(`${baseUrl}/clips/jobs/${encodeURIComponent(jobId)}`, {
      headers,
    });
    const data = await res.json();
    const job = data.job;
    if (job?.status === 'completed' || job?.status === 'failed') {
      return job;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

test('1-2. Request ID generation, incoming safe X-Request-Id reuse, and response headers', async () => {
  const { server, baseUrl } = await createSafeTestServer(app);
  try {
    // 1. Server generates a UUID when client omits header
    const resAuto = await fetch(`${baseUrl}/health`);
    assert.equal(resAuto.status, 200);
    const autoReqId = resAuto.headers.get('x-request-id');
    assert.ok(autoReqId && autoReqId.length >= 12);
    const autoJson = await resAuto.json();
    assert.equal(autoJson.requestId, autoReqId);

    // 2. Client-supplied safe X-Request-Id is echoed in header and JSON body
    const clientReqId = 'req-client-trace-18';
    const resCustom = await fetch(`${baseUrl}/health`, {
      headers: { 'X-Request-Id': clientReqId },
    });
    assert.equal(resCustom.headers.get('x-request-id'), clientReqId);
    const customJson = await resCustom.json();
    assert.equal(customJson.requestId, clientReqId);

    // 3. Unsafe header (newline/spaces/injection) is replaced with safe generated ID
    const resUnsafe = await fetch(`${baseUrl}/health`, {
      headers: { 'X-Request-Id': 'bad value /with spaces!' },
    });
    const sanitizedId = resUnsafe.headers.get('x-request-id');
    assert.ok(sanitizedId && sanitizedId !== 'bad value /with spaces!');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('3-5. Standardized validation error, 404 error, and unexpected error sanitization', async () => {
  const { server, baseUrl, authHeaders } = await createAuthenticatedTestServer(app, 'obs-err');

  // Isolated app route to test unexpected non-operational 500 sanitization
  const crashApp = express();
  crashApp.use(requestIdMiddleware);
  crashApp.get('/boom', () => {
    const err = new Error(
      'Database driver failed on C:\\Users\\admin\\secrets\\prod.key with stack\n    at internalFn (secret.js:42)'
    );
    throw err;
  });
  crashApp.use(errorHandler);
  const { server: crashServer, baseUrl: crashUrl } = await createSafeTestServer(crashApp);
  const crashOrigin = crashUrl.replace(/\/api$/, '');

  try {
    // 3. Validation error (invalid duration)
    const badDurRes = await fetch(`${baseUrl}/clips/generate`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
        'X-Request-Id': 'req-bad-duration',
      },
      body: JSON.stringify({
        youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        duration: 99,
      }),
    });
    assert.equal(badDurRes.status, 400);
    assert.equal(badDurRes.headers.get('x-request-id'), 'req-bad-duration');
    const badDurJson = await badDurRes.json();
    assert.equal(badDurJson.success, false);
    assert.equal(badDurJson.error.code, 'INVALID_DURATION');
    assert.ok(/30, 45, or 60/i.test(badDurJson.error.message));
    assert.equal(badDurJson.requestId, 'req-bad-duration');
    assert.equal(badDurJson.stack, undefined);

    // 4a. Unknown API route 404
    const notFoundRouteRes = await fetch(`${baseUrl}/does-not-exist`, {
      headers: { 'X-Request-Id': 'req-route-404' },
    });
    assert.equal(notFoundRouteRes.status, 404);
    const notFoundRouteJson = await notFoundRouteRes.json();
    assert.equal(notFoundRouteJson.success, false);
    assert.equal(notFoundRouteJson.error.code, 'ROUTE_NOT_FOUND');
    assert.equal(notFoundRouteJson.requestId, 'req-route-404');

    // 4b. Non-existent clip ID 404
    const missingClipRes = await fetch(`${baseUrl}/clips/clip-missing-99999`, {
      headers: { ...authHeaders, 'X-Request-Id': 'req-clip-404' },
    });
    assert.equal(missingClipRes.status, 404);
    const missingClipJson = await missingClipRes.json();
    assert.equal(missingClipJson.success, false);
    assert.equal(missingClipJson.error.code, 'CLIP_NOT_FOUND');
    assert.equal(missingClipJson.requestId, 'req-clip-404');

    // 5. Unexpected error sanitization (no stack trace, no internal server path)
    const boomRes = await fetch(`${crashOrigin}/boom`, {
      headers: { 'X-Request-Id': 'req-boom-500' },
    });
    assert.equal(boomRes.status, 500);
    const boomText = await boomRes.text();
    const boomJson = JSON.parse(boomText);
    assert.equal(boomJson.success, false);
    assert.equal(boomJson.error.code, 'INTERNAL_SERVER_ERROR');
    assert.equal(boomJson.requestId, 'req-boom-500');
    assert.equal(boomJson.stack, undefined);
    assert.equal(boomText.includes('C:\\Users'), false);
    assert.equal(boomText.includes('secret.js:42'), false);
  } finally {
    await Promise.all([
      new Promise((r) => server.close(r)),
      new Promise((r) => crashServer.close(r)),
    ]);
  }
});

test('6-7. Health liveness endpoint and Readiness dependency check (200 & 503)', async () => {
  const { server, baseUrl } = await createSafeTestServer(app);
  const originalLocalProvider = getStorageProvider('local');

  try {
    // 6. /api/health returns fast liveness 200
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.success, true);
    assert.equal(healthJson.status, 'ok');
    assert.equal(typeof healthJson.uptimeSeconds, 'number');
    assert.ok(healthJson.requestId);

    // 7a. /api/ready verifies MongoDB, media storage, and FFmpeg -> 200
    const readyRes = await fetch(`${baseUrl}/ready`);
    assert.equal(readyRes.status, 200);
    const readyJson = await readyRes.json();
    assert.equal(readyJson.success, true);
    assert.equal(readyJson.ready, true);
    assert.equal(readyJson.status, 'ready');
    assert.equal(readyJson.checks.database.ready, true);
    assert.equal(readyJson.checks.mediaStorage.ready, true);
    assert.equal(readyJson.checks.videoProcessing.ready, true);

    // 7b. When critical dependency fails (e.g. storage init fails), /api/ready returns 503 while /api/health remains alive
    registerStorageProvider('local', {
      ...localStorageProvider,
      async init() {
        throw new Error('Storage disk unmounted');
      },
    });

    const notReadyRes = await fetch(`${baseUrl}/ready`);
    assert.equal(notReadyRes.status, 503);
    const notReadyJson = await notReadyRes.json();
    assert.equal(notReadyJson.success, false);
    assert.equal(notReadyJson.ready, false);
    assert.equal(notReadyJson.status, 'not_ready');
    assert.equal(notReadyJson.error.code, 'DEPENDENCY_UNAVAILABLE');
    assert.equal(notReadyJson.checks.mediaStorage.ready, false);

    const aliveDuringDegraded = await fetch(`${baseUrl}/health`);
    assert.equal(aliveDuringDegraded.status, 200);
  } finally {
    registerStorageProvider('local', originalLocalProvider);
    await new Promise((r) => server.close(r));
  }
});

test('8-9. Environment & Cloudinary configuration validation without leaking secrets', () => {
  // Valid local config passes without requiring JWT_SECRET
  const validLocal = validateEnv({
    PORT: '5000',
    MONGODB_URI: 'mongodb://127.0.0.1:27017/clipforge',
    MEDIA_STORAGE_PROVIDER: 'local',
    VIDEO_SOURCE_PROVIDER: 'local',
    TEMP_DATA_RETENTION_MINUTES: '60',
    ANONYMOUS_GENERATION_RATE_LIMIT_MAX: '10',
    JOB_HEARTBEAT_INTERVAL_MS: '5000',
    JOB_STALE_TIMEOUT_MS: '120000',
    MAX_UPLOAD_SIZE_MB: '250',
    LOG_LEVEL: 'info',
  });
  assert.equal(validLocal.valid, true);
  assert.deepEqual(validLocal.errors, []);

  // Invalid config catches multiple issues cleanly
  const badConfig = validateEnv({
    PORT: 'not-a-port',
    MONGODB_URI: 'postgres://localhost/db',
    TEMP_DATA_RETENTION_MINUTES: '0',
    MEDIA_STORAGE_PROVIDER: 's3_unsupported',
    JOB_HEARTBEAT_INTERVAL_MS: '20000',
    JOB_STALE_TIMEOUT_MS: '10000',
    LOG_LEVEL: 'verbose',
  });
  assert.equal(badConfig.valid, false);
  assert.ok(badConfig.errors.some((e) => /PORT/i.test(e)));
  assert.ok(badConfig.errors.some((e) => /MONGODB_URI/i.test(e)));
  assert.ok(badConfig.errors.some((e) => /TEMP_DATA_RETENTION_MINUTES/i.test(e)));
  assert.ok(badConfig.errors.some((e) => /MEDIA_STORAGE_PROVIDER/i.test(e)));
  assert.ok(badConfig.errors.some((e) => /JOB_STALE_TIMEOUT_MS/i.test(e)));
  assert.ok(badConfig.errors.some((e) => /LOG_LEVEL/i.test(e)));

  // Cloudinary selected with missing credentials must fail without exposing secret values
  const secretToken = 'super-secret-do-not-print-98765';
  assert.throws(
    () =>
      assertValidEnv({
        PORT: '5000',
        MONGODB_URI: 'mongodb://127.0.0.1:27017/clipforge',
        MEDIA_STORAGE_PROVIDER: 'cloudinary',
        CLOUDINARY_CLOUD_NAME: '',
        CLOUDINARY_API_KEY: '',
        CLOUDINARY_API_SECRET: secretToken,
      }),
    (err) => {
      assert.ok(/CLOUDINARY_CLOUD_NAME/.test(err.message));
      assert.ok(/CLOUDINARY_API_KEY/.test(err.message));
      assert.equal(err.message.includes(secretToken), false);
      return true;
    }
  );
});

test('10. Job requestId correlation & timing metrics persistence in GenerationJob', async () => {
  const scratchDir = path.join(env.tmpRoot, `step18-timings-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });
  const sampleMp4 = path.join(scratchDir, 'timings-sample.mp4');
  const { server, baseUrl, user, authHeaders } = await createAuthenticatedTestServer(
    app,
    'obs-timings'
  );
  const originalSamplePath = env.sampleVideoPath;

  try {
    await generateDeveloperSampleVideo(sampleMp4, 6);
    env.sampleVideoPath = sampleMp4;

    const traceReqId = 'req-e2e-timings-check';
    const { job: initialJob } = await startClipGenerationJob(
      {
        youtubeUrl: 'https://www.youtube.com/watch?v=9bZkp7q19f0',
        duration: 30,
        aspectRatio: '9:16',
        autoCaptions: true,
        captionLanguage: 'en',
        aiSelectBestMoments: true,
      },
      {
        transcribeFn: async () => ({
          language: 'en',
          asrLanguage: 'en',
          provider: 'mock-whisper',
          duration: 6,
          text: 'Observability timing metrics verify production latency clearly.',
          segments: [
            { start: 0, end: 5.5, text: 'Observability timing metrics verify production latency clearly.' },
          ],
        }),
      },
      { requestId: traceReqId, userId: user.id }
    );

    assert.equal(initialJob.requestId, traceReqId);

    const completedJob = await pollUntilTerminal(baseUrl, initialJob.jobId, authHeaders);
    assert.equal(completedJob.status, 'completed');
    assert.equal(completedJob.requestId, traceReqId);
    assert.ok(completedJob.timings, 'Completed job must include timings object');
    assert.equal(typeof completedJob.timings.totalMs, 'number');
    assert.equal(typeof completedJob.timings.queueWaitMs, 'number');
    assert.equal(typeof completedJob.timings.sourceResolutionMs, 'number');
    assert.equal(typeof completedJob.timings.transcriptionMs, 'number');
    assert.equal(typeof completedJob.timings.highlightSelectionMs, 'number');
    assert.equal(typeof completedJob.timings.clipExtractionMs, 'number');
    assert.equal(typeof completedJob.timings.captionGenerationMs, 'number');
    assert.equal(typeof completedJob.timings.ffmpegMs, 'number');
    assert.equal(typeof completedJob.timings.storageMs, 'number');

    // Persisted directly in MongoDB without exposing server paths
    const stored = await generationJobRepository.getJobById(initialJob.jobId);
    assert.equal(stored.requestId, traceReqId);
    assert.ok(stored.timings.totalMs >= 0);

    // Clean up generated clip via API
    if (completedJob.clipId) {
      const delRes = await fetch(`${baseUrl}/clips/${completedJob.clipId}`, {
        method: 'DELETE',
        headers: authHeaders,
      });
      assert.equal(delRes.status, 200);
    }
  } finally {
    env.sampleVideoPath = originalSamplePath;
    await new Promise((r) => server.close(r));
    await fs.rm(scratchDir, { recursive: true, force: true });
  }
});

test('11. Graceful shutdown stops timers/heartbeats, rejects new work cleanly, and preserves completed jobs', async () => {
  const completedId = `job-shutdown-done-${Date.now()}`;
  await createJob({ jobId: completedId, clipId: `clip-shutdown-${Date.now()}` });
  await completeJob(completedId, {
    clipId: `clip-shutdown-${Date.now()}`,
    clipIds: [`clip-shutdown-${Date.now()}`],
    completedClipCount: 1,
  });

  // Start an artificial long claim to register an active heartbeat timer
  const inflightId = `job-shutdown-hb-${Date.now()}`;
  await createJob({ jobId: inflightId });
  let releaseWorker;
  const workerGate = new Promise((r) => {
    releaseWorker = r;
  });
  const claimPromise = tryClaimAndRunJob(
    inflightId,
    async () => {
      await workerGate;
    },
    { heartbeatIntervalMs: 50 }
  );

  await new Promise((r) => setTimeout(r, 80));
  assert.ok(getActiveHeartbeatCount() >= 1);

  const mockHttpServer = http.createServer(app);
  await new Promise((r) => mockHttpServer.listen(0, '127.0.0.1', r));
  const addr = mockHttpServer.address();

  let staleCleared = false;
  let dbDisconnected = false;
  let exitedCode = null;
  const shutdownLogs = [];
  const memLogger = createLogger({
    level: 'info',
    sink: (_lvl, line) => shutdownLogs.push(line),
  });

  const shutdownFn = createShutdownHandler({
    getServer: () => mockHttpServer,
    clearStaleTimer: () => {
      staleCleared = true;
    },
    setShuttingDownState: setJobSystemShuttingDown,
    stopHeartbeats: stopAllHeartbeats,
    disconnectDb: async () => {
      dbDisconnected = true;
    },
    exitFn: (code) => {
      exitedCode = code;
    },
    log: memLogger,
  });

  try {
    const authSession = await createTestAuthSession('shutdown-gate');
    // Rejects incoming /api/clips work with 503 while keeping completed jobs untouched
    setJobSystemShuttingDown(true);
    const blockedRes = await fetch(`http://127.0.0.1:${addr.port}/api/clips`, {
      headers: { ...authSession.authHeaders, 'X-Request-Id': 'req-during-shutdown' },
    });
    assert.equal(blockedRes.status, 503);
    const blockedJson = await blockedRes.json();
    assert.equal(blockedJson.error.code, 'SERVICE_UNAVAILABLE');
    assert.equal(blockedJson.requestId, 'req-during-shutdown');

    setJobSystemShuttingDown(false);
    await shutdownFn('SIGTERM');

    assert.equal(staleCleared, true);
    assert.equal(dbDisconnected, true);
    assert.equal(exitedCode, 0);
    assert.equal(getActiveHeartbeatCount(), 0);
    assert.equal(isJobSystemShuttingDown(), true);
    assert.ok(shutdownLogs.some((l) => /shutting down gracefully/i.test(l)));

    // Completed job MUST NOT be marked failed by normal shutdown
    const completedAfter = await getJobStatus(completedId);
    assert.equal(completedAfter.status, 'completed');
    assert.equal(completedAfter.failedAt, null);
  } finally {
    setJobSystemShuttingDown(false);
    releaseWorker();
    await claimPromise;
  }
});

test('12. Structured logs include correlation fields and never expose secrets', async () => {
  const prevSecret = process.env.CLOUDINARY_API_SECRET;
  const prevKey = process.env.CLOUDINARY_API_KEY;
  process.env.CLOUDINARY_API_SECRET = 'top-secret-cloudinary-9988';
  process.env.CLOUDINARY_API_KEY = 'key-secret-7766';

  const captured = [];
  const customLogger = createLogger({
    level: 'info',
    sink: (_lvl, line) => captured.push(line),
  });

  try {
    await runWithLogContext(
      {
        requestId: 'req-log-trace-42',
        jobId: 'job-log-42',
        jobType: 'generate',
      },
      async () => {
        customLogger.info('Whisper transcription completed', {
          clipId: 'clip-log-42',
          stage: 'transcribing',
          durationMs: 842,
          apiSecret: 'inline-secret-value',
          mongoUri: 'mongodb+srv://dbuser:superpass@cluster.mongodb.net/clipforge',
          detail: 'Connected with mongodb://user:mypassword@127.0.0.1:27017/clipforge and top-secret-cloudinary-9988',
        });
        customLogger.debug('Should be suppressed at info level');
      }
    );

    assert.equal(captured.length, 1);
    const line = captured[0];
    assert.ok(line.includes('INFO'));
    assert.ok(line.includes('requestId=req-log-trace-42'));
    assert.ok(line.includes('jobId=job-log-42'));
    assert.ok(line.includes('jobType=generate'));
    assert.ok(line.includes('clipId=clip-log-42'));
    assert.ok(line.includes('stage=transcribing'));
    assert.ok(line.includes('durationMs=842'));
    assert.ok(line.includes('message="Whisper transcription completed"'));

    // Secrets & credentials MUST be redacted
    assert.equal(line.includes('top-secret-cloudinary-9988'), false);
    assert.equal(line.includes('key-secret-7766'), false);
    assert.equal(line.includes('inline-secret-value'), false);
    assert.equal(line.includes('superpass'), false);
    assert.equal(line.includes('mypassword'), false);
    assert.ok(line.includes('[REDACTED]'));
  } finally {
    if (prevSecret === undefined) delete process.env.CLOUDINARY_API_SECRET;
    else process.env.CLOUDINARY_API_SECRET = prevSecret;
    if (prevKey === undefined) delete process.env.CLOUDINARY_API_KEY;
    else process.env.CLOUDINARY_API_KEY = prevKey;
  }
});
