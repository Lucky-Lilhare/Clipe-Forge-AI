import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'path';
import app from '../src/app.js';
import { env } from '../src/config/env.js';
import { Clip } from '../src/models/Clip.js';
import { GenerationJob } from '../src/models/GenerationJob.js';
import { UploadedSource } from '../src/models/UploadedSource.js';
import { clipRepository } from '../src/repositories/clipRepository.js';
import { generationJobRepository } from '../src/repositories/generationJobRepository.js';
import { uploadedSourceRepository } from '../src/repositories/uploadedSourceRepository.js';
import { generateDeveloperSampleVideo } from '../src/services/ffmpegService.js';
import { createJob } from '../src/services/jobManager.js';
import {
  buildClipStorageKey,
  getStorageProvider,
  registerStorageProvider,
  storageService,
} from '../src/services/storage/storageService.js';
import { createCloudinaryStorageProvider } from '../src/services/storage/cloudinaryStorageProvider.js';
import {
  cleanupClipAndAssociatedData,
  cleanupDownloadedClip,
  cleanupExpiredTempData,
} from '../src/services/tempCleanupService.js';
import { createSafeTestServer } from './setupTestDb.js';

async function pollUntilTerminal(baseUrl, jobId, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${baseUrl}/clips/jobs/${encodeURIComponent(jobId)}`);
    const data = await res.json();
    if (
      data?.job?.status === 'completed' ||
      data?.job?.status === 'failed' ||
      data?.job?.status === 'cancelled'
    ) {
      return data.job;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

test('1. Anonymous API operates end-to-end without authentication and retires /api/auth endpoints', async () => {
  const { server, baseUrl } = await createSafeTestServer(app);
  try {
    // /api/auth routes are retired
    const authRes = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'a@b.com', password: 'password123' }),
    });
    assert.equal(authRes.status, 404);

    // Anonymous GET /api/clips succeeds without Authorization or cookies
    const clipsRes = await fetch(`${baseUrl}/clips`);
    assert.equal(clipsRes.status, 200);
    const clipsJson = await clipsRes.json();
    assert.equal(clipsJson.success, true);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('2. Uploaded video flow deletes raw upload source immediately after processing and cleans clip/job after download', async () => {
  const { server, baseUrl } = await createSafeTestServer(app);
  const scratchDir = path.join(env.tmpRoot, `anon-up-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });
  const sampleMp4 = path.join(scratchDir, 'anon-upload.mp4');

  try {
    await generateDeveloperSampleVideo(sampleMp4, 4);
    const fileBuf = await fs.readFile(sampleMp4);
    const form = new FormData();
    form.append('video', new Blob([fileBuf], { type: 'video/mp4' }), 'anon-upload.mp4');

    const upRes = await fetch(`${baseUrl}/clips/upload`, {
      method: 'POST',
      body: form,
    });
    assert.equal(upRes.status, 201);
    const { source } = await upRes.json();
    assert.ok(source.sourceId);

    const savedSrc = await uploadedSourceRepository.getSourceById(source.sourceId);
    assert.ok(savedSrc?.storedPath);
    assert.equal(Object.hasOwn(savedSrc, 'userId'), false, 'No userId stored on temporary source');

    const genRes = await fetch(`${baseUrl}/clips/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceId: source.sourceId,
        duration: 30,
        aspectRatio: '9:16',
        autoCaptions: false,
        aiSelectBestMoments: false,
      }),
    });
    assert.equal(genRes.status, 202);
    const { job } = await genRes.json();
    assert.equal(Object.hasOwn(job, 'userId'), false);

    const doneJob = await pollUntilTerminal(baseUrl, job.jobId);
    assert.equal(doneJob.status, 'completed');
    const clipId = doneJob.clipId;

    // Uploaded raw source file and UploadedSource DB record MUST be cleaned up right after processing
    const uploadStillExists = await fs
      .access(savedSrc.storedPath)
      .then(() => true)
      .catch(() => false);
    assert.equal(uploadStillExists, false, 'Raw uploaded video must be deleted after generation');
    assert.equal(await uploadedSourceRepository.getSourceById(source.sourceId), null);

    // Preview does NOT delete temporary clip
    const previewRes = await fetch(`${baseUrl}/clips/${encodeURIComponent(clipId)}/video`);
    assert.equal(previewRes.status, 200);
    await previewRes.arrayBuffer();
    const dbClip = await clipRepository.getClipById(clipId);
    assert.ok(dbClip);
    assert.equal(Object.hasOwn(dbClip, 'userId'), false, 'No userId stored on Clip');
    assert.ok(dbClip.expiresAt instanceof Date);

    // Download (?download=1) streams complete MP4 and deletes temporary clip, media, and job DB record
    const dlRes = await fetch(`${baseUrl}/clips/${encodeURIComponent(clipId)}/video?download=1`);
    assert.equal(dlRes.status, 200);
    const dlBuf = await dlRes.arrayBuffer();
    assert.equal(dlBuf.byteLength, dbClip.videoSizeBytes);

    await new Promise((r) => setTimeout(r, 250));
    assert.equal(await clipRepository.getClipById(clipId), null);
    assert.equal(await generationJobRepository.getJobById(job.jobId), null);
    assert.equal(
      await storageService.fileExists(dbClip.videoStorageKey, { providerName: 'local' }),
      false
    );
  } finally {
    await new Promise((r) => server.close(r));
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('3. TTL expiration cleanup removes abandoned clips, jobs, and sources (local + Cloudinary) without touching active jobs, and is idempotent', async () => {
  const scratchDir = path.join(env.tmpRoot, `anon-ttl-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });
  const sampleMp4 = path.join(scratchDir, 'ttl.mp4');

  const cloudAssets = new Map();
  let destroyCount = 0;
  const mockCloudClient = {
    config() {},
    api: {
      async resource(publicId) {
        const item = cloudAssets.get(publicId);
        if (!item) {
          const e = new Error('Not found');
          e.http_code = 404;
          throw e;
        }
        return { public_id: publicId, bytes: item.length, format: 'mp4', secure_url: `https://cdn.test/${publicId}.mp4` };
      },
    },
    uploader: {
      async upload(src, opts) {
        const buf = await fs.readFile(src);
        cloudAssets.set(opts.public_id, buf);
        return { public_id: opts.public_id, bytes: buf.length, format: 'mp4', secure_url: `https://cdn.test/${opts.public_id}.mp4` };
      },
      async destroy(publicId) {
        destroyCount += 1;
        const existed = cloudAssets.delete(publicId);
        return { result: existed ? 'ok' : 'not found' };
      },
    },
    url: (p) => `https://cdn.test/${p}.mp4`,
  };

  const prevCloudProvider = getStorageProvider('cloudinary');
  const mockCloudProvider = createCloudinaryStorageProvider({
    cloudName: 'demo',
    apiKey: 'k',
    apiSecret: 's',
    folder: 'clipforge',
    cloudinaryClient: mockCloudClient,
  });
  registerStorageProvider('cloudinary', mockCloudProvider);

  const expiredJobId = `job-ttl-exp-${Date.now()}`;
  const activeJobId = `job-ttl-act-${Date.now()}`;
  const expiredClipId = `clip-ttl-exp-${Date.now()}`;
  const cloudClipId = `clip-ttl-cld-${Date.now()}`;
  const activeClipId = `clip-ttl-act-${Date.now()}`;

  try {
    await generateDeveloperSampleVideo(sampleMp4, 3);

    // 1. Expired local clip & terminal job
    const localKey = buildClipStorageKey(expiredClipId, 'video.mp4');
    const savedLocal = await storageService.saveFile({
      providerName: 'local',
      sourcePath: sampleMp4,
      storageKey: localKey,
    });
    await Clip.create({
      clipId: expiredClipId,
      jobId: expiredJobId,
      title: 'Expired Local Clip',
      width: 1080,
      height: 1920,
      duration: 3,
      videoUrl: `/api/clips/${expiredClipId}/video`,
      videoStorageProvider: 'local',
      videoStorageKey: savedLocal.storageKey,
      expiresAt: new Date(Date.now() - 60000),
    });
    await GenerationJob.create({
      jobId: expiredJobId,
      clipId: expiredClipId,
      status: 'completed',
      stage: 'completed',
      progress: 100,
      expiresAt: new Date(Date.now() - 60000),
    });

    // 2. Expired Cloudinary clip
    const cloudKey = buildClipStorageKey(cloudClipId, 'video.mp4');
    const savedCloud = await storageService.saveFile({
      providerName: 'cloudinary',
      sourcePath: sampleMp4,
      storageKey: cloudKey,
    });
    await Clip.create({
      clipId: cloudClipId,
      jobId: `${expiredJobId}-cld`,
      title: 'Expired Cloudinary Clip',
      width: 1080,
      height: 1920,
      duration: 3,
      videoUrl: `/api/clips/${cloudClipId}/video`,
      videoStorageProvider: 'cloudinary',
      videoStorageKey: savedCloud.storageKey,
      expiresAt: new Date(Date.now() - 60000),
    });

    // 3. Expired unused UploadedSource
    const strayUploadPath = path.join(env.uploadsDir, `stray-${Date.now()}.mp4`);
    await fs.mkdir(env.uploadsDir, { recursive: true });
    await fs.writeFile(strayUploadPath, 'stale-upload');
    await UploadedSource.create({
      sourceId: `src-ttl-exp-${Date.now()}`,
      originalFilename: 'stale.mp4',
      safeFilename: path.basename(strayUploadPath),
      storedPath: strayUploadPath,
      duration: 3,
      width: 1280,
      height: 720,
      status: 'active',
      expiresAt: new Date(Date.now() - 60000),
    });

    // 4. Active running job (EVEN WITH past timestamps MUST NEVER BE DELETED)
    await createJob({ jobId: activeJobId, clipId: activeClipId });
    await generationJobRepository.claimQueuedJob(activeJobId, { workerId: 'active-worker' });
    await GenerationJob.updateOne(
      { jobId: activeJobId },
      { $set: { expiresAt: new Date(Date.now() - 60000) } }
    );
    const activeKey = buildClipStorageKey(activeClipId, 'video.mp4');
    await storageService.saveFile({
      providerName: 'local',
      sourcePath: sampleMp4,
      storageKey: activeKey,
    });
    await Clip.create({
      clipId: activeClipId,
      jobId: activeJobId,
      title: 'Active Protected Clip',
      width: 1080,
      height: 1920,
      duration: 3,
      videoUrl: `/api/clips/${activeClipId}/video`,
      videoStorageProvider: 'local',
      videoStorageKey: activeKey,
      expiresAt: new Date(Date.now() - 60000),
    });

    const summary = await cleanupExpiredTempData();
    assert.ok(summary.cleanedClips >= 2);
    assert.ok(summary.cleanedSources >= 1);

    // Expired items deleted across MongoDB, local storage, and Cloudinary
    assert.equal(await clipRepository.getClipById(expiredClipId), null);
    assert.equal(await clipRepository.getClipById(cloudClipId), null);
    assert.equal(await generationJobRepository.getJobById(expiredJobId), null);
    assert.equal(await storageService.fileExists(localKey, { providerName: 'local' }), false);
    assert.equal(cloudAssets.size, 0, 'Cloudinary expired asset must be destroyed');
    assert.ok(destroyCount >= 1);

    // Active running job and its clip MUST remain untouched
    const activeJobAfter = await generationJobRepository.getJobById(activeJobId);
    assert.equal(activeJobAfter?.status, 'processing');
    assert.ok(await clipRepository.getClipById(activeClipId));
    assert.equal(await storageService.fileExists(activeKey, { providerName: 'local' }), true);

    // Cleanup attempt on clip referenced by active job MUST skip safely
    const skippedRes = await cleanupClipAndAssociatedData(activeClipId);
    assert.equal(skippedRes.cleaned, false);
    assert.equal(skippedRes.skipped, 'active_job');

    // Retry & idempotency: running cleanup again on already-deleted resources succeeds cleanly
    const retryRes1 = await cleanupDownloadedClip(expiredClipId);
    const retryRes2 = await cleanupClipAndAssociatedData(cloudClipId);
    const retrySweep = await cleanupExpiredTempData();
    assert.equal(retryRes1.cleaned, true);
    assert.equal(retryRes2.cleaned, true);
    assert.equal(retrySweep.cleanedClips, 0);
  } finally {
    registerStorageProvider('cloudinary', prevCloudProvider);
    await GenerationJob.deleteMany({ jobId: { $in: [activeJobId, expiredJobId, `${expiredJobId}-cld`] } }).catch(() => {});
    await Clip.deleteMany({ clipId: { $in: [activeClipId, expiredClipId, cloudClipId] } }).catch(() => {});
    await storageService.cleanupFile(buildClipStorageKey(activeClipId, 'video.mp4'), { providerName: 'local' }).catch(() => {});
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => {});
  }
});
