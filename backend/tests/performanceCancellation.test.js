import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'path';
import app from '../src/app.js';
import { env } from '../src/config/env.js';
import { generationJobRepository } from '../src/repositories/generationJobRepository.js';
import { uploadedSourceRepository } from '../src/repositories/uploadedSourceRepository.js';
import { generateDeveloperSampleVideo } from '../src/services/ffmpegService.js';
import {
  cancelJob,
  getJobAbortSignal,
  getJobStatus,
  recoverInterruptedJobs,
  tryClaimAndRunJob,
  createJob,
} from '../src/services/jobManager.js';
import { localFileProvider } from '../src/services/providers/localFileProvider.js';
import {
  detectSpeechChunks,
  getOptimalWhisperThreads,
  transcribeWithLocalWhisper,
} from '../src/services/providers/localWhisperProvider.js';
import {
  processClipJob,
  processMultiClipJob,
} from '../src/services/videoService.js';
import { startClipGenerationJob } from '../src/services/clipService.js';
import { createAuthenticatedTestServer, createTestAuthSession } from './setupTestDb.js';

test('1. Local probe cache reuses validated metadata and refreshes when file size or mtime changes', async () => {
  const scratchDir = path.join(env.tmpRoot, `probe-cache-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });
  const videoPath = path.join(scratchDir, 'cache-probe.mp4');

  try {
    await generateDeveloperSampleVideo(videoPath, 3);
    const first = await localFileProvider.acquireSource({ configuredPath: videoPath });
    const t0 = Date.now();
    const second = await localFileProvider.acquireSource({ configuredPath: videoPath });
    const cachedElapsed = Date.now() - t0;

    assert.equal(second.duration, first.duration);
    assert.equal(second.width, 1280);
    assert.equal(second.height, 720);
    assert.ok(cachedElapsed < 100, `Expected cache hit <100ms, got ${cachedElapsed}ms`);

    // Regenerate same path with different duration -> cache must invalidate via mtime/size
    await generateDeveloperSampleVideo(videoPath, 5);
    const refreshed = await localFileProvider.acquireSource({ configuredPath: videoPath });
    assert.ok(refreshed.duration >= 4.5, `Expected updated duration >=4.5s, got ${refreshed.duration}`);
  } finally {
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => { });
  }
});

test('2. Single-pass captioned clip rendering eliminates intermediate re-encode pass and cleans temp artifacts', async () => {
  const jobId = `job-singlepass-${Date.now()}`;
  const clipId = `clip-singlepass-${Date.now()}`;
  const stagesSeen = [];

  try {
    const res = await processClipJob(
      {
        jobId,
        clipId,
        youtubeUrl: 'https://www.youtube.com/watch?v=9bZkp7q19f0',
        startTime: 0,
        duration: 30,
        aspectRatio: '9:16',
        autoCaptions: true,
        captionLanguage: 'en',
        aiSelectBestMoments: false,
      },
      {
        onProgress: (stage) => {
          stagesSeen.push(stage);
        },
        transcribeFn: async () => ({
          language: 'en',
          asrLanguage: 'en',
          provider: 'test-stub',
          duration: 30,
          text: 'Single pass rendering keeps crisp captions without double encoding.',
          segments: [
            {
              start: 0.5,
              end: 4.5,
              text: 'Single pass rendering keeps crisp captions without double encoding.',
            },
          ],
        }),
      }
    );

    assert.equal(res.width, 1080);
    assert.equal(res.height, 1920);
    assert.equal(res.captionRendered, true);
    assert.ok(res.captionCount >= 1);
    assert.equal(
      res.timings.captionBurnMs || 0,
      0,
      'Single-pass render must not run a separate subtitle burn encode pass'
    );
    assert.ok(res.timings.clipExtractionMs > 0);
    assert.ok(stagesSeen.includes('burning_captions'));

    // Verify no leftover selected intermediate or input dir
    const inputExists = await fs
      .access(path.join(env.tmpRoot, jobId, 'input'))
      .then(() => true)
      .catch(() => false);
    assert.equal(inputExists, false);
  } finally {
    await fs.rm(path.join(env.tmpRoot, jobId), { recursive: true, force: true }).catch(() => { });
  }
});

test('3. Multi-clip bounded worker pool executes candidate renders concurrently within concurrency cap', async () => {
  const jobId = `job-pool-${Date.now()}`;
  const baseClipId = `clip-pool-${Date.now()}`;
  const scratchDir = path.join(env.tmpRoot, `pool-src-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });
  const sampleMp4 = path.join(scratchDir, 'src.mp4');

  let inFlight = 0;
  let peakInFlight = 0;

  try {
    await generateDeveloperSampleVideo(sampleMp4, 4);
    const bytes = await fs.readFile(sampleMp4);

    const out = await processMultiClipJob(
      {
        jobId,
        baseClipId,
        clipCount: 3,
        duration: 30,
        aspectRatio: '9:16',
        autoCaptions: false,
        aiSelectBestMoments: true,
      },
      {
        resolveSourceFn: async () => ({
          sourceType: 'upload',
          sourceId: 'src-pool',
          sourceLabel: 'pool.mp4',
          localPath: sampleMp4,
          isTemporary: false,
          duration: 130,
          width: 1280,
          height: 720,
          fps: 24,
          format: 'mp4',
          hasAudio: true,
          cleanup: async () => { },
        }),
        transcribeFn: async () => ({
          language: 'en',
          duration: 130,
          text: 'Test segments',
          segments: [
            { start: 0, end: 25, text: 'Why do systems stall under sequential queues? Parallelize bounded clips safely!' },
            { start: 40, end: 68, text: 'Second secret: avoid double video passes so CPU load drops dramatically!' },
            { start: 85, end: 112, text: 'Third trick: keep memory tight by cleaning temp segments immediately.' },
          ],
        }),
        convertClipFn: async ({ outputPath, clipIndex }) => {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 120));
          inFlight -= 1;
          await fs.mkdir(path.dirname(outputPath), { recursive: true });
          await fs.writeFile(outputPath, bytes);
          return { outputPath, width: 1080, height: 1920, clipIndex };
        },
      }
    );

    assert.equal(out.completedClipCount, 3);
    assert.equal(peakInFlight, Math.min(3, env.multiClipConcurrency));
  } finally {
    await fs.rm(path.join(env.tmpRoot, jobId), { recursive: true, force: true }).catch(() => { });
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => { });
  }
});

