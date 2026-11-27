import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'path';
import app from '../src/app.js';
import { env } from '../src/config/env.js';
import { connectDatabase, disconnectDatabase } from '../src/config/database.js';
import { clipRepository } from '../src/repositories/clipRepository.js';
import { generationJobRepository } from '../src/repositories/generationJobRepository.js';
import { generateDeveloperSampleVideo } from '../src/services/ffmpegService.js';
import {
  createJob,
  completeJob,
  getJobStatus,
  recoverInterruptedJobs,
  tryClaimAndRunJob,
  updateJobMetadata,
  updateJobStage,
} from '../src/services/jobManager.js';
import {
  executeStoredJob,
  startClipRegenerationJob,
} from '../src/services/clipService.js';
import { storageService, buildClipStorageKey } from '../src/services/storage/storageService.js';
import { createJobDirectories } from '../src/utils/fileUtils.js';
import {
  createAuthenticatedTestServer,
  createSafeTestServer,
  getTestMongoUri,
} from './setupTestDb.js';

async function pollUntilTerminal(jobId, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = await getJobStatus(jobId);
    if (job.status === 'completed' || job.status === 'failed') {
      return job;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

test('1. Duplicate worker claim prevention & periodic heartbeat updates during long processing', async () => {
  const jobId = `job-rec-dup-${Date.now()}`;
  await createJob({
    jobId,
    clipId: `clip-rec-dup-${Date.now()}`,
    jobType: 'generate',
    requestPayload: { youtubeUrl: 'https://www.youtube.com/watch?v=9bZkp7q19f0', duration: 30 },
  });

  let workerExecutions = 0;
  let capturedHeartbeatStart = null;
  let capturedHeartbeatLater = null;

  const slowWorker = async (onProgress) => {
    workerExecutions += 1;
    const j1 = await generationJobRepository.getJobById(jobId);
    capturedHeartbeatStart = new Date(j1.lastHeartbeatAt).getTime();

    await new Promise((r) => setTimeout(r, 320));
    await onProgress('transcribing');

    const j2 = await generationJobRepository.getJobById(jobId);
    capturedHeartbeatLater = new Date(j2.lastHeartbeatAt).getTime();

    await completeJob(jobId, {
      clipId: `clip-rec-dup-out-${Date.now()}`,
      clipIds: [`clip-rec-dup-out-${Date.now()}`],
      completedClipCount: 1,
    });
  };

  // Race two concurrent workers on the exact same jobId
  const [resA, resB] = await Promise.all([
    tryClaimAndRunJob(jobId, slowWorker, {
      workerId: 'worker-A',
      heartbeatIntervalMs: 80,
    }),
    tryClaimAndRunJob(jobId, slowWorker, {
      workerId: 'worker-B',
      heartbeatIntervalMs: 80,
    }),
  ]);

  assert.equal(workerExecutions, 1, 'Only ONE worker must execute the job');
  assert.equal(Number(resA.claimed) + Number(resB.claimed), 1);

  const winner = resA.claimed ? resA.job : resB.job;
  assert.equal(winner.status, 'completed');
  assert.equal(winner.attempt, 1);
  assert.ok(winner.startedAt);
  assert.ok(winner.completedAt);
  assert.ok(capturedHeartbeatLater > capturedHeartbeatStart, 'Heartbeat must advance during work');

  // Calling claim again on an already-completed job must never reprocess it
  const thirdAttempt = await tryClaimAndRunJob(jobId, slowWorker, { workerId: 'worker-C' });
  assert.equal(thirdAttempt.claimed, false);
  assert.equal(workerExecutions, 1);

  await generationJobRepository.updateJob(jobId, { status: 'completed' }).catch(() => {});
});

test('2-4. Restart recovery: queued job resumes, exhausted processing job fails cleanly with orphan tmp cleanup, completed job stays untouched', async () => {
  const queuedId = `job-rec-queued-${Date.now()}`;
  const interruptedFailId = `job-rec-int-${Date.now()}`;
  const completedId = `job-rec-done-${Date.now()}`;
  const scratchDir = path.join(env.tmpRoot, `rec-test-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });

  // Active job temp dir that recovery MUST NEVER delete
  const protectedActiveId = `job-active-safe-${Date.now()}`;
  const { inputDir: activeInDir } = await createJobDirectories(protectedActiveId);
  const activeMarkerFile = path.join(activeInDir, 'active-marker.txt');
  await fs.writeFile(activeMarkerFile, 'active-work');

  // Orphaned temp dir for interrupted job that MUST be cleaned up
  const { inputDir: orphanInDir } = await createJobDirectories(interruptedFailId);
  await fs.writeFile(path.join(orphanInDir, 'partial.wav'), 'junk');

  let completedRuns = 0;

  try {
    // A. Queued job (simulated from before crash)
    await createJob({
      jobId: queuedId,
      clipId: `clip-rec-q-${Date.now()}`,
      jobType: 'generate',
      requestPayload: {
        youtubeUrl: 'https://www.youtube.com/watch?v=9bZkp7q19f0',
        duration: 30,
        aspectRatio: '9:16',
        autoCaptions: false,
        aiSelectBestMoments: true,
      },
    });

    // B. Interrupted processing job whose maxAttempts is exhausted (cannot safely retry)
    await createJob({
      jobId: interruptedFailId,
      clipId: `clip-rec-int-${Date.now()}`,
      jobType: 'generate',
      maxAttempts: 2,
      requestPayload: null,
    });
    await generationJobRepository.claimQueuedJob(interruptedFailId, { workerId: 'dead-worker' });
    await updateJobStage(interruptedFailId, 'extracting_audio');
    await generationJobRepository.updateJob(interruptedFailId, { attempt: 2 });

    // C. Already completed job
    await createJob({
      jobId: completedId,
      clipId: `clip-rec-done-${Date.now()}`,
    });
    await generationJobRepository.claimQueuedJob(completedId, { workerId: 'done-worker' });
    const doneOriginal = await completeJob(completedId, `clip-rec-done-${Date.now()}`);

    // Simulate process restart via MongoDB disconnect & reconnect
    await disconnectDatabase();
    await connectDatabase(getTestMongoUri());

    // Spy executor to verify queued job gets resumed & completed job is NEVER called
    let resumedIds = [];
    const mockResumeExecutor = async (job, onProgress) => {
      if (job.jobId === completedId) completedRuns += 1;
      resumedIds.push(job.jobId);
      await onProgress('selecting_highlight');
      await completeJob(job.jobId, {
        clipId: job.clipId,
        clipIds: [job.clipId],
        completedClipCount: 1,
      });
    };

    const recovery = await recoverInterruptedJobs({
      mode: 'startup',
      resumeExecutor: mockResumeExecutor,
    });

    assert.ok(recovery.resumedQueued.includes(queuedId));
    assert.ok(recovery.failed.includes(interruptedFailId));
    assert.equal(completedRuns, 0, 'Completed job must NEVER be reprocessed');

    // Wait for resumed queued job background worker to finish
    const resumedDone = await pollUntilTerminal(queuedId);
    assert.equal(resumedDone.status, 'completed');
    assert.equal(resumedDone.attempt, 1);
    assert.ok(resumedIds.includes(queuedId));

    // Interrupted job is now failed with clean errorCode & cleaned temp directory
    const failedDoc = await getJobStatus(interruptedFailId);
    assert.equal(failedDoc.status, 'failed');
    assert.equal(failedDoc.errorCode, 'JOB_INTERRUPTED');
    assert.ok(failedDoc.failedAt);
    assert.equal(failedDoc.progress, 100);
    const orphanExists = await fs
      .access(path.join(env.tmpRoot, interruptedFailId))
      .then(() => true)
      .catch(() => false);
    assert.equal(orphanExists, false, 'Orphaned temp dir of interrupted job must be removed');

    // Completed job unchanged
    const completedCheck = await getJobStatus(completedId);
    assert.equal(completedCheck.status, 'completed');
    assert.equal(completedCheck.attempt, doneOriginal.attempt);

    // Active unrelated temp file untouched
    assert.equal(
      await fs.access(activeMarkerFile).then(() => true).catch(() => false),
      true
    );
  } finally {
    await fs.rm(path.join(env.tmpRoot, protectedActiveId), { recursive: true, force: true }).catch(() => {});
    await fs.rm(path.join(env.tmpRoot, interruptedFailId), { recursive: true, force: true }).catch(() => {});
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('5-6. Stale job detection & multi-clip partial progress preservation when stalled/failed', async () => {
  const staleId = `job-rec-stale-${Date.now()}`;
  const partialStaleId = `job-rec-partial-stale-${Date.now()}`;

  const { inputDir: staleInDir } = await createJobDirectories(staleId);
  await fs.writeFile(path.join(staleInDir, 'orphan.wav'), 'stale-audio');

  try {
    // 1. Stale job with expired heartbeat & exhausted attempts
    await createJob({
      jobId: staleId,
      clipId: `clip-stale-${Date.now()}`,
      maxAttempts: 1,
    });
    await generationJobRepository.claimQueuedJob(staleId, { workerId: 'hung-worker' });
    await generationJobRepository.updateJob(staleId, {
      stage: 'transcribing',
      progress: 40,
      lastHeartbeatAt: new Date(Date.now() - 300000),
    });

    // 2. Stale multi-clip job that already completed 1 clip before stalling
    const savedClipId = `clip-partial-kept-${Date.now()}`;
    await createJob({
      jobId: partialStaleId,
      requestedClipCount: 3,
      maxAttempts: 2,
    });
    await generationJobRepository.claimQueuedJob(partialStaleId, { workerId: 'hung-worker-2' });
    await updateJobMetadata(partialStaleId, {
      completedClipCount: 1,
      clipIds: [savedClipId],
      clipId: savedClipId,
      stage: 'processing_clip_2',
      progress: 65,
    });
    await generationJobRepository.updateJob(partialStaleId, {
      lastHeartbeatAt: new Date(Date.now() - 300000),
    });

    const summary = await recoverInterruptedJobs({
      mode: 'stale',
      staleTimeoutMs: 60000,
    });

    assert.ok(summary.failed.includes(staleId));
    assert.ok(summary.failed.includes(partialStaleId));

    const s1 = await getJobStatus(staleId);
    assert.equal(s1.status, 'failed');
    assert.equal(s1.errorCode, 'STALE_JOB_TIMEOUT');
    assert.equal(
      await fs.access(path.join(env.tmpRoot, staleId)).then(() => true).catch(() => false),
      false,
      'Stale job temp dir cleaned'
    );

    const s2 = await getJobStatus(partialStaleId);
    assert.equal(s2.status, 'failed');
    assert.equal(s2.errorCode, 'STALE_JOB_TIMEOUT');
    assert.equal(s2.partialFailure, true);
    assert.equal(s2.completedClipCount, 1);
    assert.deepEqual(s2.clipIds, [savedClipId]);
    assert.equal(s2.progress, 65, 'Completed partial progress preserved safely');
  } finally {
    await fs.rm(path.join(env.tmpRoot, staleId), { recursive: true, force: true }).catch(() => {});
    await fs.rm(path.join(env.tmpRoot, partialStaleId), { recursive: true, force: true }).catch(() => {});
  }
});

test('7-10. API job endpoint exposes persisted fields safely; failed regeneration preserves parent clip & streamability across restart', async () => {
  const { server, baseUrl, user, authFetch } = await createAuthenticatedTestServer(app, 'rec-api');
  const scratchDir = path.join(env.tmpRoot, `rec-api-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });
  const sampleMp4 = path.join(scratchDir, 'parent-stream.mp4');
  const parentId = `clip-rec-parent-${Date.now()}`;
  let storageKey = null;

  try {
    await generateDeveloperSampleVideo(sampleMp4, 4);
    const saved = await storageService.saveFile({
      sourcePath: sampleMp4,
      storageKey: buildClipStorageKey(parentId, 'video.mp4', user.id),
      contentType: 'video/mp4',
    });
    storageKey = saved.storageKey;

    await clipRepository.createClip({
      clipId: parentId,
      userId: user.id,
      jobId: `job-rec-parent-${Date.now()}`,
      title: 'Parent Stream Clip',
      sourceType: 'upload',
      width: 640,
      height: 360,
      duration: 4,
      videoUrl: `/api/clips/${parentId}/video`,
      videoStorageProvider: 'local',
      videoStorageKey: storageKey,
      videoMimeType: 'video/mp4',
      videoSizeBytes: saved.sizeBytes,
    });

    // Trigger regeneration job that fails mid-flight (Whisper error with sensitive path)
    const { job: failInit2 } = await startClipRegenerationJob(
      parentId,
      { duration: 30, autoCaptions: true, captionLanguage: 'hi' },
      {
        transcribeFn: async () => {
          throw new Error('Whisper failed at C:\\Users\\admin\\secret\\audio.wav\n  at whisper.js:9');
        },
      },
      { userId: user.id }
    );

    const failed2 = await pollUntilTerminal(failInit2.jobId);
    assert.equal(failed2.status, 'failed');
    assert.ok(failed2.failedAt);
    assert.equal(failed2.errorCode, 'PROCESSING_FAILED');
    assert.equal(failed2.errorMessage.includes('C:\\Users'), false);

    // Check API response shape & persisted restart survival
    await disconnectDatabase();
    await connectDatabase(getTestMongoUri());

    const apiJobRes = await authFetch(`${baseUrl}/clips/jobs/${failInit2.jobId}`);
    const apiJobJson = await apiJobRes.json();
    assert.equal(apiJobRes.status, 200);
    assert.equal(apiJobJson.job.id, failInit2.jobId);
    assert.equal(apiJobJson.job.attempt, 1);
    assert.ok(apiJobJson.job.startedAt);
    assert.ok(apiJobJson.job.lastHeartbeatAt);
    assert.ok(apiJobJson.job.failedAt);
    assert.equal(apiJobJson.job.errorCode, 'PROCESSING_FAILED');
    assert.equal(Object.hasOwn(apiJobJson.job, 'workerId'), false, 'workerId must not be exposed');
    assert.equal(Object.hasOwn(apiJobJson.job, 'requestPayload'), false);

    // Parent clip remains completely intact and streamable
    const parentStreamRes = await authFetch(`${baseUrl}/clips/${parentId}/video`);
    assert.equal(parentStreamRes.status, 200);
    assert.equal((await parentStreamRes.arrayBuffer()).byteLength, saved.sizeBytes);
  } finally {
    await authFetch(`${baseUrl}/clips/${parentId}`, { method: 'DELETE' }).catch(() => {});
    if (storageKey) {
      await storageService.cleanupFile(storageKey).catch(() => {});
    }
    server.close();
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => {});
  }
});
