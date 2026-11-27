import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'path';
import app from '../src/app.js';
import { env } from '../src/config/env.js';
import { clipRepository } from '../src/repositories/clipRepository.js';
import {
  detectFfmpegCapabilities,
  extractAudioForTranscription,
  generateDeveloperSampleVideo,
} from '../src/services/ffmpegService.js';
import {
  classifyYouTubeDownloadError,
  detectYtDlpBinary,
  youtubeProvider,
} from '../src/services/providers/youtubeProvider.js';
import { getSourceProvider, resolveVideoSource } from '../src/services/sourceService.js';
import { transcribeAudio } from '../src/services/transcriptionService.js';
import { processClipJob, getVideoMetadata } from '../src/services/videoService.js';
import { startClipGenerationJob } from '../src/services/clipService.js';
import { createAuthenticatedTestServer, createTestAuthSession } from './setupTestDb.js';

const execFileAsync = promisify(execFile);

/**
 * Generates a spoken 1280x720 MP4 using Windows SAPI + FFmpeg (or clean speech fallback WAV)
 * so real Whisper transcription tests run deterministically offline without network flakiness.
 */
async function createSpokenTestMp4(outputMp4Path, tempDir) {
  const caps = await detectFfmpegCapabilities();
  const ffmpegBin = caps.ffmpeg.path;
  const rawWavPath = path.join(tempDir, `sapi-${Date.now()}.wav`);

  if (process.platform === 'win32') {
    const psScript = [
      'Add-Type -AssemblyName System.Speech',
      '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
      `$s.SetOutputToWaveFile('${rawWavPath.replace(/'/g, "''")}')`,
      "$s.Speak('Why do ninety percent of short form videos lose viewers early? The biggest mistake is skipping spoken hook captions and clean highlight selection. Here is how automated transcription solves that reliably!')",
      '$s.Dispose()',
    ].join('; ');
    await execFileAsync('powershell.exe', ['-NoProfile', '-Command', psScript], {
      timeout: 20000,
    });
  } else {
    throw new Error('Windows SAPI helper requires win32');
  }

  await execFileAsync(ffmpegBin, [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=1280x720:rate=24:duration=14',
    '-i',
    rawWavPath,
    '-t',
    '14',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '96k',
    outputMp4Path,
  ]);
  await fs.rm(rawWavPath, { force: true }).catch(() => {});
}

