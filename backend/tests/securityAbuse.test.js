import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'path';
import express from 'express';
import app from '../src/app.js';
import { env, validateEnv } from '../src/config/env.js';
import { clearRateLimitStore } from '../src/services/rateLimitStore.js';
import { createVideoUploadMiddleware } from '../src/middleware/uploadMiddleware.js';
import { uploadClipSource } from '../src/controllers/clipController.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { generationJobRepository } from '../src/repositories/generationJobRepository.js';
import { startClipGenerationJob } from '../src/services/clipService.js';
import { createJob, recoverInterruptedJobs } from '../src/services/jobManager.js';
import { createSafeTestServer } from './setupTestDb.js';

test('1-4. Anonymous IP-based generation rate limiting and global concurrent/queued JOB_LIMIT_EXCEEDED protection', async () => {
  await clearRateLimitStore();
  const prevGenMax = env.rateLimits.generationMax;
  const prevActive = env.resourceLimits.maxConcurrentJobs;
  const prevQueued = env.resourceLimits.maxQueuedJobs;

  const { server, baseUrl } = await createSafeTestServer(app);

  try {
    // A. Concurrent/queued job limit protection (maxQueued = 2)
    env.resourceLimits.maxConcurrentJobs = 2;
    env.resourceLimits.maxQueuedJobs = 2;

    const seededIds = [];
    for (let i = 0; i < 2; i += 1) {
      const jid = `job-sec-conc-${Date.now()}-${i}`;
      seededIds.push(jid);
      await createJob({ jobId: jid });
      await generationJobRepository.claimQueuedJob(jid, { workerId: 'sec-test-worker' });
    }

    // 3rd anonymous generation attempt MUST be rejected with 429 JOB_LIMIT_EXCEEDED
    const limitRes = await fetch(`${baseUrl}/clips/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Request-Id': 'req-conc-limit',
      },
      body: JSON.stringify({
        youtubeUrl: 'https://www.youtube.com/watch?v=9bZkp7q19f0',
        duration: 30,
      }),
    });
    assert.equal(limitRes.status, 429);
    const limitJson = await limitRes.json();
    assert.equal(limitJson.error.code, 'JOB_LIMIT_EXCEEDED');
    assert.equal(limitJson.requestId, 'req-conc-limit');

    // Race check via direct service calls enforces slot lock cleanly
    await generationJobRepository.markInterruptedJobFailed(seededIds[0], {
      expectedStatus: 'processing',
    });
    await generationJobRepository.markInterruptedJobFailed(seededIds[1], {
      expectedStatus: 'processing',
    });
    const raceSeedId = `job-sec-race-${Date.now()}`;
    await createJob({ jobId: raceSeedId });
    await generationJobRepository.claimQueuedJob(raceSeedId, { workerId: 'race-worker' });

    const [r1, r2] = await Promise.allSettled([
      startClipGenerationJob(
        { youtubeUrl: 'https://www.youtube.com/watch?v=9bZkp7q19f0', duration: 30 },
        {
          resolveSourceFn: async () => {
            throw new Error('stop');
          },
        }
      ),
      startClipGenerationJob(
        { youtubeUrl: 'https://www.youtube.com/watch?v=9bZkp7q19f0', duration: 30 },
        {
          resolveSourceFn: async () => {
            throw new Error('stop');
          },
        }
      ),
    ]);
    const fulfilledCount = [r1, r2].filter((r) => r.status === 'fulfilled').length;
    const limitRejected = [r1, r2].filter(
      (r) => r.status === 'rejected' && r.reason?.errorCode === 'JOB_LIMIT_EXCEEDED'
    ).length;
    assert.equal(fulfilledCount, 1);
    assert.equal(limitRejected, 1);

    await new Promise((r) => setTimeout(r, 250));
    await generationJobRepository.markInterruptedJobFailed(raceSeedId, {
      expectedStatus: 'processing',
    });

    // B. IP-based generation rate limiting: Client IP A hits limit, Client IP B stays unaffected
    await clearRateLimitStore();
    env.resourceLimits.maxConcurrentJobs = 10;
    env.resourceLimits.maxQueuedJobs = 10;
    env.rateLimits.generationMax = 2;

    for (let i = 0; i < 2; i += 1) {
      const resA = await fetch(`${baseUrl}/clips/generate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '203.0.113.10',
        },
        body: JSON.stringify({
          youtubeUrl: 'https://www.youtube.com/watch?v=9bZkp7q19f0',
          duration: 99,
        }),
      });
      assert.equal(resA.status, 400);
      assert.equal(resA.headers.get('x-ratelimit-limit'), '2');
    }

    const throttledA = await fetch(`${baseUrl}/clips/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '203.0.113.10',
        'X-Request-Id': 'req-ip-rate-limited',
      },
      body: JSON.stringify({
        youtubeUrl: 'https://www.youtube.com/watch?v=9bZkp7q19f0',
        duration: 30,
      }),
    });
    assert.equal(throttledA.status, 429);
    assert.ok(Number(throttledA.headers.get('retry-after')) >= 1);
    const throttledJson = await throttledA.json();
    assert.equal(throttledJson.error.code, 'RATE_LIMITED');
    assert.equal(throttledJson.requestId, 'req-ip-rate-limited');

    const okB = await fetch(`${baseUrl}/clips/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '203.0.113.25',
      },
      body: JSON.stringify({
        youtubeUrl: 'https://www.youtube.com/watch?v=9bZkp7q19f0',
        duration: 99,
      }),
    });
    assert.equal(okB.status, 400, 'IP A rate limit must NOT throttle IP B');
  } finally {
    env.rateLimits.generationMax = prevGenMax;
    env.resourceLimits.maxConcurrentJobs = prevActive;
    env.resourceLimits.maxQueuedJobs = prevQueued;
    await clearRateLimitStore();
    await new Promise((r) => server.close(r));
  }
});

