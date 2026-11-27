import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'path';
import http from 'node:http';
import { execFile } from 'child_process';
import { promisify } from 'util';
import app from '../src/app.js';
import {
  JOB_STAGE_CONFIG,
  createJob,
  updateJobStage,
  completeJob,
  failJob,
  getJobStatus,
  sanitizeJobError,
} from '../src/services/jobManager.js';
import { startClipGenerationJob } from '../src/services/clipService.js';
import { hasRegisteredUpload } from '../src/services/providers/uploadFileProvider.js';
import { detectFfmpegCapabilities } from '../src/services/ffmpegService.js';
import { env } from '../src/config/env.js';
import { createAuthenticatedTestServer } from './setupTestDb.js';

const execFileAsync = promisify(execFile);

function startTestServer() {
  return createAuthenticatedTestServer(app, 'jobmgr');
}

async function createSpokenSampleMp4(outputPath) {
  const caps = await detectFfmpegCapabilities();
  const ffmpegBin = caps.ffmpeg.path;

  await execFileAsync(ffmpegBin, [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=c=0x161938:s=640x360:d=4:r=24',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=44100:duration=4',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    outputPath,
  ]);
}

async function pollJobUntilDone(baseUrl, jobId, authFetch = fetch, timeoutMs = 60000) {
  const started = Date.now();
  const observedStages = [];

  while (Date.now() - started < timeoutMs) {
    const res = await authFetch(`${baseUrl}/clips/jobs/${encodeURIComponent(jobId)}`);
    const data = await res.json();
    const job = data.job;
    if (observedStages[observedStages.length - 1] !== job.stage) {
      observedStages.push(job.stage);
    }
    if (job.status === 'completed' || job.status === 'failed') {
      return { res, data, job, observedStages };
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  throw new Error(`Timed out waiting for job ${jobId}`);
}

test('1-2. Job creation, stage progress values, valid transitions, and error sanitization', async () => {
  const jobId = `job-unit-${Date.now()}`;
  const created = await createJob({ jobId, clipId: 'clip-unit-1' });
  assert.equal(created.status, 'queued');
  assert.equal(created.progress, 0);
  assert.equal(created.stage, 'queued');

  const expectedStages = [
    ['resolving_source', 5],
    ['probing_video', 10],
    ['extracting_audio', 20],
    ['transcribing', 40],
    ['selecting_highlight', 50],
    ['extracting_clip', 65],
    ['generating_captions', 75],
    ['burning_captions', 90],
    ['finalizing', 95],
  ];

  for (const [stage, progress] of expectedStages) {
    const updated = await updateJobStage(jobId, stage);
    assert.equal(updated.status, 'processing');
    assert.equal(updated.stage, stage);
    assert.equal(updated.progress, progress);
  }

  assert.throws(() => updateJobStage(jobId, 'unknown_stage'), /Invalid processing job stage/);

  const done = await completeJob(jobId, 'clip-unit-1');
  assert.equal(done.status, 'completed');
  assert.equal(done.progress, 100);
  assert.equal(done.clipId, 'clip-unit-1');

  const failedId = `job-unit-fail-${Date.now()}`;
  await createJob({ jobId: failedId, clipId: 'clip-unit-fail' });
  const failed = await failJob(
    failedId,
    new Error('FFmpeg failed on C:\\Users\\secret\\backend\\tmp\\file.mp4\n    at Object.run (server.js:12)')
  );
  assert.equal(failed.status, 'failed');
  assert.equal(failed.progress, 100);
  assert.equal(failed.stage, 'failed');
  assert.equal(failed.error.includes('C:\\Users'), false);
  assert.equal(failed.error.includes('server.js:12'), false);
  assert.ok(sanitizeJobError('/var/tmp/secret/video.mp4 failed').includes('[server-path]'));
});

test('3. Unknown job ID returns HTTP 404', async () => {
  await assert.rejects(
    () => getJobStatus('job-does-not-exist-999'),
    (err) => err.statusCode === 404
  );

  const { server, baseUrl, authFetch } = await startTestServer();
  try {
    const res = await authFetch(`${baseUrl}/clips/jobs/job-does-not-exist-999`);
    const data = await res.json();
    assert.equal(res.status, 404);
    assert.equal(data.success, false);
  } finally {
    server.close();
  }
});

test('4-6 & 9-14. Async startClipGenerationJob: 202 queued -> processing -> completed, Whisper once, Captions ON/OFF, upload cleanup & failure cleanup', async () => {
  const scratchDir = path.join(env.tmpRoot, `async-job-fixtures-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });
  const sampleMp4 = path.join(scratchDir, 'async-sample.mp4');
  await createSpokenSampleMp4(sampleMp4);

  const { server, baseUrl, user, authFetch } = await startTestServer();
  const createdClipIds = [];

  try {
    // Upload a real video via multipart endpoint
    const buf = await fs.readFile(sampleMp4);
    const form = new FormData();
    form.append('video', new Blob([buf], { type: 'video/mp4' }), 'async-sample.mp4');
    const upRes = await authFetch(`${baseUrl}/clips/upload`, { method: 'POST', body: form });
    const { source: src1 } = await upRes.json();
    assert.equal(upRes.status, 201);

    // Start async job directly with Whisper spy to verify single call + stage progression
    let whisperCalls = 0;
    const stagesSeen = [];
    const { job: initialJob } = await startClipGenerationJob(
      {
        sourceId: src1.sourceId,
        duration: 30,
        aspectRatio: '9:16',
        autoCaptions: true,
        captionLanguage: 'en',
        aiSelectBestMoments: true,
      },
      {
        transcribeFn: async () => {
          whisperCalls += 1;
          return {
            language: 'en',
            asrLanguage: 'en',
            provider: 'test-stub',
            duration: 4,
            text: 'Async job captions test.',
            segments: [{ start: 0.2, end: 3.5, text: 'Async job captions test.' }],
          };
        },
      },
      { userId: user.id }
    );

    assert.equal(initialJob.status, 'queued');
    assert.equal(initialJob.progress, 0);
    assert.equal(initialJob.stage, 'queued');

    // Poll job status until completed
    let latest = initialJob;
    while (latest.status === 'queued' || latest.status === 'processing') {
      await new Promise((r) => setTimeout(r, 80));
      latest = await getJobStatus(initialJob.jobId);
      if (stagesSeen[stagesSeen.length - 1] !== latest.stage) {
        stagesSeen.push(latest.stage);
      }
    }

    assert.equal(latest.status, 'completed');
    assert.equal(latest.progress, 100);
    assert.equal(whisperCalls, 1);
    assert.ok(latest.clipId);
    createdClipIds.push(latest.clipId);
    assert.equal(await hasRegisteredUpload(src1.sourceId), false, 'Uploaded file must be cleaned up');

    // Verify completed clip metadata & video streaming
    const clipRes = await authFetch(`${baseUrl}/clips/${latest.clipId}`);
    const { clip } = await clipRes.json();
    assert.equal(clip.captions, true);
    assert.equal(clip.captionRendered, true);
    assert.equal(clip.width, 1080);
    assert.equal(clip.height, 1920);

    const videoRes = await authFetch(`${baseUrl}/clips/${latest.clipId}/video`);
    assert.equal(videoRes.status, 200);
    assert.equal(videoRes.headers.get('content-type'), 'video/mp4');

    // Test Captions OFF async job over HTTP POST -> 202 -> poll -> completed
    const form2 = new FormData();
    form2.append('video', new Blob([buf], { type: 'video/mp4' }), 'async-off.mp4');
    const upRes2 = await authFetch(`${baseUrl}/clips/upload`, { method: 'POST', body: form2 });
    const { source: src2 } = await upRes2.json();

    const genRes2 = await authFetch(`${baseUrl}/clips/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceId: src2.sourceId,
        duration: 30,
        aspectRatio: '9:16',
        autoCaptions: false,
        captionLanguage: null,
        aiSelectBestMoments: false,
        startTime: 0,
      }),
    });
    assert.equal(genRes2.status, 202);
    const genJson2 = await genRes2.json();
    assert.equal(genJson2.job.status, 'queued');

    const { job: doneJob2 } = await pollJobUntilDone(baseUrl, genJson2.job.jobId, authFetch);
    assert.equal(doneJob2.status, 'completed');
    assert.equal(doneJob2.progress, 100);
    createdClipIds.push(doneJob2.clipId);

    const clipRes2 = await authFetch(`${baseUrl}/clips/${doneJob2.clipId}`);
    const { clip: clip2 } = await clipRes2.json();
    assert.equal(clip2.captions, false);
    assert.equal(clip2.captionLanguage, null);
    assert.equal(clip2.captionRendered, false);
    assert.equal(await hasRegisteredUpload(src2.sourceId), false);

    // Test failure case + temp upload cleanup on failure
    const form3 = new FormData();
    form3.append('video', new Blob([buf], { type: 'video/mp4' }), 'async-fail.mp4');
    const upRes3 = await authFetch(`${baseUrl}/clips/upload`, { method: 'POST', body: form3 });
    const { source: src3 } = await upRes3.json();

    const { job: failInit } = await startClipGenerationJob(
      {
        sourceId: src3.sourceId,
        duration: 30,
        aspectRatio: '9:16',
        autoCaptions: true,
        captionLanguage: 'en',
        aiSelectBestMoments: true,
      },
      {
        transcribeFn: async () => {
          throw new Error('Simulated Whisper failure at C:\\Users\\secret\\tmp\\audio.wav');
        },
      },
      { userId: user.id }
    );

    const { res: failPollRes, data: failPollData, job: failedJob } =
      await pollJobUntilDone(baseUrl, failInit.jobId, authFetch);
    assert.equal(failPollRes.status, 200);
    assert.equal(failPollData.success, false);
    assert.equal(failedJob.status, 'failed');
    assert.equal(failedJob.progress, 100);
    assert.equal(failedJob.stage, 'failed');
    assert.equal(failedJob.error.includes('C:\\Users'), false, 'No path leaks in failed job');
    assert.equal(await hasRegisteredUpload(src3.sourceId), false, 'Uploaded file cleaned up after failure');
  } finally {
    for (const cid of createdClipIds) {
      await authFetch(`${baseUrl}/clips/${cid}`, { method: 'DELETE' }).catch(() => {});
    }
    server.close();
    await fs.rm(scratchDir, { recursive: true, force: true });
  }
});