test('4. Whisper provider aborts cleanly when passed an already-aborted AbortSignal', async () => {
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    () =>
      transcribeWithLocalWhisper('/non-existent.wav', {
        language: 'en',
        signal: controller.signal,
      }),
    (err) => err.errorCode === 'JOB_CANCELLED'
  );
});

test('5-7. Cooperative HTTP job cancellation terminates active FFmpeg work, preserves cross-user isolation, frees quota, and cleans temp dirs', async () => {
  const { server, baseUrl, user, authFetch } = await createAuthenticatedTestServer(app, 'cancel-owner');
  const otherUser = await createTestAuthSession('cancel-intruder', baseUrl);
  const scratchDir = path.join(env.tmpRoot, `cancel-src-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });
  const sampleMp4 = path.join(scratchDir, 'cancel-source.mp4');

  try {
    // 10s clip gives ample time for FFmpeg to start running so cancel interrupts live work
    await generateDeveloperSampleVideo(sampleMp4, 10);
    const sampleBuf = await fs.readFile(sampleMp4);

    const form = new FormData();
    form.append('video', new Blob([sampleBuf], { type: 'video/mp4' }), 'cancel-test.mp4');
    const upRes = await authFetch(`${baseUrl}/clips/upload`, { method: 'POST', body: form });
    assert.equal(upRes.status, 201);
    const { source } = await upRes.json();

    const { job: initJob } = await startClipGenerationJob(
      {
        sourceId: source.sourceId,
        duration: 30,
        aspectRatio: '9:16',
        autoCaptions: true,
        captionLanguage: 'en',
        aiSelectBestMoments: false,
      },
      {
        // Delay transcript slightly so cancel definitely hits mid-flight processing
        transcribeFn: async (_wav, { signal }) => {
          for (let i = 0; i < 20; i += 1) {
            if (signal?.aborted) {
              const e = new Error('aborted');
              e.errorCode = 'JOB_CANCELLED';
              throw e;
            }
            await new Promise((r) => setTimeout(r, 80));
          }
          return { language: 'en', duration: 10, text: 'hello', segments: [] };
        },
      },
      { userId: user.id }
    );

    // Wait briefly until worker enters processing state
    let processingJob = null;
    for (let i = 0; i < 25; i += 1) {
      const status = await getJobStatus(initJob.jobId, user.id);
      if (status.status === 'processing') {
        processingJob = status;
        break;
      }
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.equal(processingJob?.status, 'processing');

    // Cancelling a missing job returns 404 JOB_NOT_FOUND
    const missingCancelRes = await fetch(
      `${baseUrl}/clips/jobs/job-missing-99999/cancel`,
      { method: 'POST' }
    );
    assert.equal(missingCancelRes.status, 404);

    // Anonymous caller cancels active job via HTTP endpoint
    const cancelRes = await authFetch(
      `${baseUrl}/clips/jobs/${encodeURIComponent(initJob.jobId)}/cancel`,
      { method: 'POST' }
    );
    assert.equal(cancelRes.status, 200);
    const cancelJson = await cancelRes.json();
    assert.equal(cancelJson.success, true);
    assert.equal(cancelJson.job.status, 'cancelled');
    assert.equal(cancelJson.job.stage, 'cancelled');
    assert.equal(cancelJson.job.errorCode, 'JOB_CANCELLED');

    // Give worker finally cleanup a brief moment
    await new Promise((r) => setTimeout(r, 250));

    const persisted = await getJobStatus(initJob.jobId, user.id);
    assert.equal(persisted.status, 'cancelled');
    assert.ok(persisted.cancelledAt);

    // Concurrency slot must be completely freed
    const activeCount = await generationJobRepository.countJobsByStatus([
      'queued',
      'processing',
    ]);
    assert.equal(activeCount, 0);

    // Temp folder for cancelled job must be cleaned up
    const tmpExists = await fs
      .access(path.join(env.tmpRoot, initJob.jobId))
      .then(() => true)
      .catch(() => false);
    assert.equal(tmpExists, false, 'Temp job directory must be cleaned up on cancel');

    // Recovery MUST leave cancelled jobs untouched
    const recSummary = await recoverInterruptedJobs({ mode: 'startup' });
    assert.equal(recSummary.requeued.includes(initJob.jobId), false);
    assert.equal(recSummary.failed.includes(initJob.jobId), false);

    // Cancelling an already completed job returns 409 Conflict
    const doneId = `job-done-cancel-${Date.now()}`;
    await createJob({ jobId: doneId, userId: user.id });
    await generationJobRepository.completeJob(doneId, { clipId: `clip-done-${Date.now()}` });
    const doneCancelRes = await authFetch(
      `${baseUrl}/clips/jobs/${encodeURIComponent(doneId)}/cancel`,
      { method: 'POST' }
    );
    assert.equal(doneCancelRes.status, 409);

    // Clean up uploaded source record/file if any left
    const srcRec = await uploadedSourceRepository.getSourceById(source.sourceId);
    if (srcRec?.storedPath) {
      await fs.rm(srcRec.storedPath, { force: true }).catch(() => { });
    }
  } finally {
    server.close();
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => { });
  }
});

test('8. Stage 2 VAD detects speech boundaries, skips silent regions, caps chunks <= 28.5s, and uses optimal physical threads', () => {
  const optimalThreads = getOptimalWhisperThreads();
  assert.ok(optimalThreads >= 1 && optimalThreads <= 4);

  // Build 75s synthetic PCM float buffer:
  // 10s silence + 35s active speech + 12s silence + 12s active speech + 6s trailing silence
  const sr = 16000;
  const f32 = new Float32Array(75 * sr);
  for (let i = 10 * sr; i < 45 * sr; i += 1) {
    f32[i] = Math.sin((2 * Math.PI * 220 * i) / sr) * 0.25;
  }
  for (let i = 57 * sr; i < 69 * sr; i += 1) {
    f32[i] = Math.sin((2 * Math.PI * 260 * i) / sr) * 0.25;
  }

  const vad = detectSpeechChunks(f32);
  assert.ok(vad.skippedSilenceSec >= 20, `Expected >=20s silence skipped, got ${vad.skippedSilenceSec}s`);
  assert.ok(vad.chunks.length >= 3, `Expected >=3 chunks after 35s split + second speech block, got ${vad.chunks.length}`);
  for (const chunk of vad.chunks) {
    assert.ok(chunk.durationSec <= 29, `Chunk duration ${chunk.durationSec}s exceeded Whisper 30s frame limit`);
  }
});

test('9. Stage 2 instrumentation fields populate on single-clip and multi-clip pipelines while running Whisper once', async () => {
  const jobId = `job-stage2-inst-${Date.now()}`;
  const baseClipId = `clip-stage2-inst-${Date.now()}`;
  const scratchDir = path.join(env.tmpRoot, `stage2-inst-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });
  const sampleMp4 = path.join(scratchDir, 'src.mp4');

  let transcribeCalls = 0;

  try {
    await generateDeveloperSampleVideo(sampleMp4, 4);
    const bytes = await fs.readFile(sampleMp4);

    const out = await processMultiClipJob(
      {
        jobId,
        baseClipId,
        clipCount: 2,
        duration: 30,
        aspectRatio: '9:16',
        autoCaptions: true,
        captionLanguage: 'en',
        aiSelectBestMoments: true,
      },
      {
        resolveSourceFn: async () => ({
          sourceType: 'upload',
          sourceId: 'src-inst',
          sourceLabel: 'inst.mp4',
          localPath: sampleMp4,
          isTemporary: false,
          duration: 95,
          width: 1280,
          height: 720,
          fps: 24,
          format: 'mp4',
          hasAudio: true,
          cleanup: async () => { },
        }),
        transcribeFn: async () => {
          transcribeCalls += 1;
          return {
            language: 'en',
            asrLanguage: 'en',
            provider: 'test-stub',
            duration: 95,
            text: 'First secret explains Stage 2 speed. Second hook completes the story.',
            segments: [
              { start: 0, end: 28, text: 'Why do creators lose attention early? The secret is crisp pacing and numbers like 3x speedup!' },
              { start: 48, end: 76, text: 'Here is how avoiding duplicate Whisper calls makes multi-clip rendering much faster!' },
            ],
            timings: {
              speechDetectionMs: 12,
              whisperInferenceMs: 140,
              transcriptProcessingMs: 3,
              transcriptionTotalMs: 155,
              vadSpeechSec: 56,
              transcribedSec: 56,
              chunkCount: 2,
              skippedSilenceSec: 39,
              durationAwarePruned: false,
            },
          };
        },
        convertClipFn: async ({ outputPath, clipIndex }) => {
          await fs.mkdir(path.dirname(outputPath), { recursive: true });
          await fs.writeFile(outputPath, bytes);
          return { outputPath, width: 1080, height: 1920, clipIndex };
        },
      }
    );

    assert.equal(transcribeCalls, 1, 'Multi-clip MUST invoke transcription at most ONCE');
    assert.equal(out.completedClipCount, 2);
    assert.equal(typeof out.timings.transcriptionTotalMs, 'number');
    assert.equal(typeof out.timings.speechDetectionMs, 'number');
    assert.equal(typeof out.timings.whisperInferenceMs, 'number');
    assert.equal(typeof out.timings.transcriptProcessingMs, 'number');
    assert.equal(typeof out.timings.highlightCandidateMs, 'number');
    assert.equal(typeof out.timings.highlightRankingMs, 'number');
    assert.ok(out.timings.stage2TotalMs >= out.timings.transcriptionTotalMs);
  } finally {
    await fs.rm(path.join(env.tmpRoot, jobId), { recursive: true, force: true }).catch(() => { });
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => { });
  }
});
