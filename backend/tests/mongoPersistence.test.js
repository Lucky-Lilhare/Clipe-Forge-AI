import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'path';
import {
  connectDatabase,
  disconnectDatabase,
  getDatabaseStatus,
} from '../src/config/database.js';
import { clipRepository } from '../src/repositories/clipRepository.js';
import { generationJobRepository } from '../src/repositories/generationJobRepository.js';
import { uploadedSourceRepository } from '../src/repositories/uploadedSourceRepository.js';
import { cleanupExpiredUploads } from '../src/services/providers/uploadFileProvider.js';
import { getTestMongoUri } from './setupTestDb.js';
import { env } from '../src/config/env.js';

test('1. Database connection checks, missing/invalid URI errors, and graceful shutdown/reconnect', async () => {
  assert.equal(getDatabaseStatus().status, 'connected');

  await assert.rejects(() => connectDatabase(''), /MONGODB_URI is missing/i);
  await assert.rejects(
    () => connectDatabase('http://not-mongo:27017/db'),
    /must start with mongodb/i
  );

  // Graceful disconnect & reconnect to isolated test DB
  await disconnectDatabase();
  assert.equal(getDatabaseStatus().status, 'disconnected');

  await connectDatabase(getTestMongoUri());
  assert.equal(getDatabaseStatus().status, 'connected');
});

test('2. GenerationJob repository CRUD and persistence across simulated restart', async () => {
  const jobId = `job-persist-${Date.now()}`;
  const created = await generationJobRepository.createJob({
    jobId,
    status: 'queued',
    progress: 0,
    stage: 'queued',
    message: 'Your video is queued...',
    sourceType: 'upload',
    sourceId: 'upload-persist-1',
  });
  assert.equal(created.jobId, jobId);

  const updated = await generationJobRepository.updateJob(jobId, {
    status: 'processing',
    stage: 'transcribing',
    progress: 40,
    message: 'Transcribing speech...',
  });
  assert.equal(updated.progress, 40);

  const completed = await generationJobRepository.completeJob(jobId, 'clip-persist-1');
  assert.equal(completed.status, 'completed');
  assert.equal(completed.progress, 100);
  assert.ok(completed.completedAt);

  const failedId = `job-persist-fail-${Date.now()}`;
  await generationJobRepository.createJob({ jobId: failedId });
  const failed = await generationJobRepository.failJob(failedId, 'Safe error');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, 'Safe error');

  // Simulate process restart by disconnecting and reconnecting Mongoose
  await disconnectDatabase();
  await connectDatabase(getTestMongoUri());

  const fetchedAfterRestart = await generationJobRepository.getJobById(jobId);
  assert.equal(fetchedAfterRestart.jobId, jobId);
  assert.equal(fetchedAfterRestart.status, 'completed');
  assert.equal(fetchedAfterRestart.clipId, 'clip-persist-1');
});

test('3. Clip repository CRUD (create, get, list, update, delete) and restart persistence', async () => {
  const clipId = `clip-repo-${Date.now()}`;
  const created = await clipRepository.createClip({
    clipId,
    jobId: 'job-repo-1',
    title: 'Persisted Short Clip',
    sourceType: 'upload',
    width: 1080,
    height: 1920,
    duration: 30,
    videoUrl: `/api/clips/${clipId}/video`,
    captionLanguage: 'en',
    captionRendered: true,
  });
  assert.equal(created.clipId, clipId);

  const updated = await clipRepository.updateClip(clipId, {
    title: 'Updated Short Clip',
  });
  assert.equal(updated.title, 'Updated Short Clip');

  // Simulate process restart
  await disconnectDatabase();
  await connectDatabase(getTestMongoUri());

  const fetched = await clipRepository.getClipById(clipId);
  assert.equal(fetched.title, 'Updated Short Clip');

  const allClips = await clipRepository.listClips();
  assert.ok(allClips.some((c) => c.clipId === clipId));

  const deleted = await clipRepository.deleteClip(clipId);
  assert.equal(deleted.clipId, clipId);
  assert.equal(await clipRepository.getClipById(clipId), null);
});

test('4. UploadedSource repository CRUD and expiration cleanup protects processing sources', async () => {
  const tmpDir = path.join(env.tmpRoot, `mongo-src-test-${Date.now()}`);
  await fs.mkdir(tmpDir, { recursive: true });

  const expiredFile = path.join(tmpDir, 'expired.mp4');
  const activeProcFile = path.join(tmpDir, 'processing.mp4');
  await fs.writeFile(expiredFile, 'dummy-expired');
  await fs.writeFile(activeProcFile, 'dummy-processing');

  try {
    const expiredId = `upload-exp-${Date.now()}`;
    const procId = `upload-proc-${Date.now()}`;

    await uploadedSourceRepository.createSource({
      sourceId: expiredId,
      originalFilename: 'expired.mp4',
      safeFilename: 'expired.mp4',
      storedPath: expiredFile,
      sizeBytes: 13,
      duration: 10,
      width: 640,
      height: 360,
      status: 'active',
      expiresAt: new Date(Date.now() - 10000),
    });

    await uploadedSourceRepository.createSource({
      sourceId: procId,
      originalFilename: 'processing.mp4',
      safeFilename: 'processing.mp4',
      storedPath: activeProcFile,
      sizeBytes: 16,
      duration: 10,
      width: 640,
      height: 360,
      status: 'processing',
      expiresAt: new Date(Date.now() - 10000),
    });

    const cleanedCount = await cleanupExpiredUploads();
    assert.ok(cleanedCount >= 1);

    const expRecord = await uploadedSourceRepository.getSourceById(expiredId);
    assert.equal(expRecord, null, 'Expired uploaded source record must be deleted by cleanup');
    const expExists = await fs.access(expiredFile).then(() => true).catch(() => false);
    assert.equal(expExists, false, 'Expired active file should be deleted');

    const procRecord = await uploadedSourceRepository.getSourceById(procId);
    assert.equal(procRecord.status, 'processing');
    const procExists = await fs.access(activeProcFile).then(() => true).catch(() => false);
    assert.equal(procExists, true, 'Processing file must NOT be deleted by expiration cleanup');

    await uploadedSourceRepository.deleteSource(expiredId);
    await uploadedSourceRepository.deleteSource(procId);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
