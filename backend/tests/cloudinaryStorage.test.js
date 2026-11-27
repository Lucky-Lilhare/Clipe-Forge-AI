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
import {
  buildClipStorageKey,
  getStorageProvider,
  getStorageStatus,
  initMediaStorage,
  registerStorageProvider,
  storageService,
} from '../src/services/storage/storageService.js';
import {
  cloudinaryStorageProvider,
  createCloudinaryStorageProvider,
  toCloudinaryPublicId,
} from '../src/services/storage/cloudinaryStorageProvider.js';
import {
  createAuthenticatedTestServer,
  getTestMongoUri,
} from './setupTestDb.js';

function createMockCloudinaryEnv() {
  const assets = new Map();
  let uploadCalls = 0;
  let destroyCalls = 0;
  const lastRequestedRanges = [];

  const mockClient = {
    configuredWith: null,
    config(cfg) {
      this.configuredWith = cfg;
    },
    api: {
      async resource(publicId) {
        const entry = assets.get(publicId);
        if (!entry) {
          const err = new Error('Resource not found');
          err.http_code = 404;
          throw err;
        }
        return {
          public_id: publicId,
          bytes: entry.buffer.length,
          format: 'mp4',
          secure_url: entry.secureUrl,
          created_at: entry.createdAt,
        };
      },
    },
    uploader: {
      async upload(sourcePath, options) {
        uploadCalls += 1;
        const buf = await fs.readFile(sourcePath);
        const publicId = options.public_id;
        assets.set(publicId, {
          buffer: buf,
          secureUrl: `https://res.cloudinary.com/demo-cloud/video/upload/v1/${publicId}.mp4`,
          createdAt: new Date().toISOString(),
        });
        return {
          public_id: publicId,
          bytes: buf.length,
          format: options.format || 'mp4',
          secure_url: assets.get(publicId).secureUrl,
        };
      },
      upload_stream(options, cb) {
        uploadCalls += 1;
        const chunks = [];
        return {
          write(chunk) {
            chunks.push(Buffer.from(chunk));
          },
          end() {
            const buf = Buffer.concat(chunks);
            const publicId = options.public_id;
            const secureUrl = `https://res.cloudinary.com/demo-cloud/video/upload/v1/${publicId}.mp4`;
            assets.set(publicId, {
              buffer: buf,
              secureUrl,
              createdAt: new Date().toISOString(),
            });
            cb(null, {
              public_id: publicId,
              bytes: buf.length,
              format: options.format || 'mp4',
              secure_url: secureUrl,
            });
          },
          on() {
            return this;
          },
          once() {
            return this;
          },
          emit() {},
        };
      },
      async destroy(publicId) {
        destroyCalls += 1;
        const existed = assets.delete(publicId);
        return { result: existed ? 'ok' : 'not found' };
      },
    },
    url(publicId, opts = {}) {
      return `https://res.cloudinary.com/demo-cloud/video/upload/${publicId}.${opts.format || 'mp4'}`;
    },
  };

  async function mockFetch(url, { headers = {} } = {}) {
    let matched = null;
    for (const entry of assets.values()) {
      if (entry.secureUrl === url) {
        matched = entry;
        break;
      }
    }
    if (!matched) {
      return { ok: false, status: 404, body: null };
    }

    lastRequestedRanges.push(headers.Range || null);

    let slice = matched.buffer;
    let status = 200;
    if (headers.Range) {
      const m = /^bytes=(\d+)-(\d+)$/.exec(headers.Range);
      if (m) {
        const start = Number(m[1]);
        const end = Number(m[2]);
        slice = matched.buffer.subarray(start, end + 1);
        status = 206;
      }
    }

    return {
      ok: true,
      status,
      body: Readable.toWeb(Readable.from([slice])),
    };
  }

  return {
    assets,
    mockClient,
    mockFetch,
    getUploadCalls: () => uploadCalls,
    getDestroyCalls: () => destroyCalls,
    getLastRequestedRanges: () => lastRequestedRanges,
  };
}

