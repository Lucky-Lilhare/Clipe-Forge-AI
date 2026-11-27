import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'path';
import app from '../src/app.js';
import { env } from '../src/config/env.js';
import { connectDatabase, disconnectDatabase } from '../src/config/database.js';
import { clipRepository } from '../src/repositories/clipRepository.js';
import { generationJobRepository } from '../src/repositories/generationJobRepository.js';
import { uploadedSourceRepository } from '../src/repositories/uploadedSourceRepository.js';
import { generateDeveloperSampleVideo } from '../src/services/ffmpegService.js';
import { computeTimeIoU, selectTopMoments } from '../src/services/highlightService.js';
import {
  startClipGenerationJob,
  validateClipGenerationPayload,
} from '../src/services/clipService.js';
import { createLocalStorageProvider } from '../src/services/storage/localStorageProvider.js';
import {
  cloudinaryStorageProvider,
  createCloudinaryStorageProvider,
} from '../src/services/storage/cloudinaryStorageProvider.js';
import {
  registerStorageProvider,
  storageService,
} from '../src/services/storage/storageService.js';
import { createAuthenticatedTestServer, getTestMongoUri } from './setupTestDb.js';

function startTestServer() {
  return createAuthenticatedTestServer(app, 'multi');
}

async function pollJobUntilDone(baseUrl, jobId, authFetch = fetch, timeoutMs = 45000) {
  const seenProgress = [];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await authFetch(`${baseUrl}/clips/jobs/${jobId}`);
    const data = await res.json();
    if (typeof data?.job?.progress === 'number') {
      seenProgress.push(data.job.progress);
    }
    if (data?.job?.status === 'completed' || data?.job?.status === 'failed') {
      return { res, data, job: data.job, seenProgress };
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

function makeMultiSegmentTranscript() {
  return [
    // Good segment 1: 0-30s
    { start: 0, end: 10, text: 'Why do 90% of APIs slow down? The biggest mistake is never measuring database latency.' },
    { start: 10, end: 20, text: 'Here is the secret solution: caching reduces query load by 10x and saves cost.' },
    { start: 20, end: 29, text: 'Always verify performance metrics before scaling your servers!' },
    // Weak filler silence gap 30-45s
    { start: 33, end: 35, text: 'Um okay check mic.' },
    // Good segment 2: 45-75s
    { start: 45, end: 56, text: "Here's why most people fail at system design: they ignore failure recovery early." },
    { start: 56, end: 66, text: 'Because network timeouts always happen, idempotent retries solve 80% of incidents!' },
    { start: 66, end: 74, text: 'Never skip automated integration checks before deployment.' },
    // Good segment 3: 85-115s
    { start: 85, end: 96, text: 'What is the important truth about background job queues? Visibility prevents silent data loss.' },
    { start: 96, end: 106, text: 'The best trick is persisting progress checkpoints in MongoDB for every stage!' },
    { start: 106, end: 114, text: 'Finally, clean temporary files immediately once cloud upload finishes.' },
    // Good segment 4: 125-155s
    { start: 125, end: 136, text: 'How do creators double retention? Start with a bold surprising claim in the first 3 seconds!' },
    { start: 136, end: 146, text: 'The problem is slow intros lose half the audience before the key takeaway arrives.' },
    { start: 146, end: 154, text: 'Keep pacing tight and end every clip on a crisp complete sentence.' },
    // Good segment 5: 165-195s
    { start: 165, end: 176, text: 'Another critical secret is structured caption segmentation across languages like Hinglish and Hindi.' },
    { start: 176, end: 186, text: 'Short balanced lines boost watch time by 45% across mobile vertical screens!' },
    { start: 186, end: 194, text: 'Test your 9:16 layout end to end for sharp readable captions.' },
  ];
}

function makeLongMultiSegmentTranscript(segmentBlockCount = 16) {
  const segments = [];
  for (let i = 0; i < segmentBlockCount; i += 1) {
    const base = i * 40;
    segments.push(
      {
        start: base,
        end: base + 10,
        text: `Why do section ${i + 1} metrics jump 90%? The biggest secret is measuring latency before scaling.`,
      },
      {
        start: base + 10,
        end: base + 20,
        text: `Here is how solution ${i + 1} cuts costs by 10x with deterministic retries and caching!`,
      },
      {
        start: base + 20,
        end: base + 29,
        text: `Always verify crisp sentence boundaries and ship part ${i + 1} cleanly.`,
      }
    );
  }
  return segments;
}

test('1. clipCount payload validation: accepts 1, 2, 3, 5, 10, 12, 15 (default 1) and rejects 16 and invalid values', () => {
  const def = validateClipGenerationPayload({
    youtubeUrl: 'https://www.youtube.com/watch?v=9bZkp7q19f0',
  });
  assert.equal(def.clipCount, 1);

  for (const valid of [1, 2, 3, 5, 10, 12, 15]) {
    const res = validateClipGenerationPayload({
      youtubeUrl: 'https://www.youtube.com/watch?v=9bZkp7q19f0',
      clipCount: valid,
    });
    assert.equal(res.clipCount, valid);
  }

  for (const invalid of [0, -1, 4, 6, 7, 11, 13, 14, 16, 20, 2.5, '3', '15', true, {}]) {
    assert.throws(
      () =>
        validateClipGenerationPayload({
          youtubeUrl: 'https://www.youtube.com/watch?v=9bZkp7q19f0',
          clipCount: invalid,
        }),
      /clipCount/
    );
  }

  assert.throws(
    () =>
      validateClipGenerationPayload({
        youtubeUrl: 'https://www.youtube.com/watch?v=9bZkp7q19f0',
        clipCount: 16,
      }),
    (err) => err?.errorCode === 'JOB_LIMIT_EXCEEDED' && err?.statusCode === 400
  );
});

test('2. selectTopMoments selects non-overlapping candidates for 2, 3, 5 and enforces quality threshold when insufficient', () => {
  const segments = makeMultiSegmentTranscript();

  const top3 = selectTopMoments({
    segments,
    sourceDuration: 205,
    duration: 30,
    clipCount: 3,
  });
  assert.equal(top3.selectedCandidates.length, 3);
  for (let i = 0; i < top3.selectedCandidates.length; i += 1) {
    for (let j = i + 1; j < top3.selectedCandidates.length; j += 1) {
      assert.ok(
        computeTimeIoU(top3.selectedCandidates[i], top3.selectedCandidates[j]) <= 0.2
      );
    }
  }

  const top5 = selectTopMoments({
    segments,
    sourceDuration: 205,
    duration: 30,
    clipCount: 5,
  });
  assert.equal(top5.selectedCandidates.length, 5);

  // Requested 10 on a source with only ~5 quality candidates returns <= 5 and honest note without duplicates
  const top10 = selectTopMoments({
    segments,
    sourceDuration: 205,
    duration: 30,
    clipCount: 10,
  });
  assert.ok(top10.selectedCandidates.length < 10);
  assert.ok(top10.selectedCandidates.length >= 4);
  assert.ok(top10.availabilityNote && top10.availabilityNote.includes('requested'));

  // Short source can only produce 1 non-overlapping clip even when 3 requested
  const shortSource = selectTopMoments({
    segments: [{ start: 0, end: 20, text: 'Why this short source only has one highlight.' }],
    sourceDuration: 22,
    duration: 30,
    clipCount: 3,
  });
  assert.equal(shortSource.selectedCandidates.length, 1);
  assert.ok(shortSource.availabilityNote);
});

test('3. End-to-end multi-clip generation (clipCount=3): Whisper ONCE, monotonic progress, MongoDB & restart persistence, and isolated delete', async () => {
  const { server, baseUrl, user, authFetch } = await startTestServer();
  const scratchDir = path.join(env.tmpRoot, `multi-e2e-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });
  const sampleMp4 = path.join(scratchDir, 'multi-src.mp4');
  const createdClipIds = [];

  try {
    // 10s fast generated sample; resolveSourceFn & stubbed Whisper drive 3 diverse 30s candidates cleanly
    await generateDeveloperSampleVideo(sampleMp4, 4);

    let whisperCalls = 0;
    const stubTranscribe = async () => {
      whisperCalls += 1;
      return {
        language: 'en',
        asrLanguage: 'en',
        provider: 'test-stub',
        duration: 130,
        text: 'Multi segment test.',
        segments: makeMultiSegmentTranscript().slice(0, 10),
      };
    };

    // Fast stub source (reports 130s duration) + fast stub converter so we test orchestration/DB/storage quickly
    const stubResolveSource = async () => ({
      sourceType: 'upload',
      sourceId: `src-multi-${Date.now()}`,
      sourceLabel: 'multi-source.mp4',
      sourceVideoId: null,
      localPath: sampleMp4,
      isTemporary: false,
      duration: 130,
      width: 1280,
      height: 720,
      fps: 24,
      format: 'mp4',
      hasAudio: true,
      cleanup: async () => { },
    });

    const sampleBytes = await fs.readFile(sampleMp4);
    const fastConvertClip = async ({ outputPath }) => {
      await fs.mkdir(path.dirname(outputPath), { recursive: true });
      await fs.writeFile(outputPath, sampleBytes);
      return { outputPath, width: 1280, height: 720 };
    };

    const stubUploadId = `upload-stub-${Date.now()}`;
    await uploadedSourceRepository.createSource({
      sourceId: stubUploadId,
      userId: user.id,
      originalFilename: 'multi-source.mp4',
      safeFilename: `${stubUploadId}.mp4`,
      storedPath: sampleMp4,
      duration: 130,
      width: 1280,
      height: 720,
      status: 'active',
      expiresAt: new Date(Date.now() + 3600 * 1000),
    });

    const { job: initJob } = await startClipGenerationJob(
      {
        sourceId: stubUploadId,
        clipCount: 3,
        duration: 30,
        aspectRatio: '9:16',
        autoCaptions: false,
        aiSelectBestMoments: true,
      },
      {
        useMultiPipeline: true,
        transcribeFn: stubTranscribe,
        resolveSourceFn: stubResolveSource,
        convertClipFn: fastConvertClip,
      },
      { userId: user.id }
    );

    assert.equal(initJob.requestedClipCount, 3);
    assert.equal(initJob.status, 'queued');

    const { job: doneJob, seenProgress } = await pollJobUntilDone(baseUrl, initJob.jobId, authFetch);
    assert.equal(doneJob.status, 'completed', `Multi-clip job failed: ${doneJob.error}`);
    assert.equal(whisperCalls, 1, 'Whisper MUST be called at most ONCE for all clips');
    assert.equal(doneJob.requestedClipCount, 3);
    assert.equal(doneJob.completedClipCount, 3);
    assert.equal(doneJob.failedClipCount, 0);
    assert.equal(doneJob.partialFailure, false);
    assert.equal(doneJob.clipIds.length, 3);
    assert.equal(doneJob.clips.length, 3);
    createdClipIds.push(...doneJob.clipIds);

    // Assert monotonic progress
    for (let i = 1; i < seenProgress.length; i += 1) {
      assert.ok(seenProgress[i] >= seenProgress[i - 1], 'Progress must never jump backward');
    }

    // Verify all 3 clips have distinct highlight windows and link back to jobId
    const starts = doneJob.clips.map((c) => c.highlightStart);
    assert.equal(new Set(starts).size, 3, 'Each clip must have a distinct time range');
    for (const c of doneJob.clips) {
      assert.equal(c.generationJobId, initJob.jobId);
      const dbDoc = await clipRepository.getClipById(c.clipId);
      assert.equal(await storageService.fileExists(dbDoc.videoStorageKey), true);
    }

    // Verify restart persistence
    await disconnectDatabase();
    await connectDatabase(getTestMongoUri());

    const postRestartJobRes = await authFetch(`${baseUrl}/clips/jobs/${initJob.jobId}`);
    const { job: postRestartJob } = await postRestartJobRes.json();
    assert.equal(postRestartJob.clips.length, 3);

    for (const cid of postRestartJob.clipIds) {
      const vRes = await authFetch(`${baseUrl}/clips/${cid}/video`);
      assert.equal(vRes.status, 200);
      assert.equal((await vRes.arrayBuffer()).byteLength, sampleBytes.length);
    }

    // Deleting 1 clip removes ONLY that clip & leaves siblings intact
    const [delId, keepId1, keepId2] = postRestartJob.clipIds;
    const keepDoc1 = await clipRepository.getClipById(keepId1);
    const keepDoc2 = await clipRepository.getClipById(keepId2);
    const delDoc = await clipRepository.getClipById(delId);

    const delRes = await authFetch(`${baseUrl}/clips/${delId}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    assert.equal(await clipRepository.getClipById(delId), null);
    assert.equal(await storageService.fileExists(delDoc.videoStorageKey), false);
    assert.equal(await storageService.fileExists(keepDoc1.videoStorageKey), true);
    assert.equal(await storageService.fileExists(keepDoc2.videoStorageKey), true);
  } finally {
    for (const cid of createdClipIds) {
      await authFetch(`${baseUrl}/clips/${cid}`, { method: 'DELETE' }).catch(() => { });
    }
    server.close();
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => { });
  }
});

test('4. Partial clip failure reports partialFailure=true, preserves successful clips, and works with Cloudinary provider', async () => {
  const { server, baseUrl, user, authFetch } = await startTestServer();
  const prevProvider = env.mediaStorageProvider;
  const scratchDir = path.join(env.tmpRoot, `multi-partial-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });
  const sampleMp4 = path.join(scratchDir, 'partial-src.mp4');
  const createdClipIds = [];

  // Mock Cloudinary store to verify multi-clip Cloudinary compatibility simultaneously
  const cloudAssets = new Map();
  const mockCloud = createCloudinaryStorageProvider({
    cloudName: 'demo',
    apiKey: 'k',
    apiSecret: 's-secret',
    folder: 'clipforge',
    cloudinaryClient: {
      config() { },
      api: {
        async resource(publicId) {
          const item = cloudAssets.get(publicId);
          if (!item) {
            const err = new Error('Not found');
            err.http_code = 404;
            throw err;
          }
          return {
            public_id: publicId,
            bytes: item.length,
            format: 'mp4',
            secure_url: `https://res.cloudinary.com/demo/video/upload/${publicId}.mp4`,
          };
        },
      },
      uploader: {
        async upload(src, opts) {
          const buf = await fs.readFile(src);
          cloudAssets.set(opts.public_id, buf);
          return { public_id: opts.public_id, bytes: buf.length, format: 'mp4' };
        },
        async destroy(publicId) {
          return { result: cloudAssets.delete(publicId) ? 'ok' : 'not found' };
        },
      },
    },
  });

  try {
    await generateDeveloperSampleVideo(sampleMp4, 4);
    const sampleBytes = await fs.readFile(sampleMp4);

    registerStorageProvider('cloudinary', mockCloud);
    env.mediaStorageProvider = 'cloudinary';

    const partialUploadId = `upload-part-${Date.now()}`;
    await uploadedSourceRepository.createSource({
      sourceId: partialUploadId,
      userId: user.id,
      originalFilename: 'partial-src.mp4',
      safeFilename: `${partialUploadId}.mp4`,
      storedPath: sampleMp4,
      duration: 130,
      width: 1280,
      height: 720,
      status: 'active',
      expiresAt: new Date(Date.now() + 3600 * 1000),
    });

    const { job: initJob } = await startClipGenerationJob(
      {
        sourceId: partialUploadId,
        clipCount: 3,
        duration: 30,
        aspectRatio: '9:16',
        autoCaptions: false,
        aiSelectBestMoments: true,
      },
      {
        useMultiPipeline: true,
        resolveSourceFn: async () => ({
          sourceType: 'upload',
          sourceId: `src-part-${Date.now()}`,
          sourceLabel: 'partial-src.mp4',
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
          text: 'Partial test.',
          segments: makeMultiSegmentTranscript().slice(0, 10),
        }),
        convertClipFn: async ({ outputPath, clipIndex }) => {
          if (clipIndex === 1) {
            throw new Error('Simulated render crash on C:\\secret\\path\\clip2.mp4');
          }
          await fs.mkdir(path.dirname(outputPath), { recursive: true });
          await fs.writeFile(outputPath, sampleBytes);
          return { outputPath, width: 1280, height: 720 };
        },
      },
      { userId: user.id }
    );

    const { job: doneJob } = await pollJobUntilDone(baseUrl, initJob.jobId, authFetch);
    assert.equal(doneJob.status, 'completed');
    assert.equal(doneJob.requestedClipCount, 3);
    assert.equal(doneJob.completedClipCount, 2);
    assert.equal(doneJob.failedClipCount, 1);
    assert.equal(doneJob.partialFailure, true);
    assert.equal(doneJob.clipIds.length, 2);
    assert.equal(doneJob.failedClips.length, 1);
    assert.equal(doneJob.failedClips[0].error.includes('C:\\secret'), false);
    createdClipIds.push(...doneJob.clipIds);

    for (const c of doneJob.clips) {
      assert.equal(c.videoStorageProvider, 'cloudinary');
      const dbDoc = await clipRepository.getClipById(c.clipId);
      assert.ok(cloudAssets.has(dbDoc.videoStorageKey));
    }
  } finally {
    env.mediaStorageProvider = prevProvider;
    registerStorageProvider('cloudinary', cloudinaryStorageProvider);
    for (const cid of createdClipIds) {
      await authFetch(`${baseUrl}/clips/${cid}`, { method: 'DELETE' }).catch(() => { });
    }
    server.close();
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => { });
  }
});

