import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import express from 'express';
import app from '../src/app.js';
import {
  buildSafeUploadFilename,
  createVideoUploadMiddleware,
} from '../src/middleware/uploadMiddleware.js';
import {
  uploadFileProvider,
  hasRegisteredUpload,
} from '../src/services/providers/uploadFileProvider.js';
import {
  getSourceProvider,
  resolveVideoSource,
} from '../src/services/sourceService.js';
import { processClipJob } from '../src/services/videoService.js';
import { detectFfmpegCapabilities } from '../src/services/ffmpegService.js';
import { uploadClipSource } from '../src/controllers/clipController.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { env } from '../src/config/env.js';
import { createAuthenticatedTestServer, createSafeTestServer } from './setupTestDb.js';

const execFileAsync = promisify(execFile);

function startTestServer(expressApp = app, authenticated = true) {
  return authenticated
    ? createAuthenticatedTestServer(expressApp, 'upload')
    : createSafeTestServer(expressApp);
}

async function createSampleVideoFile(outputPath, formatArgs = []) {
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
    ...formatArgs,
    outputPath,
  ]);
}

async function uploadMultipartFile(url, fieldName, filePath, originalName, mimeType, headers = {}) {
  const fileBuffer = await fs.readFile(filePath);
  const form = new FormData();
  const blob = new Blob([fileBuffer], { type: mimeType });
  form.append(fieldName, blob, originalName);
  return fetch(url, { method: 'POST', headers, body: form });
}