async function pollUntilTerminal(baseUrl, jobId, authFetch, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await authFetch(`${baseUrl}/clips/jobs/${encodeURIComponent(jobId)}`);
    const data = await res.json();
    if (
      data?.job?.status === 'completed' ||
      data?.job?.status === 'failed' ||
      data?.job?.status === 'cancelled'
    ) {
      return data.job;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

test('Test A0. yt-dlp dependency resolver prioritizes YT_DLP_PATH > project-local > system PATH, supports spaces, and fails loudly when missing', async () => {
  // 1. Explicit YT_DLP_PATH (including quotes & spaces on Windows) wins over everything else
  const spacePath = 'C:\\Program Files\\Video Tools\\yt-dlp.exe';
  const resExplicit = await detectYtDlpBinary({
    configuredPath: `"${spacePath}"`,
    backendRoot: 'C:\\FakeBackend',
    existsFn: (p) => path.resolve(p) === path.resolve(spacePath),
    execFn: async (bin, args) => {
      assert.equal(bin, path.resolve(spacePath));
      assert.deepEqual(args, ['--version']);
      return { stdout: '2026.11.23\n' };
    },
  });
  assert.equal(resExplicit.ok, true);
  assert.equal(resExplicit.source, 'env');
  assert.equal(resExplicit.version, '2026.11.23');

  // 2. Project-local executable wins over system PATH when YT_DLP_PATH is blank
  const localRoot = path.resolve('C:\\App With Spaces\\backend');
  const expectedLocalExe = path.join(
    localRoot,
    'bin',
    process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'
  );
  const resLocal = await detectYtDlpBinary({
    configuredPath: '',
    backendRoot: localRoot,
    existsFn: (p) => path.resolve(p) === expectedLocalExe,
    execFn: async (bin) => {
      if (bin === expectedLocalExe) return { stdout: '2026.11.23-local\n' };
      throw new Error('Unexpected fallback');
    },
  });
  assert.equal(resLocal.ok, true);
  assert.equal(resLocal.source, 'local');
  assert.equal(resLocal.path, expectedLocalExe);

  // 3. System PATH lookup resolves when neither YT_DLP_PATH nor project-local exists
  const resSystem = await detectYtDlpBinary({
    configuredPath: '',
    backendRoot: localRoot,
    existsFn: () => false,
    execFn: async (bin) => {
      if (bin === 'where.exe' || bin === 'which') {
        return { stdout: 'C:\\Tools With Spaces\\yt-dlp.exe\n' };
      }
      if (bin === 'C:\\Tools With Spaces\\yt-dlp.exe') {
        return { stdout: '2026.11.23-sys\n' };
      }
      throw new Error('Not found');
    },
  });
  assert.equal(resSystem.ok, true);
  assert.equal(resSystem.source, 'system');

  // 4. Real local executable / configured environment on this Windows machine works cleanly
  const realCheck = await detectYtDlpBinary(true);
  assert.equal(realCheck.ok, true, `Expected real yt-dlp detection to succeed: ${realCheck.reason}`);
  assert.ok(realCheck.version && /^\d{4}\./.test(realCheck.version));

  // 5. Missing binary returns structured DEPENDENCY_UNAVAILABLE (never silently falls back to sample video)
  const prevYtDlp = env.ytDlpPath;
  const origExecCheck = await detectYtDlpBinary({
    configuredPath: path.join(env.tmpRoot, `nonexistent-yt-dlp-${Date.now()}.exe`),
    backendRoot: localRoot,
    existsFn: () => false,
  });
  assert.equal(origExecCheck.ok, false);
  assert.match(origExecCheck.reason, /YT_DLP_PATH/);

  env.ytDlpPath = path.join(env.tmpRoot, `missing-yt-dlp-${Date.now()}.exe`);
  try {
    await assert.rejects(
      () =>
        youtubeProvider.acquireSource({
          youtubeUrl: 'https://www.youtube.com/watch?v=_eeZQw9PBc0',
        }),
      (err) => err.statusCode === 503 && err.errorCode === 'DEPENDENCY_UNAVAILABLE'
    );
  } finally {
    env.ytDlpPath = prevYtDlp;
    await detectYtDlpBinary(true);
  }
});

test('Test A. YouTube source provider verifies video/audio streams, extracts valid 16kHz mono PCM16 WAV, and respects access controls', async () => {
  assert.equal(getSourceProvider('youtube'), youtubeProvider);

  // Access-control errors map cleanly without bypassing DRM/private/age gates
  const privErr = classifyYouTubeDownloadError('ERROR: Private video. Sign in if you have access.');
  assert.equal(privErr.statusCode, 403);
  assert.equal(privErr.errorCode, 'YOUTUBE_ACCESS_RESTRICTED');

  const unavailErr = classifyYouTubeDownloadError('ERROR: [youtube] xyz: Video unavailable');
  assert.equal(unavailErr.statusCode, 404);
  assert.equal(unavailErr.errorCode, 'YOUTUBE_VIDEO_UNAVAILABLE');

  const scratchDir = path.join(env.tmpRoot, `yt-test-a-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });
  const wavOut = path.join(scratchDir, 'audio-16k.wav');

  try {
    const sampleSrc = path.join(scratchDir, 'fixture-source.mp4');
    await generateDeveloperSampleVideo(sampleSrc, 5);

    const acquired = await resolveVideoSource({
      youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      inputDir: scratchDir,
      providerName: 'youtube',
      providerOptions: {
        downloadFn: async ({ outputPath }) => {
          await fs.copyFile(sampleSrc, outputPath);
          return { title: 'Test YouTube Source Title' };
        },
      },
    });

    assert.equal(acquired.sourceType, 'youtube');
    assert.equal(acquired.sourceVideoId, 'dQw4w9WgXcQ');
    assert.equal(acquired.sourceLabel, 'Test YouTube Source Title');
    assert.equal(acquired.hasAudio, true);
    assert.equal(acquired.audioCodec, 'aac');
    assert.ok(acquired.audioSampleRate > 0);
    assert.ok(acquired.audioChannels >= 1);
    assert.ok(acquired.duration >= 4.5);

    await extractAudioForTranscription(acquired.localPath, wavOut, {
      sampleRate: 16000,
      channels: 1,
    });
    const wavBuf = await fs.readFile(wavOut);
    assert.ok(wavBuf.length > 16000 * 2 * 4, 'Extracted WAV must have full PCM16 mono payload');
    assert.equal(wavBuf.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wavBuf.toString('ascii', 8, 12), 'WAVE');

    await acquired.cleanup();
    const cleanedExists = await fs
      .access(acquired.localPath)
      .then(() => true)
      .catch(() => false);
    assert.equal(cleanedExists, false, 'cleanup() must delete downloaded YouTube source');
  } finally {
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('Test B & C. Spoken YouTube source transcribes with real Whisper & avoids fallback; genuine no-speech video preserves fallback', async () => {
  const scratchDir = path.join(env.tmpRoot, `yt-test-bc-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });
  const spokenMp4 = path.join(scratchDir, 'spoken-yt.mp4');
  const silentToneMp4 = path.join(scratchDir, 'nospeech-yt.mp4');
  const jobIds = [];

  try {
    await createSpokenTestMp4(spokenMp4, scratchDir);
    // Also verify true digital silence MP4 triggers clean fallback
    const caps = await detectFfmpegCapabilities();
    await execFileAsync(caps.ffmpeg.path, [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=0x111827:s=1280x720:d=6:r=24',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=channel_layout=stereo:sample_rate=44100',
      '-t',
      '6',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      silentToneMp4,
    ]);

    // Test B: Real speech source via YouTube source contract + real Whisper ASR
    const spokenJobId = `job-yt-spoken-${Date.now()}`;
    jobIds.push(spokenJobId);
    const spokenRes = await processClipJob(
      {
        jobId: spokenJobId,
        clipId: `clip-yt-spoken-${Date.now()}`,
        youtubeUrl: 'https://www.youtube.com/watch?v=_eeZQw9PBc0',
        duration: 30,
        aspectRatio: '9:16',
        autoCaptions: true,
        captionLanguage: 'en',
        aiSelectBestMoments: true,
      },
      {
        transcribeFn: transcribeAudio,
        resolveSourceFn: async ({ inputDir }) => {
          const copied = path.join(inputDir, 'dl-spoken.mp4');
          await fs.copyFile(spokenMp4, copied);
          const meta = await getVideoMetadata(copied);
          return {
            sourceType: 'youtube',
            sourceId: 'youtube:_eeZQw9PBc0',
            sourceVideoId: '_eeZQw9PBc0',
            sourceLabel: 'Spoken YouTube Fixture',
            localPath: copied,
            isTemporary: true,
            ...meta,
            cleanup: async () => fs.rm(copied, { force: true }).catch(() => {}),
          };
        },
      }
    );

    assert.ok(
      spokenRes.transcript?.segments?.length > 0,
      'Real spoken audio MUST produce non-empty Whisper segments'
    );
    assert.equal(spokenRes.usedFallback, false, 'Valid spoken transcript must NOT use empty fallback');
    assert.notEqual(
      spokenRes.highlightReason,
      'Fallback to opening segment because no speech transcript was available'
    );
    assert.ok(spokenRes.captionCount > 0);
    assert.equal(spokenRes.captionRendered, true);
    assert.equal(spokenRes.width, 1080);
    assert.equal(spokenRes.height, 1920);

    // Test C: Genuine no-speech source preserves existing fallback reason
    const silentJobId = `job-yt-silent-${Date.now()}`;
    jobIds.push(silentJobId);
    const silentRes = await processClipJob(
      {
        jobId: silentJobId,
        clipId: `clip-yt-silent-${Date.now()}`,
        youtubeUrl: 'https://www.youtube.com/watch?v=_eeZQw9PBc0',
        duration: 30,
        aspectRatio: '9:16',
        autoCaptions: true,
        captionLanguage: 'en',
        aiSelectBestMoments: true,
      },
      {
        transcribeFn: transcribeAudio,
        resolveSourceFn: async ({ inputDir }) => {
          const copied = path.join(inputDir, 'dl-silent.mp4');
          await fs.copyFile(silentToneMp4, copied);
          const meta = await getVideoMetadata(copied);
          return {
            sourceType: 'youtube',
            sourceId: 'youtube:_eeZQw9PBc0',
            sourceVideoId: '_eeZQw9PBc0',
            sourceLabel: 'Silent Tone Fixture',
            localPath: copied,
            isTemporary: true,
            ...meta,
            cleanup: async () => fs.rm(copied, { force: true }).catch(() => {}),
          };
        },
      }
    );

    assert.equal(silentRes.transcript?.segments?.length || 0, 0);
    assert.equal(silentRes.usedFallback, true);
    assert.equal(
      silentRes.highlightReason,
      'Fallback to opening segment because no speech transcript was available'
    );
  } finally {
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => {});
    for (const jid of jobIds) {
      await fs.rm(path.join(env.tmpRoot, jid), { recursive: true, force: true }).catch(() => {});
    }
  }
});

