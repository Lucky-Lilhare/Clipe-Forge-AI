import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'path';
import {
  validateAndParseYouTubeUrl,
  assertValidYouTubeUrl,
} from '../src/utils/sourceUrlUtils.js';
import {
  getSourceProvider,
  resolveVideoSource,
} from '../src/services/sourceService.js';
import { localFileProvider } from '../src/services/providers/localFileProvider.js';
import { authorizedRemoteProvider } from '../src/services/providers/authorizedRemoteProvider.js';
import { createClipGenerationJob } from '../src/services/clipService.js';
import { validateYouTubeUrl as frontendValidateYouTubeUrl } from '../../src/utils/validators.js';
import { env } from '../src/config/env.js';

test('1-3. Valid youtube.com/watch, youtu.be, and youtube.com/shorts URLs parse video IDs cleanly', () => {
  const watch = validateAndParseYouTubeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s');
  assert.equal(watch.valid, true);
  assert.equal(watch.sourceVideoId, 'dQw4w9WgXcQ');
  assert.equal(watch.urlFormat, 'watch');

  const shortLink = validateAndParseYouTubeUrl('https://youtu.be/9bZkp7q19f0?si=demo');
  assert.equal(shortLink.valid, true);
  assert.equal(shortLink.sourceVideoId, '9bZkp7q19f0');
  assert.equal(shortLink.urlFormat, 'shortlink');

  const shorts = validateAndParseYouTubeUrl('https://youtube.com/shorts/aqz-KE-bpKQ');
  assert.equal(shorts.valid, true);
  assert.equal(shorts.sourceVideoId, 'aqz-KE-bpKQ');
  assert.equal(shorts.urlFormat, 'shorts');

  // Verify frontend validator matches
  assert.equal(frontendValidateYouTubeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ').sourceVideoId, 'dQw4w9WgXcQ');
  assert.equal(frontendValidateYouTubeUrl('https://youtu.be/9bZkp7q19f0').sourceVideoId, '9bZkp7q19f0');
  assert.equal(frontendValidateYouTubeUrl('https://youtube.com/shorts/aqz-KE-bpKQ').sourceVideoId, 'aqz-KE-bpKQ');
});

test('4-5. Invalid YouTube URLs, local paths, and missing video IDs are rejected', () => {
  const invalidUrls = [
    '',
    'not-a-url',
    'https://vimeo.com/123456789',
    'C:\\Users\\google\\Desktop\\video.mp4',
    '/var/tmp/video.mp4',
    'file:///C:/video.mp4',
  ];

  for (const url of invalidUrls) {
    const res = validateAndParseYouTubeUrl(url);
    assert.equal(res.valid, false, `Expected invalid for ${url}`);
    assert.equal(frontendValidateYouTubeUrl(url).valid, false);
  }

  const missingIds = [
    'https://www.youtube.com/watch',
    'https://www.youtube.com/watch?v=',
    'https://youtu.be/',
    'https://www.youtube.com/shorts/',
    'https://www.youtube.com/watch?v=short',
  ];

  for (const url of missingIds) {
    assert.throws(
      () => assertValidYouTubeUrl(url),
      /missing|invalid|malformed/i,
      `Expected assertValidYouTubeUrl to throw for ${url}`
    );
    assert.equal(frontendValidateYouTubeUrl(url).valid, false);
  }
});

test('6 & 9. Local source provider validates file, probes normalized FFprobe metadata, and avoids unnecessary copy', async () => {
  const samplePath = path.join(env.samplesDir, 'sample-video.mp4');
  const acquired = await localFileProvider.acquireSource({
    sourceVideoId: '9bZkp7q19f0',
    configuredPath: samplePath,
  });

  assert.equal(acquired.sourceType, 'local');
  assert.equal(acquired.localPath, path.resolve(samplePath));
  assert.equal(acquired.isTemporary, false);
  assert.equal(acquired.format, 'mp4');
  assert.equal(acquired.width, 1280);
  assert.equal(acquired.height, 720);
  assert.equal(acquired.hasAudio, true);
  assert.ok(acquired.duration > 30);
  assert.ok(acquired.fps > 0);
});

test('7-8. Local source provider rejects missing files and unsupported formats cleanly', async () => {
  await assert.rejects(
    () =>
      localFileProvider.acquireSource({
        configuredPath: path.join(env.tmpRoot, 'does-not-exist-12345.mp4'),
      }),
    (err) => err.statusCode === 404 && /not found/i.test(err.message)
  );

  const tmpTxt = path.join(env.tmpRoot, `unsupported-${Date.now()}.txt`);
  await fs.mkdir(env.tmpRoot, { recursive: true });
  await fs.writeFile(tmpTxt, 'not a video');

  try {
    await assert.rejects(
      () => localFileProvider.acquireSource({ configuredPath: tmpTxt }),
      (err) => err.statusCode === 400 && /Unsupported local video format/i.test(err.message)
    );
  } finally {
    await fs.rm(tmpTxt, { force: true });
  }
});

test('10-11. Provider selection resolves local & authorized_remote, rejects unsupported provider, and rejects API local paths', async () => {
  assert.equal(getSourceProvider('local'), localFileProvider);
  assert.equal(getSourceProvider('authorized_remote'), authorizedRemoteProvider);

  assert.throws(
    () => getSourceProvider('youtube_scraper'),
    (err) => err.statusCode === 400 && /Unsupported VIDEO_SOURCE_PROVIDER/i.test(err.message)
  );

  await assert.rejects(
    () =>
      resolveVideoSource({
        youtubeUrl: 'https://youtu.be/9bZkp7q19f0',
        inputDir: env.tmpRoot,
        providerName: 'authorized_remote',
      }),
    (err) => err.statusCode === 501 && /not configured/i.test(err.message)
  );

  await assert.rejects(
    () =>
      createClipGenerationJob({
        youtubeUrl: 'https://youtu.be/9bZkp7q19f0',
        sourcePath: 'C:\\secret\\file.mp4',
      }),
    (err) => err.statusCode === 400 && /not accepted/i.test(err.message)
  );
});
