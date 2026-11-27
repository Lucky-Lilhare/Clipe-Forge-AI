import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'path';
import { Readable } from 'node:stream';
import app from '../src/app.js';
import { env } from '../src/config/env.js';
import { connectDatabase, disconnectDatabase } from '../src/config/database.js';
import { clipRepository } from '../src/repositories/clipRepository.js';
import { generateDeveloperSampleVideo } from '../src/services/ffmpegService.js';
import { hasRegisteredUpload } from '../src/services/providers/uploadFileProvider.js';
import {
  buildClipStorageKey,
  getStorageProvider,
  getStorageStatus,
  initMediaStorage,
  storageService,
} from '../src/services/storage/storageService.js';
import {
  createLocalStorageProvider,
  normalizeStorageKey,
} from '../src/services/storage/localStorageProvider.js';
import { cleanupExpiredJobs } from '../src/utils/fileUtils.js';
import { createAuthenticatedTestServer, getTestMongoUri } from './setupTestDb.js';

function startTestServer() {
  return createAuthenticatedTestServer(app, 'media');
}

async function pollJobUntilDone(baseUrl, jobId, authFetch = fetch, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await authFetch(`${baseUrl}/clips/jobs/${jobId}`);
    const data = await res.json();
    if (data?.job?.status === 'completed' || data?.job?.status === 'failed') {
      return { res, data, job: data.job };
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

test('1. Storage provider initialization, status security, and unsupported provider rejection', async () => {
  const initInfo = await initMediaStorage('local');
  assert.equal(initInfo.provider, 'local');
  assert.equal(initInfo.ready, true);

  const status = await getStorageStatus('local');
  assert.equal(status.provider, 'local');
  assert.equal(status.ready, true);
  assert.equal(Object.hasOwn(status, 'root'), false, 'Status must not leak filesystem root');

  const provider = getStorageProvider('local');
  assert.equal(provider.providerName, 'local');

  assert.throws(() => getStorageProvider('s3-not-enabled'), /Unsupported MEDIA_STORAGE_PROVIDER/i);
  const badStatus = await getStorageStatus('s3-not-enabled');
  assert.equal(badStatus.ready, false);
});

test('2. LocalStorageProvider CRUD: saveFile, getFileMetadata, getFile (full + range), fileExists, deleteFile, cleanupFile', async () => {
  const scratchRoot = path.join(env.tmpRoot, `storage-unit-${Date.now()}`);
  const scratchSrc = path.join(env.tmpRoot, `storage-src-${Date.now()}.bin`);
  const provider = createLocalStorageProvider({ storageRoot: scratchRoot });

  try {
    await provider.init();

    const payload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    await fs.writeFile(scratchSrc, payload);

    const key = buildClipStorageKey('clip-unit-1', 'video.mp4');
    assert.equal(key, 'clips/clip-unit-1/video.mp4');
    assert.equal(await provider.fileExists(key), false);

    const saved = await provider.saveFile({
      sourcePath: scratchSrc,
      storageKey: key,
      contentType: 'video/mp4',
    });
    assert.equal(saved.storageProvider, 'local');
    assert.equal(saved.storageKey, key);
    assert.equal(saved.sizeBytes, payload.length);
    assert.equal(await provider.fileExists(key), true);

    const meta = await provider.getFileMetadata(key);
    assert.equal(meta.exists, true);
    assert.equal(meta.sizeBytes, payload.length);
    assert.equal(meta.contentType, 'video/mp4');

    // Full stream read
    const full = await provider.getFile(key);
    const fullChunks = [];
    for await (const chunk of full.stream) fullChunks.push(chunk);
    assert.deepEqual(Buffer.concat(fullChunks), payload);

    // Byte-range stream read
    const ranged = await provider.getFile(key, { start: 10, end: 15 });
    const rangedChunks = [];
    for await (const chunk of ranged.stream) rangedChunks.push(chunk);
    assert.equal(Buffer.concat(rangedChunks).toString('utf8'), 'ABCDEF');

    // Save via Buffer and Readable stream cleanly too
    const bufKey = 'clips/clip-unit-2/video.mp4';
    await provider.saveFile({ buffer: Buffer.from('buf-bytes'), storageKey: bufKey });
    assert.equal(await provider.fileExists(bufKey), true);

    const streamKey = 'clips/clip-unit-3/video.mp4';
    await provider.saveFile({
      stream: Readable.from([Buffer.from('stream-bytes')]),
      storageKey: streamKey,
    });
    assert.equal(await provider.fileExists(streamKey), true);

    // Deleting clip-unit-1 leaves clip-unit-2 untouched
    const del = await provider.deleteFile(key);
    assert.equal(del.deleted, true);
    assert.equal(await provider.fileExists(key), false);
    assert.equal(await provider.fileExists(bufKey), true);

    const clean = await provider.cleanupFile(bufKey);
    assert.equal(clean.cleaned, true);
    assert.equal(await provider.fileExists(bufKey), false);
  } finally {
    await fs.rm(scratchSrc, { force: true }).catch(() => { });
    await fs.rm(scratchRoot, { recursive: true, force: true }).catch(() => { });
  }
});

test('3. Storage key validation rejects path traversal and unsafe paths across all operations', async () => {
  const scratchRoot = path.join(env.tmpRoot, `storage-sec-${Date.now()}`);
  const provider = createLocalStorageProvider({ storageRoot: scratchRoot });

  const badKeys = [
    '',
    '   ',
    '../secret.mp4',
    'clips/../../etc/passwd',
    'clips\\clip-1\\video.mp4',
    '/leading/slash.mp4',
    'trailing/',
    'C:/windows/system32.mp4',
    'clips/./video.mp4',
    'clips/bad\0null/video.mp4',
  ];

  try {
    await provider.init();

    for (const bad of badKeys) {
      assert.throws(() => normalizeStorageKey(bad), /Invalid|non-empty/);
      await assert.rejects(() => provider.saveFile({ buffer: Buffer.from('x'), storageKey: bad }));
      await assert.rejects(() => provider.getFileMetadata(bad));
      await assert.rejects(() => provider.getFile(bad));
      await assert.rejects(() => provider.fileExists(bad));
      await assert.rejects(() => provider.deleteFile(bad));
      await assert.rejects(() => provider.cleanupFile(bad));
    }
  } finally {
    await fs.rm(scratchRoot, { recursive: true, force: true }).catch(() => { });
  }
});

test('4-9. End-to-end storage integration: MongoDB storageKey, HTTP 200/206/416 streaming, download, restart, delete isolation & temp cleanup', async () => {
  const { server, baseUrl, user, authFetch } = await startTestServer();
  const scratchDir = path.join(env.tmpRoot, `storage-e2e-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });
  const sampleMp4 = path.join(scratchDir, 'sample-e2e.mp4');
  const legacyFile = path.join(scratchDir, 'legacy-step11.mp4');

  const createdClipIds = [];

  try {
    await generateDeveloperSampleVideo(sampleMp4, 4);
    await fs.copyFile(sampleMp4, legacyFile);
    const sampleBuf = await fs.readFile(sampleMp4);

    // Upload Clip A
    const formA = new FormData();
    formA.append('video', new Blob([sampleBuf], { type: 'video/mp4' }), 'clip-a.mp4');
    const upA = await authFetch(`${baseUrl}/clips/upload`, { method: 'POST', body: formA });
    assert.equal(upA.status, 201);
    const { source: srcA } = await upA.json();

    const genA = await authFetch(`${baseUrl}/clips/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceId: srcA.sourceId,
        duration: 30,
        aspectRatio: '9:16',
        autoCaptions: false,
        aiSelectBestMoments: false,
        startTime: 0,
      }),
    });
    assert.equal(genA.status, 202);
    const { job: initJobA } = await genA.json();
    const { job: doneJobA } = await pollJobUntilDone(baseUrl, initJobA.jobId, authFetch);
    assert.equal(doneJobA.status, 'completed');
    const clipIdA = doneJobA.clipId;
    createdClipIds.push(clipIdA);

    // Verify MongoDB stores temporary videoStorageKey without raw outputPath
    const dbClipA = await clipRepository.getClipById(clipIdA);
    assert.equal(dbClipA.videoStorageProvider, 'local');
    assert.equal(dbClipA.videoStorageKey, `clips/${clipIdA}/video.mp4`);
    assert.equal(dbClipA.outputPath, null);
    assert.equal(dbClipA.outputFilename, null);
    assert.equal(await storageService.fileExists(dbClipA.videoStorageKey), true);

    // Temp job dir and uploaded source must be cleaned up
    assert.equal(await hasRegisteredUpload(srcA.sourceId), false);
    const tempJobExists = await fs
      .access(path.join(env.tmpRoot, initJobA.jobId))
      .then(() => true)
      .catch(() => false);
    assert.equal(tempJobExists, false, 'Temp job dir must be deleted after saving to media storage');

    // Upload Clip B to verify isolated deletion later
    const formB = new FormData();
    formB.append('video', new Blob([sampleBuf], { type: 'video/mp4' }), 'clip-b.mp4');
    const upB = await authFetch(`${baseUrl}/clips/upload`, { method: 'POST', body: formB });
    const { source: srcB } = await upB.json();
    const genB = await authFetch(`${baseUrl}/clips/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceId: srcB.sourceId,
        duration: 30,
        aspectRatio: '9:16',
        autoCaptions: false,
        aiSelectBestMoments: false,
        startTime: 0,
      }),
    });
    const { job: initJobB } = await genB.json();
    const { job: doneJobB } = await pollJobUntilDone(baseUrl, initJobB.jobId, authFetch);
    assert.equal(doneJobB.status, 'completed');
    const clipIdB = doneJobB.clipId;
    createdClipIds.push(clipIdB);
    const dbClipB = await clipRepository.getClipById(clipIdB);

    // Public clip API must not leak outputPath or internal storageKey
    const getResA = await authFetch(`${baseUrl}/clips/${clipIdA}`);
    assert.equal(getResA.status, 200);
    const { clip: publicClipA } = await getResA.json();
    assert.equal(publicClipA.videoUrl, `/api/clips/${clipIdA}/video`);
    assert.equal(Object.hasOwn(publicClipA, 'videoStorageKey'), false);
    assert.equal(Object.hasOwn(publicClipA, 'outputPath'), false);

    // Simulate backend restart cleanly
    await disconnectDatabase();
    await connectDatabase(getTestMongoUri());
    await initMediaStorage();

    // Ensure cleanupExpiredJobs cleans stale job-* dirs (>1h old) without wiping active jobs or media storage root
    const staleJobDir = path.join(env.tmpRoot, `job-stale-compat-${Date.now()}`);
    await fs.mkdir(staleJobDir, { recursive: true });
    const tenHoursAgo = new Date(Date.now() - 10 * 60 * 60 * 1000);
    await fs.utimes(staleJobDir, tenHoursAgo, tenHoursAgo);

    await cleanupExpiredJobs(60 * 60 * 1000);
    assert.equal(
      await fs.access(staleJobDir).then(() => true).catch(() => false),
      false,
      'Stale job-* dir must be cleaned up'
    );
    assert.equal(await storageService.fileExists(dbClipA.videoStorageKey), true);

    // Verify HTTP 200 streaming after restart
    const stream200 = await authFetch(`${baseUrl}/clips/${clipIdA}/video`);
    assert.equal(stream200.status, 200);
    assert.equal(stream200.headers.get('content-type'), 'video/mp4');
    assert.equal(stream200.headers.get('accept-ranges'), 'bytes');
    const bytes200 = Buffer.from(await stream200.arrayBuffer());
    assert.equal(bytes200.length, dbClipA.videoSizeBytes);

    // Verify HTTP 206 partial byte-range request
    const stream206 = await authFetch(`${baseUrl}/clips/${clipIdA}/video`, {
      headers: { Range: 'bytes=0-1023' },
    });
    assert.equal(stream206.status, 206);
    assert.equal(
      stream206.headers.get('content-range'),
      `bytes 0-1023/${dbClipA.videoSizeBytes}`
    );
    assert.equal(stream206.headers.get('content-length'), '1024');
    const bytes206 = Buffer.from(await stream206.arrayBuffer());
    assert.equal(bytes206.length, 1024);
    assert.deepEqual(bytes206, bytes200.subarray(0, 1024));

    // Verify invalid range returns HTTP 416
    const stream416 = await authFetch(`${baseUrl}/clips/${clipIdA}/video`, {
      headers: { Range: `bytes=${dbClipA.videoSizeBytes + 50}-${dbClipA.videoSizeBytes + 100}` },
    });
    assert.equal(stream416.status, 416);

    // Verify download header preserves attachment filename & cleans up temporary clip while leaving Clip B intact
    const dlRes = await authFetch(`${baseUrl}/clips/${clipIdA}/video?download=1`);
    assert.equal(dlRes.status, 200);
    assert.match(
      dlRes.headers.get('content-disposition') || '',
      new RegExp(`attachment; filename="${clipIdA}\\.mp4"`)
    );
    await dlRes.arrayBuffer();
    await new Promise((r) => setTimeout(r, 200));

    // Backward compatibility: legacy Step 11 document with outputPath only (no videoStorageKey)
    const legacyId = `clip-legacy-${Date.now()}`;
    createdClipIds.push(legacyId);
    await clipRepository.createClip({
      clipId: legacyId,
      jobId: `job-legacy-${Date.now()}`,
      title: 'Legacy Step 11 Clip',
      width: 640,
      height: 360,
      duration: 4,
      videoUrl: `/api/clips/${legacyId}/video`,
      videoStorageKey: null,
      videoStorageProvider: null,
      outputPath: legacyFile,
      outputFilename: path.basename(legacyFile),
    });

    const legacyStream = await authFetch(`${baseUrl}/clips/${legacyId}/video`);
    assert.equal(legacyStream.status, 200);
    assert.equal((await legacyStream.arrayBuffer()).byteLength, sampleBuf.length);

    // Verify Clip A DB doc + stored media file are removed after download, leaving Clip B intact!
    assert.equal(await clipRepository.getClipById(clipIdA), null);
    assert.equal(await storageService.fileExists(dbClipA.videoStorageKey), false);
    assert.equal(await storageService.fileExists(dbClipB.videoStorageKey), true, 'Clip B media must remain intact');

    const afterDelStream = await authFetch(`${baseUrl}/clips/${clipIdA}/video`);
    assert.equal(afterDelStream.status, 404);
  } finally {
    for (const cid of createdClipIds) {
      await authFetch(`${baseUrl}/clips/${cid}`, { method: 'DELETE' }).catch(() => { });
    }
    server.close();
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => { });
  }
});