test('Test D & E. Final output videoUrl/bytes trace anonymously without login and auto-clean after download', async () => {
  const { server, baseUrl } = await createAuthenticatedTestServer(app, 'yt-anon');
  const scratchDir = path.join(env.tmpRoot, `yt-test-de-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });
  const createdIds = [];

  try {
    const customSrc = path.join(scratchDir, 'unique-source.mp4');
    await generateDeveloperSampleVideo(customSrc, 4);

    // Override env.sampleVideoPath to point at unique source during this job
    const prevSample = env.sampleVideoPath;
    env.sampleVideoPath = customSrc;
    let initJob;
    try {
      const started = await startClipGenerationJob({
        youtubeUrl: 'https://www.youtube.com/watch?v=_eeZQw9PBc0',
        duration: 30,
        aspectRatio: '9:16',
        autoCaptions: false,
        aiSelectBestMoments: false,
      });
      initJob = started.job;
    } finally {
      env.sampleVideoPath = prevSample;
    }

    const doneJob = await pollUntilTerminal(baseUrl, initJob.jobId, fetch);
    assert.equal(doneJob.status, 'completed');
    const clipId = doneJob.clipId;
    createdIds.push(clipId);

    const clipRes = await fetch(`${baseUrl}/clips/${encodeURIComponent(clipId)}`);
    assert.equal(clipRes.status, 200);
    const { clip } = await clipRes.json();
    assert.equal(clip.id, clipId);
    assert.equal(clip.videoUrl, `/api/clips/${clipId}/video`);

    const dbClip = await clipRepository.getClipById(clipId);
    assert.equal(dbClip.videoStorageKey, `clips/${clipId}/video.mp4`);

    // Anonymous preview streams valid non-empty MP4 bytes without deleting
    const streamRes = await fetch(`${baseUrl}/clips/${encodeURIComponent(clipId)}/video`);
    assert.equal(streamRes.status, 200);
    const videoBytes = await streamRes.arrayBuffer();
    assert.equal(videoBytes.byteLength, clip.videoSizeBytes);
    assert.ok(videoBytes.byteLength > 10000);
    assert.ok(await clipRepository.getClipById(clipId), 'Preview must NOT delete temporary clip');

    // Downloading (?download=1) streams complete MP4 and automatically cleans up temporary data
    const dlRes = await fetch(`${baseUrl}/clips/${encodeURIComponent(clipId)}/video?download=1`);
    assert.equal(dlRes.status, 200);
    const dlBytes = await dlRes.arrayBuffer();
    assert.equal(dlBytes.byteLength, clip.videoSizeBytes);

    await new Promise((r) => setTimeout(r, 250));
    const afterCleanup = await fetch(`${baseUrl}/clips/${encodeURIComponent(clipId)}`);
    assert.equal(afterCleanup.status, 404, 'Clip must be deleted automatically after download');
  } finally {
    for (const cid of createdIds) {
      await fetch(`${baseUrl}/clips/${encodeURIComponent(cid)}`, { method: 'DELETE' }).catch(() => {});
    }
    server.close();
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => {});
  }
});