test('1-3 & 8 & 10-11. Valid MP4, MOV, WebM uploads generate safe server filenames, register uploadFileProvider, and hide internal paths', async () => {
  const scratchDir = path.join(env.tmpRoot, `upload-test-fixtures-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });

  const mp4Path = path.join(scratchDir, 'input.mp4');
  const movPath = path.join(scratchDir, 'input.mov');
  const webmPath = path.join(scratchDir, 'input.webm');

  await Promise.all([
    createSampleVideoFile(mp4Path, ['-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac']),
    createSampleVideoFile(movPath, ['-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-f', 'mov']),
    createSampleVideoFile(webmPath, ['-c:v', 'libvpx', '-b:v', '300k', '-c:a', 'libopus', '-f', 'webm']),
  ]);

  assert.equal(getSourceProvider('upload'), uploadFileProvider);

  // Verify safe filename strips traversal & original filename
  const safeName = buildSafeUploadFilename('../../etc/passwd/../../../evil.mov');
  assert.match(safeName, /^upload-\d+-[a-f0-9]+\.mov$/);
  assert.equal(safeName.includes('evil'), false);
  assert.equal(safeName.includes('..'), false);

  const { server, baseUrl, authHeaders } = await startTestServer();
  const uploadedIds = [];

  try {
    const cases = [
      { path: mp4Path, name: '../../tricky name.mp4', mime: 'video/mp4', expectedFormat: 'mp4' },
      { path: movPath, name: 'clip.mov', mime: 'video/quicktime', expectedFormat: 'mov' },
      { path: webmPath, name: 'clip.webm', mime: 'video/webm', expectedFormat: 'webm' },
    ];

    for (const item of cases) {
      const res = await uploadMultipartFile(
        `${baseUrl}/clips/upload`,
        'video',
        item.path,
        item.name,
        item.mime,
        authHeaders
      );
      const data = await res.json();
      assert.equal(res.status, 201, `Upload failed for ${item.name}: ${data.message}`);
      assert.equal(data.success, true);
      assert.equal(data.source.sourceType, 'upload');
      assert.ok(data.source.sourceId.startsWith('upload-'));
      assert.equal(data.source.sourceWidth, 640);
      assert.equal(data.source.sourceHeight, 360);
      assert.ok(data.source.sourceDuration >= 3.5);
      assert.equal(data.source.hasAudio, true);
      assert.equal(data.source.filePath, undefined, 'Never expose internal filesystem path');
      assert.equal(data.source.localPath, undefined, 'Never expose localPath');
      uploadedIds.push(data.source.sourceId);

      // Verify sourceService resolves the uploaded sourceId cleanly
      const resolved = await resolveVideoSource({
        sourceId: data.source.sourceId,
        inputDir: scratchDir,
      });
      assert.equal(resolved.sourceType, 'upload');
      assert.equal(resolved.sourceVideoId, null);
      assert.equal(resolved.isTemporary, true);
      assert.equal(resolved.width, 640);
      assert.equal(resolved.height, 360);
      await resolved.cleanup();
      assert.equal(await hasRegisteredUpload(data.source.sourceId), false);
    }
  } finally {
    server.close();
    await fs.rm(scratchDir, { recursive: true, force: true });
  }
});

test('4-7. Rejects unsupported extension, oversized file, missing file, and fake disguised non-video file with cleanup', async () => {
  const scratchDir = path.join(env.tmpRoot, `upload-invalid-fixtures-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });

  const { server, baseUrl, authHeaders, authFetch } = await startTestServer();

  // Separate miniature app with 512-byte limit to test oversized rejection cleanly
  const tinyApp = express();
  tinyApp.post(
    '/api/clips/upload',
    createVideoUploadMiddleware({ maxSizeBytes: 512, uploadsDir: env.uploadsDir }),
    uploadClipSource
  );
  tinyApp.use(errorHandler);
  const { server: tinyServer, baseUrl: tinyBaseUrl } = await startTestServer(tinyApp, false);

  try {
    // 4. Unsupported extension (.txt)
    const txtPath = path.join(scratchDir, 'notes.txt');
    await fs.writeFile(txtPath, 'hello world');
    const badExtRes = await uploadMultipartFile(
      `${baseUrl}/clips/upload`,
      'video',
      txtPath,
      'notes.txt',
      'text/plain',
      authHeaders
    );
    assert.equal(badExtRes.status, 400);

    // 5. Oversized upload
    const bigBufPath = path.join(scratchDir, 'too-big.mp4');
    await fs.writeFile(bigBufPath, Buffer.alloc(2048, 0));
    const overRes = await uploadMultipartFile(
      `${tinyBaseUrl}/clips/upload`,
      'video',
      bigBufPath,
      'too-big.mp4',
      'video/mp4'
    );
    assert.equal(overRes.status, 413);

    // 6. Missing upload
    const missingRes = await authFetch(`${baseUrl}/clips/upload`, {
      method: 'POST',
      body: new FormData(),
    });
    assert.equal(missingRes.status, 400);

    // 7. Disguised non-video file with .mp4 extension -> FFprobe rejects & removes temp file
    const fakeMp4Path = path.join(scratchDir, 'disguised.mp4');
    await fs.writeFile(fakeMp4Path, 'this is definitely not an mp4 container');
    const uploadsBefore = await fs.readdir(env.uploadsDir).catch(() => []);
    const fakeRes = await uploadMultipartFile(
      `${baseUrl}/clips/upload`,
      'video',
      fakeMp4Path,
      'disguised.mp4',
      'video/mp4',
      authHeaders
    );
    assert.equal(fakeRes.status, 400);
    const uploadsAfter = await fs.readdir(env.uploadsDir).catch(() => []);
    assert.deepEqual(uploadsAfter, uploadsBefore, 'Invalid disguised upload must be deleted');
  } finally {
    server.close();
    tinyServer.close();
    await fs.rm(scratchDir, { recursive: true, force: true });
  }
});