test('5. Multi-clip up to 15: HTTP 16/invalid rejection, 12-clip & 15-clip highlight selection + E2E persistence & temp cleanup', async () => {
  const longSegments = makeLongMultiSegmentTranscript(16);

  // A. Highlight selection supports 12 and 15 diverse non-overlapping candidates on sufficiently long sources
  for (const requestedCount of [12, 15]) {
    const selection = selectTopMoments({
      segments: longSegments,
      sourceDuration: 650,
      duration: 30,
      clipCount: requestedCount,
    });
    assert.equal(selection.requestedClipCount, requestedCount);
    assert.equal(selection.selectedCandidates.length, requestedCount);
    assert.equal(selection.availabilityNote, null);
    for (let i = 0; i < selection.selectedCandidates.length; i += 1) {
      for (let j = i + 1; j < selection.selectedCandidates.length; j += 1) {
        assert.ok(
          computeTimeIoU(selection.selectedCandidates[i], selection.selectedCandidates[j]) <= 0.2
        );
      }
    }
  }

  const { server, baseUrl, user, authFetch } = await startTestServer();
  const scratchDir = path.join(env.tmpRoot, `multi-15-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });
  const sampleMp4 = path.join(scratchDir, 'src-650s.mp4');
  const createdClipIds = [];
  const prevMaxMulti = env.resourceLimits.maxMultiClipCount;

  try {
    // B. Anonymous HTTP API rejects clipCount=16 (JOB_LIMIT_EXCEEDED) & clipCount=14 (INVALID_CLIP_COUNT)
    const overMaxRes = await authFetch(`${baseUrl}/clips/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        youtubeUrl: 'https://www.youtube.com/watch?v=9bZkp7q19f0',
        clipCount: 16,
      }),
    });
    assert.equal(overMaxRes.status, 400);
    const overMaxJson = await overMaxRes.json();
    assert.equal(overMaxJson.error.code, 'JOB_LIMIT_EXCEEDED');

    const unsupportedRes = await authFetch(`${baseUrl}/clips/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        youtubeUrl: 'https://www.youtube.com/watch?v=9bZkp7q19f0',
        clipCount: 14,
      }),
    });
    assert.equal(unsupportedRes.status, 400);
    const unsupportedJson = await unsupportedRes.json();
    assert.equal(unsupportedJson.error.code, 'INVALID_CLIP_COUNT');

    // Configured MAX_MULTI_CLIP_COUNT=10 dynamically blocks 12 & 15
    env.resourceLimits.maxMultiClipCount = 10;
    assert.throws(
      () =>
        validateClipGenerationPayload({
          youtubeUrl: 'https://www.youtube.com/watch?v=9bZkp7q19f0',
          clipCount: 12,
        }),
      (err) => err?.errorCode === 'JOB_LIMIT_EXCEEDED'
    );
    env.resourceLimits.maxMultiClipCount = 15;

    // C. E2E 12-clip and 15-clip jobs succeed cleanly with bounded concurrency & full temp cleanup
    await generateDeveloperSampleVideo(sampleMp4, 4);
    const sampleBytes = await fs.readFile(sampleMp4);

    for (const targetCount of [12, 15]) {
      let whisperCalls = 0;
      let activeRenders = 0;
      let maxObservedRenders = 0;

      const uploadId = `upload-max-${targetCount}-${Date.now()}`;
      await uploadedSourceRepository.createSource({
        sourceId: uploadId,
        userId: user.id,
        originalFilename: `src-${targetCount}.mp4`,
        safeFilename: `${uploadId}.mp4`,
        storedPath: sampleMp4,
        duration: 650,
        width: 1280,
        height: 720,
        status: 'active',
        expiresAt: new Date(Date.now() + 3600 * 1000),
      });

      const { job: initJob } = await startClipGenerationJob(
        {
          sourceId: uploadId,
          clipCount: targetCount,
          duration: 30,
          aspectRatio: '9:16',
          autoCaptions: false,
          aiSelectBestMoments: true,
        },
        {
          useMultiPipeline: true,
          transcribeFn: async () => {
            whisperCalls += 1;
            return {
              language: 'en',
              asrLanguage: 'en',
              provider: 'test-stub',
              duration: 650,
              text: 'Long multi clip test.',
              segments: longSegments,
            };
          },
          resolveSourceFn: async () => ({
            sourceType: 'upload',
            sourceId: `src-${targetCount}-${Date.now()}`,
            sourceLabel: `src-${targetCount}.mp4`,
            sourceVideoId: null,
            localPath: sampleMp4,
            isTemporary: false,
            duration: 650,
            width: 1280,
            height: 720,
            fps: 24,
            format: 'mp4',
            hasAudio: true,
            cleanup: async () => {},
          }),
          convertClipFn: async ({ outputPath }) => {
            activeRenders += 1;
            maxObservedRenders = Math.max(maxObservedRenders, activeRenders);
            try {
              await new Promise((r) => setTimeout(r, 15));
              await fs.mkdir(path.dirname(outputPath), { recursive: true });
              await fs.writeFile(outputPath, sampleBytes);
              return { outputPath, width: 1280, height: 720 };
            } finally {
              activeRenders -= 1;
            }
          },
        },
        { userId: user.id }
      );

      const { job: doneJob, seenProgress } = await pollJobUntilDone(
        baseUrl,
        initJob.jobId,
        authFetch,
        60000
      );
      assert.equal(doneJob.status, 'completed', `${targetCount}-clip job failed: ${doneJob.error}`);
      assert.equal(whisperCalls, 1);
      assert.equal(doneJob.requestedClipCount, targetCount);
      assert.equal(doneJob.completedClipCount, targetCount);
      assert.equal(doneJob.failedClipCount, 0);
      assert.equal(doneJob.partialFailure, false);
      assert.equal(doneJob.clipIds.length, targetCount);
      assert.equal(doneJob.clips.length, targetCount);
      assert.ok(
        maxObservedRenders <= env.multiClipConcurrency,
        `Concurrency ${maxObservedRenders} exceeded MULTI_CLIP_CONCURRENCY (${env.multiClipConcurrency})`
      );
      for (let i = 1; i < seenProgress.length; i += 1) {
        assert.ok(seenProgress[i] >= seenProgress[i - 1], 'Progress must stay monotonic');
      }
      createdClipIds.push(...doneJob.clipIds);

      // Verify per-job temp working directory was completely removed
      const leftoverJobDir = await fs
        .stat(path.join(env.tmpRoot, initJob.jobId))
        .then(() => true)
        .catch(() => false);
      assert.equal(leftoverJobDir, false, 'Job temp directory must be cleaned up');
    }

    // D. High-count partial failure (clipCount=15 with 2 failing clips)
    const partialId = `upload-part15-${Date.now()}`;
    await uploadedSourceRepository.createSource({
      sourceId: partialId,
      userId: user.id,
      originalFilename: 'partial-15.mp4',
      safeFilename: `${partialId}.mp4`,
      storedPath: sampleMp4,
      duration: 650,
      width: 1280,
      height: 720,
      status: 'active',
      expiresAt: new Date(Date.now() + 3600 * 1000),
    });

    const { job: partialInit } = await startClipGenerationJob(
      {
        sourceId: partialId,
        clipCount: 15,
        duration: 30,
        aspectRatio: '9:16',
        autoCaptions: false,
        aiSelectBestMoments: true,
      },
      {
        useMultiPipeline: true,
        transcribeFn: async () => ({
          language: 'en',
          asrLanguage: 'en',
          provider: 'test-stub',
          duration: 650,
          text: 'Partial 15 test.',
          segments: longSegments,
        }),
        resolveSourceFn: async () => ({
          sourceType: 'upload',
          sourceId: `src-p15-${Date.now()}`,
          sourceLabel: 'partial-15.mp4',
          localPath: sampleMp4,
          isTemporary: false,
          duration: 650,
          width: 1280,
          height: 720,
          fps: 24,
          format: 'mp4',
          hasAudio: true,
          cleanup: async () => {},
        }),
        convertClipFn: async ({ outputPath, clipIndex }) => {
          if (clipIndex === 4 || clipIndex === 13) {
            throw new Error(`Simulated failure C:\\private\\clip-${clipIndex}.mp4`);
          }
          await fs.mkdir(path.dirname(outputPath), { recursive: true });
          await fs.writeFile(outputPath, sampleBytes);
          return { outputPath, width: 1280, height: 720 };
        },
      },
      { userId: user.id }
    );

    const { job: partialDone } = await pollJobUntilDone(baseUrl, partialInit.jobId, authFetch, 60000);
    assert.equal(partialDone.status, 'completed');
    assert.equal(partialDone.requestedClipCount, 15);
    assert.equal(partialDone.completedClipCount, 13);
    assert.equal(partialDone.failedClipCount, 2);
    assert.equal(partialDone.partialFailure, true);
    assert.equal(partialDone.clipIds.length, 13);
    assert.equal(partialDone.failedClips.length, 2);
    assert.equal(
      partialDone.failedClips.some((f) => f.error.includes('C:\\private')),
      false
    );
    createdClipIds.push(...partialDone.clipIds);
  } finally {
    env.resourceLimits.maxMultiClipCount = prevMaxMulti;
    for (const cid of createdClipIds) {
      await authFetch(`${baseUrl}/clips/${cid}`, { method: 'DELETE' }).catch(() => {});
    }
    server.close();
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => {});
  }
});