test('5-7 & 11-12. Upload size/signature/MIME rejection, complete temp cleanup, and malformed/oversized JSON body protection', async () => {
  await clearRateLimitStore();
  const { server, baseUrl } = await createSafeTestServer(app);
  const scratchDir = path.join(env.tmpRoot, `sec-up-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });

  // Isolated upload endpoint with tiny 256B limit to verify 413 PAYLOAD_TOO_LARGE cleanup
  const tinyApp = express();
  tinyApp.post(
    '/api/clips/upload',
    createVideoUploadMiddleware({ maxSizeBytes: 256, uploadsDir: env.uploadsDir }),
    uploadClipSource
  );
  tinyApp.use(errorHandler);
  const { server: tinyServer, baseUrl: tinyBaseUrl } = await createSafeTestServer(tinyApp);

  try {
    const uploadsBefore = await fs.readdir(env.uploadsDir).catch(() => []);

    // 5. Upload exceeds configured max size -> 413 PAYLOAD_TOO_LARGE & temp file cleaned
    const overPath = path.join(scratchDir, 'over.mp4');
    await fs.writeFile(overPath, Buffer.alloc(1024, 0));
    const overForm = new FormData();
    overForm.append('video', new Blob([await fs.readFile(overPath)], { type: 'video/mp4' }), 'over.mp4');
    const overRes = await fetch(`${tinyBaseUrl}/clips/upload`, { method: 'POST', body: overForm });
    assert.equal(overRes.status, 413);
    assert.equal((await overRes.json()).error.code, 'PAYLOAD_TOO_LARGE');

    // 6a. Disguised non-video binary payload with .mp4 extension & spoofed video/mp4 MIME -> rejected early by signature check (400 INVALID_MEDIA)
    const fakeForm = new FormData();
    fakeForm.append(
      'video',
      new Blob([Buffer.from('#!/bin/sh\necho pwned\nthis is executable text, not mp4')], {
        type: 'video/mp4',
      }),
      'exploit.sh.mp4'
    );
    const fakeRes = await fetch(`${baseUrl}/clips/upload`, {
      method: 'POST',
      headers: { 'X-Request-Id': 'req-sec-fake-media' },
      body: fakeForm,
    });
    assert.equal(fakeRes.status, 400);
    const fakeJson = await fakeRes.json();
    assert.equal(fakeJson.error.code, 'INVALID_MEDIA');
    assert.equal(fakeJson.requestId, 'req-sec-fake-media');

    // 6b. Unsupported extension & invalid MIME -> 400 INVALID_MEDIA & zero leftover temp files
    const badMimeForm = new FormData();
    badMimeForm.append('video', new Blob([Buffer.from('<html></html>')], { type: 'text/html' }), 'page.html');
    const badMimeRes = await fetch(`${baseUrl}/clips/upload`, {
      method: 'POST',
      body: badMimeForm,
    });
    assert.equal(badMimeRes.status, 400);
    assert.equal((await badMimeRes.json()).error.code, 'INVALID_MEDIA');

    const uploadsAfter = await fs.readdir(env.uploadsDir).catch(() => []);
    assert.deepEqual(uploadsAfter, uploadsBefore, 'All rejected upload temp files must be cleaned');

    // 7a. Malformed JSON payload -> 400 INVALID_JSON
    const badJsonRes = await fetch(`${baseUrl}/clips/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"brokenJson": [',
    });
    assert.equal(badJsonRes.status, 400);
    assert.equal((await badJsonRes.json()).error.code, 'INVALID_JSON');

    // 7b. Oversized JSON payload (> 100kb JSON_BODY_LIMIT) -> 413 PAYLOAD_TOO_LARGE
    const hugeBody = JSON.stringify({ padding: 'x'.repeat(150 * 1024) });
    const hugeRes = await fetch(`${baseUrl}/clips/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: hugeBody,
    });
    assert.equal(hugeRes.status, 413);
    assert.equal((await hugeRes.json()).error.code, 'PAYLOAD_TOO_LARGE');
  } finally {
    await clearRateLimitStore();
    await Promise.all([
      new Promise((r) => server.close(r)),
      new Promise((r) => tinyServer.close(r)),
    ]);
    await fs.rm(scratchDir, { recursive: true, force: true });
  }
});

test('8-10. CORS policy, security headers, CSRF protection on cookie-bearing mutations vs video streaming, and recovery', async () => {
  await clearRateLimitStore();
  const { server, baseUrl } = await createSafeTestServer(app);

  try {
    // 9. Security headers on API responses (and cross-origin CORP allowing frontend <video>)
    const hdrRes = await fetch(`${baseUrl}/health`, {
      headers: { Origin: 'http://localhost:5173' },
    });
    assert.equal(hdrRes.status, 200);
    assert.equal(hdrRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(hdrRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(hdrRes.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    assert.ok(hdrRes.headers.get('content-security-policy')?.includes("frame-ancestors 'none'"));
    assert.ok(hdrRes.headers.get('permissions-policy')?.includes('camera=()'));
    assert.equal(hdrRes.headers.get('cross-origin-resource-policy'), 'cross-origin');

    // 8. CORS: configured origin allowed, untrusted origin rejected cleanly
    assert.equal(hdrRes.headers.get('access-control-allow-origin'), 'http://localhost:5173');
    assert.equal(hdrRes.headers.get('access-control-allow-credentials'), 'true');

    const badOriginRes = await fetch(`${baseUrl}/health`, {
      headers: { Origin: 'https://evil-attacker.example.com' },
    });
    assert.equal(badOriginRes.status, 403);
    assert.equal((await badOriginRes.json()).error.code, 'ORIGIN_NOT_ALLOWED');

    // Production env validation forbids wildcard CORS '*'
    const prodWildcardCheck = validateEnv({
      PORT: '5000',
      NODE_ENV: 'production',
      CLIENT_URL: '*',
      ALLOWED_ORIGINS: '*',
      MONGODB_URI: 'mongodb://127.0.0.1:27017/clipforge',
    });
    assert.equal(prodWildcardCheck.valid, false);
    assert.ok(prodWildcardCheck.errors.some((e) => /Wildcard CORS/i.test(e)));

    // 10a. Cookie-bearing mutating request WITHOUT X-Requested-With fails CSRF validation (403)
    const csrfBlockedRes = await fetch(`${baseUrl}/clips/generate`, {
      method: 'POST',
      headers: {
        Cookie: 'session_hint=1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        youtubeUrl: 'https://www.youtube.com/watch?v=9bZkp7q19f0',
        duration: 30,
      }),
    });
    assert.equal(csrfBlockedRes.status, 403);
    assert.equal((await csrfBlockedRes.json()).error.code, 'CSRF_VALIDATION_FAILED');

    // 10b. Mutating request WITH untrusted Referer fails Origin check (403)
    const csrfRefererRes = await fetch(`${baseUrl}/clips/generate`, {
      method: 'POST',
      headers: {
        Referer: 'https://evil-phish.example.com/attack.html',
        'X-Requested-With': 'ClipForge',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        youtubeUrl: 'https://www.youtube.com/watch?v=9bZkp7q19f0',
        duration: 30,
      }),
    });
    assert.equal(csrfRefererRes.status, 403);
    assert.equal((await csrfRefererRes.json()).error.code, 'ORIGIN_NOT_ALLOWED');

    // 10c. Mutating request WITH trusted Origin + X-Requested-With reaches controller -> 400 invalid duration
    const csrfAllowedRes = await fetch(`${baseUrl}/clips/generate`, {
      method: 'POST',
      headers: {
        Origin: 'http://localhost:5173',
        'X-Requested-With': 'ClipForge',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        youtubeUrl: 'https://www.youtube.com/watch?v=9bZkp7q19f0',
        duration: 99,
      }),
    });
    assert.equal(csrfAllowedRes.status, 400);
    assert.equal((await csrfAllowedRes.json()).error.code, 'INVALID_DURATION');

    // 10d. GET /api/clips works anonymously WITHOUT X-Requested-With
    const anonGetRes = await fetch(`${baseUrl}/clips`);
    assert.equal(anonGetRes.status, 200);
    assert.equal((await anonGetRes.json()).success, true);

    // 14. Existing job recovery continues operating safely without auth
    const staleJobId = `job-sec-recovery-${Date.now()}`;
    await createJob({ jobId: staleJobId });
    await generationJobRepository.claimQueuedJob(staleJobId, { workerId: 'crashed-worker' });
    const recSummary = await recoverInterruptedJobs({ mode: 'startup' });
    assert.ok(recSummary.failed.includes(staleJobId));
  } finally {
    await clearRateLimitStore();
    await new Promise((r) => server.close(r));
  }
});