test('12-17. Full upload pipeline: Whisper runs once, Captions ON/OFF, 1080x1920 output, and cleanup after success & failure', async () => {
  const scratchDir = path.join(env.tmpRoot, `upload-pipeline-fixtures-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });
  const sampleMp4 = path.join(scratchDir, 'owned-video.mp4');
  await createSampleVideoFile(sampleMp4, ['-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac']);

  const { server, baseUrl, authHeaders } = await startTestServer();
  const jobIds = [];

  try {
    // A. Upload -> processClipJob with AI ON + Captions ON + Whisper spy
    const up1 = await uploadMultipartFile(
      `${baseUrl}/clips/upload`,
      'video',
      sampleMp4,
      'owned-video.mp4',
      'video/mp4',
      authHeaders
    );
    const { source: src1 } = await up1.json();
    assert.equal(await hasRegisteredUpload(src1.sourceId), true);

    let whisperCalls = 0;
    const stubTranscribe = async () => {
      whisperCalls += 1;
      return {
        language: 'en',
        asrLanguage: 'en',
        provider: 'test-stub',
        duration: 4,
        text: 'This uploaded clip works end to end.',
        segments: [{ start: 0.2, end: 3.6, text: 'This uploaded clip works end to end.' }],
      };
    };

    const jobOn = `job-up-on-${Date.now()}`;
    const clipOn = `clip-up-on-${Date.now()}`;
    jobIds.push(jobOn);

    const resOn = await processClipJob(
      {
        jobId: jobOn,
        clipId: clipOn,
        sourceId: src1.sourceId,
        duration: 30,
        aspectRatio: '9:16',
        autoCaptions: true,
        captionLanguage: 'en',
        aiSelectBestMoments: true,
      },
      { transcribeFn: stubTranscribe }
    );

    assert.equal(whisperCalls, 1);
    assert.equal(resOn.sourceType, 'upload');
    assert.equal(resOn.sourceVideoId, null);
    assert.equal(resOn.captions, true);
    assert.equal(resOn.captionRendered, true);
    assert.equal(resOn.width, 1080);
    assert.equal(resOn.height, 1920);
    assert.equal(await hasRegisteredUpload(src1.sourceId), false, 'Uploaded file cleaned up after success');

    // B. Upload -> processClipJob with Captions OFF
    const up2 = await uploadMultipartFile(
      `${baseUrl}/clips/upload`,
      'video',
      sampleMp4,
      'owned-video-2.mp4',
      'video/mp4',
      authHeaders
    );
    const { source: src2 } = await up2.json();

    const jobOff = `job-up-off-${Date.now()}`;
    const clipOff = `clip-up-off-${Date.now()}`;
    jobIds.push(jobOff);

    const resOff = await processClipJob(
      {
        jobId: jobOff,
        clipId: clipOff,
        sourceId: src2.sourceId,
        startTime: 0,
        duration: 30,
        aspectRatio: '9:16',
        autoCaptions: false,
        captionLanguage: null,
        aiSelectBestMoments: false,
      },
      { transcribeFn: stubTranscribe }
    );

    assert.equal(resOff.captions, false);
    assert.equal(resOff.captionLanguage, null);
    assert.equal(resOff.captionRendered, false);
    assert.equal(resOff.width, 1080);
    assert.equal(resOff.height, 1920);
    assert.equal(await hasRegisteredUpload(src2.sourceId), false, 'Uploaded file cleaned up with captions OFF');

    // C. Upload -> processClipJob failure (transcription error) STILL cleans up uploaded file
    const up3 = await uploadMultipartFile(
      `${baseUrl}/clips/upload`,
      'video',
      sampleMp4,
      'owned-video-fail.mp4',
      'video/mp4',
      authHeaders
    );
    const { source: src3 } = await up3.json();
    const jobFail = `job-up-fail-${Date.now()}`;
    jobIds.push(jobFail);

    await assert.rejects(
      () =>
        processClipJob(
          {
            jobId: jobFail,
            clipId: `clip-up-fail-${Date.now()}`,
            sourceId: src3.sourceId,
            duration: 30,
            aspectRatio: '9:16',
            autoCaptions: true,
            captionLanguage: 'en',
            aiSelectBestMoments: true,
          },
          {
            transcribeFn: async () => {
              throw new Error('Simulated transcription failure');
            },
          }
        ),
      /Simulated transcription failure/
    );

    assert.equal(
      await hasRegisteredUpload(src3.sourceId),
      false,
      'Uploaded source MUST be cleaned up even when processing fails'
    );
  } finally {
    server.close();
    await fs.rm(scratchDir, { recursive: true, force: true });
    await Promise.all(
      jobIds.map((jid) =>
        fs.rm(path.join(env.tmpRoot, jid), { recursive: true, force: true })
      )
    );
  }
});
