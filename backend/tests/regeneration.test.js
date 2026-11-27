import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'path';
import app from '../src/app.js';
import { env } from '../src/config/env.js';
import { connectDatabase, disconnectDatabase } from '../src/config/database.js';
import { clipRepository } from '../src/repositories/clipRepository.js';
import { generateDeveloperSampleVideo } from '../src/services/ffmpegService.js';
import {
  startClipGenerationJob,
  startClipRegenerationJob,
  validateClipRegenerationPayload,
} from '../src/services/clipService.js';
import { storageService } from '../src/services/storage/storageService.js';
import { createAuthenticatedTestServer, getTestMongoUri } from './setupTestDb.js';

function startTestServer() {
  return createAuthenticatedTestServer(app, 'regen');
}

async function pollJobUntilDone(baseUrl, jobId, authFetch = fetch, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await authFetch(`${baseUrl}/clips/jobs/${jobId}`);
    const data = await res.json();
    if (data?.job?.status === 'completed' || data?.job?.status === 'failed') {
      return { res, data, job: data.job };
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

test('1. Regeneration validation rejects invalid durations, unsupported languages, paths, and missing parent clips', async () => {
  const parentSample = {
    clipId: 'clip-parent-val',
    duration: 30,
    captions: true,
    captionLanguage: 'en',
  };

  assert.throws(
    () => validateClipRegenerationPayload({ duration: 25 }, parentSample),
    /30, 45, or 60/
  );
  assert.throws(
    () =>
      validateClipRegenerationPayload(
        { autoCaptions: true, captionLanguage: 'fr' },
        parentSample
      ),
    /Unsupported captionLanguage/
  );
  assert.throws(
    () => validateClipRegenerationPayload({ sourcePath: '/etc/passwd' }, parentSample),
    /Custom local filesystem paths/
  );

  const validCapsOff = validateClipRegenerationPayload(
    { duration: 60, autoCaptions: false },
    parentSample
  );
  assert.equal(validCapsOff.duration, 60);
  assert.equal(validCapsOff.autoCaptions, false);
  assert.equal(validCapsOff.captionLanguage, null);

  await assert.rejects(
    () => startClipRegenerationJob('clip-does-not-exist-999', { duration: 30 }),
    /Clip not found/
  );
});

test('2-6. Async regeneration creates new child clip, preserves original, reuses transcript (0 Whisper calls), supports restart & safe deletion', async () => {
  const { server, baseUrl, user, authFetch } = await startTestServer();
  const scratchDir = path.join(env.tmpRoot, `regen-test-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });
  const sampleMp4 = path.join(scratchDir, 'regen-source.mp4');
  const createdClipIds = [];

  try {
    await generateDeveloperSampleVideo(sampleMp4, 6);
    const sampleBuf = await fs.readFile(sampleMp4);

    // 1. Create parent clip via upload + generate (Hindi transcript stored on parent)
    const form = new FormData();
    form.append('video', new Blob([sampleBuf], { type: 'video/mp4' }), 'regen-src.mp4');
    const upRes = await authFetch(`${baseUrl}/clips/upload`, { method: 'POST', body: form });
    assert.equal(upRes.status, 201);
    const { source } = await upRes.json();

    let whisperCalls = 0;
    const stubHiTranscribe = async () => {
      whisperCalls += 1;
      return {
        language: 'hi',
        asrLanguage: 'hi',
        provider: 'test-stub',
        duration: 6,
        text: 'नमस्ते, यह सबसे जरूरी तरीका है।',
        segments: [
          { start: 0, end: 3, text: 'नमस्ते, यह सबसे जरूरी तरीका है।' },
          { start: 3, end: 5.5, text: 'हमेशा सही परिणाम पर ध्यान दें।' },
        ],
      };
    };

    const { job: genJob } = await startClipGenerationJob(
      {
        sourceId: source.sourceId,
        duration: 30,
        aspectRatio: '9:16',
        autoCaptions: true,
        captionLanguage: 'hi',
        aiSelectBestMoments: true,
      },
      { transcribeFn: stubHiTranscribe },
      { userId: user.id }
    );
    const { job: doneParent } = await pollJobUntilDone(baseUrl, genJob.jobId, authFetch);
    assert.equal(doneParent.status, 'completed');
    assert.equal(whisperCalls, 1);

    const parentId = doneParent.clipId;
    createdClipIds.push(parentId);
    const originalBefore = await clipRepository.getClipById(parentId);

    // 2. Regenerate parent clip -> Hindi & Captions ON (reuses stored Hindi transcript without calling Whisper again!)
    const { job: regenJob } = await startClipRegenerationJob(
      parentId,
      {
        duration: 45,
        autoCaptions: true,
        captionLanguage: 'hi',
      },
      {
        transcribeFn: async () => {
          whisperCalls += 1;
          return stubHiTranscribe();
        },
      },
      { userId: user.id }
    );
    assert.equal(regenJob.status, 'queued');
    assert.equal(regenJob.parentClipId, parentId);

    const { job: doneRegen } = await pollJobUntilDone(baseUrl, regenJob.jobId, authFetch);
    assert.equal(doneRegen.status, 'completed');
    assert.equal(whisperCalls, 1, 'Whisper must NOT be called again when regenerating hi -> hi');

    const childId = doneRegen.clipId;
    assert.notEqual(childId, parentId);
    createdClipIds.push(childId);

    // Verify original clip remained completely unchanged while regenerationCount incremented
    const originalAfter = await clipRepository.getClipById(parentId);
    assert.equal(originalAfter.captionLanguage, 'hi');
    assert.equal(originalAfter.videoStorageKey, originalBefore.videoStorageKey);
    assert.equal(originalAfter.videoSizeBytes, originalBefore.videoSizeBytes);
    assert.equal(originalAfter.regenerationCount, 1);

    // Verify regenerated child has parentClipId relationship and updated Hindi captions
    const childDoc = await clipRepository.getClipById(childId);
    assert.equal(childDoc.parentClipId, parentId);
    assert.equal(childDoc.captionLanguage, 'hi');
    assert.equal(childDoc.captions, true);
    assert.equal(childDoc.captionRendered, true);
    assert.equal(await storageService.fileExists(childDoc.videoStorageKey), true);

    // Verify unsupported Hinglish regeneration is rejected with 400
    const invalidLangRes = await authFetch(`${baseUrl}/clips/${parentId}/regenerate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        duration: 30,
        autoCaptions: true,
        captionLanguage: 'hinglish',
      }),
    });
    assert.equal(invalidLangRes.status, 400);

    // 3. Also test regenerating with captions OFF (0 extra Whisper calls) over HTTP endpoint
    const httpRegenRes = await authFetch(`${baseUrl}/clips/${parentId}/regenerate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        duration: 30,
        autoCaptions: false,
      }),
    });
    assert.equal(httpRegenRes.status, 202);
    const { job: httpRegenJob } = await httpRegenRes.json();
    const { job: doneOff } = await pollJobUntilDone(baseUrl, httpRegenJob.jobId, authFetch);
    assert.equal(doneOff.status, 'completed');
    const offClipId = doneOff.clipId;
    createdClipIds.push(offClipId);
    const offClip = await clipRepository.getClipById(offClipId);
    assert.equal(offClip.captions, false);
    assert.equal(offClip.captionRendered, false);
    assert.equal(offClip.parentClipId, parentId);

    // 4. Restart persistence: disconnect/reconnect DB and verify both parent and child stream
    await disconnectDatabase();
    await connectDatabase(getTestMongoUri());

    for (const cid of [parentId, childId, offClipId]) {
      const streamRes = await authFetch(`${baseUrl}/clips/${cid}/video`);
      assert.equal(streamRes.status, 200);
      assert.ok((await streamRes.arrayBuffer()).byteLength > 0);
    }

    // 5. Delete child clip -> child media deleted, parent media remains untouched!
    const delChild = await authFetch(`${baseUrl}/clips/${childId}`, { method: 'DELETE' });
    assert.equal(delChild.status, 200);
    assert.equal(await storageService.fileExists(childDoc.videoStorageKey), false);
    assert.equal(await storageService.fileExists(originalAfter.videoStorageKey), true);
  } finally {
    for (const cid of createdClipIds) {
      await authFetch(`${baseUrl}/clips/${cid}`, { method: 'DELETE' }).catch(() => { });
    }
    server.close();
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => { });
  }
});

test('7. Regeneration failure sanitizes error cleanly and preserves parent clip & storage cleanliness', async () => {
  const { server, baseUrl, user, authFetch } = await startTestServer();
  const scratchDir = path.join(env.tmpRoot, `regen-fail-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });
  const parentId = `clip-fail-parent-${Date.now()}`;

  try {
    // Parent exists in DB without stored file/url so fallback fails safely
    await clipRepository.createClip({
      clipId: parentId,
      userId: user.id,
      jobId: `job-fail-parent-${Date.now()}`,
      title: 'Missing Media Parent',
      sourceType: 'upload',
      width: 1080,
      height: 1920,
      duration: 30,
      videoUrl: `/api/clips/${parentId}/video`,
      videoStorageProvider: 'local',
      videoStorageKey: null,
    });

    const res = await authFetch(`${baseUrl}/clips/${parentId}/regenerate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ duration: 30, autoCaptions: true, captionLanguage: 'en' }),
    });
    assert.equal(res.status, 202);
    const { job: initJob } = await res.json();

    const { job: failedJob } = await pollJobUntilDone(baseUrl, initJob.jobId, authFetch);
    assert.equal(failedJob.status, 'failed');
    assert.ok(failedJob.error);
    assert.equal(failedJob.error.includes('C:\\Users'), false);

    // Parent remains in DB
    assert.ok(await clipRepository.getClipById(parentId));

    // Temp job dir cleaned up on failure
    const tmpJobExists = await fs
      .access(path.join(env.tmpRoot, initJob.jobId))
      .then(() => true)
      .catch(() => false);
    assert.equal(tmpJobExists, false);
  } finally {
    await clipRepository.deleteClip(parentId).catch(() => { });
    server.close();
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => { });
  }
});