function startTestServer() {
  return createAuthenticatedTestServer(app, 'cloudinary');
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

test('1. Cloudinary initialization validates required credentials, fails explicitly without silent fallback, and scrubs secrets', async () => {
  const missingProvider = createCloudinaryStorageProvider({
    cloudName: '',
    apiKey: '',
    apiSecret: '',
  });

  await assert.rejects(
    () => missingProvider.init(),
    /CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET/
  );

  // Provider selection must remain explicit: switching to unsupported fails cleanly
  assert.throws(() => getStorageProvider('invalid-cloud'), /Unsupported MEDIA_STORAGE_PROVIDER/i);

  // Error messages never echo apiSecret
  const secretValue = 'super-secret-do-not-leak-999';
  const brokenProvider = createCloudinaryStorageProvider({
    cloudName: 'demo',
    apiKey: 'key-123',
    apiSecret: secretValue,
    cloudinaryClient: {
      config() {},
      api: {
        async resource() {
          throw new Error(`Auth failure using ${secretValue}`);
        },
      },
      uploader: {},
    },
  });

  await assert.rejects(
    () => brokenProvider.getFileMetadata('clips/clip-sec/video.mp4'),
    (err) => {
      assert.equal(err.message.includes(secretValue), false, 'API secret must be scrubbed');
      assert.ok(err.message.includes('[REDACTED]'));
      return true;
    }
  );
});

test('2. Cloudinary public ID mapping is deterministic, avoids duplicate folders, and rejects path traversal', () => {
  assert.equal(
    toCloudinaryPublicId('clips/clip-abc-123/video.mp4', 'clipforge'),
    'clipforge/clips/clip-abc-123/video'
  );
  assert.equal(
    toCloudinaryPublicId('clipforge/clips/clip-abc-123/video', 'clipforge'),
    'clipforge/clips/clip-abc-123/video'
  );
  assert.equal(
    toCloudinaryPublicId('clips/clip-abc-123/video.mp4', ''),
    'clips/clip-abc-123/video'
  );

  assert.throws(() => toCloudinaryPublicId('../etc/passwd', 'clipforge'), /Invalid/);
  assert.throws(() => toCloudinaryPublicId('clips\\win\\video.mp4', 'clipforge'), /Invalid/);
});

test('3. Mocked Cloudinary provider: saveFile, duplicate prevention, metadata, fileExists, range streaming, and idempotent delete', async () => {
  const envMock = createMockCloudinaryEnv();
  const provider = createCloudinaryStorageProvider({
    cloudName: 'demo-cloud',
    apiKey: 'demo-key',
    apiSecret: 'demo-secret-xyz',
    folder: 'clipforge',
    cloudinaryClient: envMock.mockClient,
    fetchFn: envMock.mockFetch,
  });

  const scratchMp4 = path.join(env.tmpRoot, `cld-unit-${Date.now()}.mp4`);
  try {
    const initRes = await provider.init();
    assert.deepEqual(initRes, { provider: 'cloudinary', ready: true });
    assert.equal(envMock.mockClient.configuredWith.cloud_name, 'demo-cloud');
    assert.equal(envMock.mockClient.configuredWith.secure, true);

    const payload = Buffer.from('CLOUDINARY-VIDEO-TEST-PAYLOAD-0123456789');
    await fs.writeFile(scratchMp4, payload);

    const key = buildClipStorageKey('clip-cld-1', 'video.mp4');
    assert.equal(await provider.fileExists(key), false);

    // First upload
    const saved1 = await provider.saveFile({
      sourcePath: scratchMp4,
      storageKey: key,
      contentType: 'video/mp4',
    });
    assert.equal(saved1.storageProvider, 'cloudinary');
    assert.equal(saved1.storageKey, 'clipforge/clips/clip-cld-1/video');
    assert.equal(saved1.sizeBytes, payload.length);
    assert.equal(envMock.getUploadCalls(), 1);
    assert.equal(await provider.fileExists(saved1.storageKey), true);

    // Duplicate upload with same storage key skips duplicate upload call
    const saved2 = await provider.saveFile({
      sourcePath: scratchMp4,
      storageKey: key,
      contentType: 'video/mp4',
    });
    assert.equal(saved2.storageKey, saved1.storageKey);
    assert.equal(envMock.getUploadCalls(), 1, 'Duplicate saveFile must reuse existing asset');

    // Metadata + stream + byte-range
    const meta = await provider.getFileMetadata(saved1.storageKey);
    assert.equal(meta.sizeBytes, payload.length);
    assert.match(meta.secureUrl, /^https:\/\/res\.cloudinary\.com\//);

    const ranged = await provider.getFile(saved1.storageKey, { start: 0, end: 9 });
    const chunks = [];
    for await (const c of ranged.stream) chunks.push(c);
    assert.equal(Buffer.concat(chunks).toString('utf8'), 'CLOUDINARY');
    assert.equal(envMock.getLastRequestedRanges().at(-1), 'bytes=0-9');

    // Delete + idempotent second delete
    const del1 = await provider.deleteFile(saved1.storageKey);
    assert.equal(del1.deleted, true);
    assert.equal(await provider.fileExists(saved1.storageKey), false);

    const del2 = await provider.deleteFile(saved1.storageKey);
    assert.equal(del2.deleted, false);
    const clean = await provider.cleanupFile(saved1.storageKey);
    assert.equal(clean.cleaned, true);
  } finally {
    await fs.rm(scratchMp4, { force: true }).catch(() => {});
  }
});

test('4. Integration with Express + MongoDB: Cloudinary generation, health secret safety, restart persistence, local backward compatibility, and delete', async () => {
  const prevProviderEnv = env.mediaStorageProvider;
  const envMock = createMockCloudinaryEnv();
  const mockCloudProvider = createCloudinaryStorageProvider({
    cloudName: 'demo-cloud',
    apiKey: 'demo-key-public',
    apiSecret: 'super-hidden-cloudinary-secret',
    folder: 'clipforge',
    cloudinaryClient: envMock.mockClient,
    fetchFn: envMock.mockFetch,
  });

  const scratchDir = path.join(env.tmpRoot, `cld-e2e-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });
  const sampleMp4 = path.join(scratchDir, 'sample-cld.mp4');

  const { server, baseUrl, user, authFetch } = await startTestServer();
  const createdClipIds = [];

  try {
    await generateDeveloperSampleVideo(sampleMp4, 4);
    const sampleBuf = await fs.readFile(sampleMp4);

    // 1. Seed a legacy/existing LOCAL clip while local provider is active
    const localClipId = `clip-local-compat-${Date.now()}`;
    createdClipIds.push(localClipId);
    const localKey = buildClipStorageKey(localClipId, 'video.mp4', user.id);
    const localSaved = await storageService.saveFile({
      providerName: 'local',
      sourcePath: sampleMp4,
      storageKey: localKey,
      contentType: 'video/mp4',
    });
    await clipRepository.createClip({
      clipId: localClipId,
      userId: user.id,
      jobId: `job-local-${Date.now()}`,
      title: 'Existing Local Clip',
      width: 640,
      height: 360,
      duration: 4,
      videoUrl: `/api/clips/${localClipId}/video`,
      videoStorageProvider: 'local',
      videoStorageKey: localSaved.storageKey,
      videoMimeType: 'video/mp4',
      videoSizeBytes: localSaved.sizeBytes,
    });

    // 2. Switch active provider to mocked Cloudinary via provider config
    registerStorageProvider('cloudinary', mockCloudProvider);
    env.mediaStorageProvider = 'cloudinary';

    // Verify /api/health reports cloudinary ready without leaking API secret or key
    const healthRes = await fetch(`${baseUrl}/health`);
    const healthText = await healthRes.text();
    const healthJson = JSON.parse(healthText);
    assert.equal(healthJson.ready, true);
    assert.deepEqual(healthJson.mediaStorage, { provider: 'cloudinary', ready: true });
    assert.equal(healthText.includes('super-hidden-cloudinary-secret'), false);
    assert.equal(healthText.includes('demo-key-public'), false);

    // 3. Upload & generate new clip via Cloudinary provider
    const form = new FormData();
    form.append('video', new Blob([sampleBuf], { type: 'video/mp4' }), 'cloud-src.mp4');
    const upRes = await authFetch(`${baseUrl}/clips/upload`, { method: 'POST', body: form });
    assert.equal(upRes.status, 201);
    const { source } = await upRes.json();

    const genRes = await authFetch(`${baseUrl}/clips/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceId: source.sourceId,
        duration: 30,
        aspectRatio: '9:16',
        autoCaptions: false,
        aiSelectBestMoments: false,
        startTime: 0,
      }),
    });
    assert.equal(genRes.status, 202);
    const { job: initJob } = await genRes.json();
    const { job: doneJob } = await pollJobUntilDone(baseUrl, initJob.jobId, authFetch);
    assert.equal(doneJob.status, 'completed');
    const cloudClipId = doneJob.clipId;
    createdClipIds.push(cloudClipId);

    // Verify MongoDB document metadata has cloudinary provider & safe storage key, zero secrets
    const dbCloudClip = await clipRepository.getClipById(cloudClipId);
    assert.equal(dbCloudClip.videoStorageProvider, 'cloudinary');
    assert.equal(dbCloudClip.videoStorageKey, `clipforge/clips/${cloudClipId}/video`);
    assert.equal(dbCloudClip.outputPath, null);
    assert.equal(JSON.stringify(dbCloudClip).includes('super-hidden-cloudinary-secret'), false);

    // 4. Simulate server restart
    await disconnectDatabase();
    await connectDatabase(getTestMongoUri());
    await initMediaStorage('cloudinary');

    // Verify new Cloudinary clip streams (200, 206) after restart
    const c200 = await authFetch(`${baseUrl}/clips/${cloudClipId}/video`);
    assert.equal(c200.status, 200);
    assert.equal(c200.headers.get('content-type'), 'video/mp4');
    assert.equal((await c200.arrayBuffer()).byteLength, dbCloudClip.videoSizeBytes);

    const c206 = await authFetch(`${baseUrl}/clips/${cloudClipId}/video`, {
      headers: { Range: 'bytes=0-511' },
    });
    assert.equal(c206.status, 206);
    assert.equal((await c206.arrayBuffer()).byteLength, 512);

    // 5. Existing local clip MUST STILL stream cleanly while Cloudinary is active
    const localCompatRes = await authFetch(`${baseUrl}/clips/${localClipId}/video`);
    assert.equal(localCompatRes.status, 200);
    assert.equal((await localCompatRes.arrayBuffer()).byteLength, localSaved.sizeBytes);

    // 6. Downloading Cloudinary clip (?download=1) preserves attachment header AND removes MongoDB doc + Cloudinary asset automatically
    const cDl = await authFetch(`${baseUrl}/clips/${cloudClipId}/video?download=1`);
    assert.equal(cDl.status, 200);
    assert.match(cDl.headers.get('content-disposition') || '', /attachment;/);
    await cDl.arrayBuffer();
    await new Promise((r) => setTimeout(r, 200));

    assert.equal(await clipRepository.getClipById(cloudClipId), null);
    assert.equal(await mockCloudProvider.fileExists(dbCloudClip.videoStorageKey), false);
    assert.equal(envMock.getDestroyCalls(), 1);
  } finally {
    env.mediaStorageProvider = prevProviderEnv;
    registerStorageProvider('cloudinary', cloudinaryStorageProvider);
    for (const cid of createdClipIds) {
      await authFetch(`${baseUrl}/clips/${cid}`, { method: 'DELETE' }).catch(() => {});
    }
    server.close();
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => {});
  }
});
