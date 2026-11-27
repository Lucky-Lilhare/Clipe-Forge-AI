import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import app from '../src/app.js';
import { env, validateEnv } from '../src/config/env.js';
import { clipRepository } from '../src/repositories/clipRepository.js';
import { generationJobRepository } from '../src/repositories/generationJobRepository.js';
import { assertValidSourceDuration } from '../src/utils/sourceUrlUtils.js';
import {
  detectFfmpegCapabilities,
  extractAudioForTranscription,
  generateDeveloperSampleVideo,
} from '../src/services/ffmpegService.js';
import { youtubeProvider } from '../src/services/providers/youtubeProvider.js';
import { registerUploadedVideo } from '../src/services/providers/uploadFileProvider.js';
import {
  detectSpeechChunks,
  resolveWhisperModel,
  transcribeWithLocalWhisper,
} from '../src/services/providers/localWhisperProvider.js';
import {
  computeTimeIoU,
  selectBestMoment,
  selectTopMoments,
} from '../src/services/highlightService.js';
import { transcribeAudio } from '../src/services/transcriptionService.js';
import { getVideoMetadata, processMultiClipJob } from '../src/services/videoService.js';
import { startClipGenerationJob } from '../src/services/clipService.js';
import { createSafeTestServer } from './setupTestDb.js';

const execFileAsync = promisify(execFile);

async function pollUntilTerminal(baseUrl, jobId, timeoutMs = 120000) {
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
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

/**
 * Synthesizes a 25-minute (1500s) low-bitrate H264/AAC MP4 rapidly with Windows SAPI
 * speech placed in the early (60s), middle (720s), and late (00:24:35 / 1475s) sections.
 */
async function create25MinSpokenMp4(outputMp4Path, scratchDir) {
  const caps = await detectFfmpegCapabilities();
  const ffmpegBin = caps.ffmpeg.path;

  const wavIntro = path.join(scratchDir, 'speech-intro.wav');
  const wavMid = path.join(scratchDir, 'speech-mid.wav');
  const wavLateHook = path.join(scratchDir, 'speech-late-2435.wav');

  if (process.platform !== 'win32') {
    throw new Error('Windows SAPI synthesis helper requires win32');
  }

  const synth = async (wavPath, text) => {
    const psScript = [
      'Add-Type -AssemblyName System.Speech',
      '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
      '$s.Rate = -1',
      `$s.SetOutputToWaveFile('${wavPath.replace(/'/g, "''")}')`,
      `$s.Speak('${text.replace(/'/g, "''")}')`,
      '$s.Dispose()',
    ].join('; ');
    await execFileAsync('powershell.exe', ['-NoProfile', '-Command', psScript], {
      timeout: 30000,
    });
  };

  await Promise.all([
    synth(wavIntro, 'Welcome to this session where we inspect some general notes for today.'),
    synth(wavMid, 'In the middle of the presentation we review two standard checklist items.'),
    synth(
      wavLateHook,
      'Why do ninety percent of systems slow down? The biggest secret mistake is missing indexing! Here is why proper caching cuts latency by ten times and guarantees fast results!'
    ),
  ]);

  // Build 1500s (25m) audio track mixing the 3 spaced speech clips onto silent 16k mono bed, then mux with fast 2fps video
  const combinedWav = path.join(scratchDir, 'combined-25m.wav');
  await execFileAsync(ffmpegBin, [
    '-y',
    '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono:d=1500',
    '-i', wavIntro,
    '-i', wavMid,
    '-i', wavLateHook,
    '-filter_complex',
    '[1:a]aresample=16000,adelay=60000|60000[a1];' +
      '[2:a]aresample=16000,adelay=720000|720000[a2];' +
      '[3:a]aresample=16000,adelay=1475000|1475000[a3];' +
      '[0:a][a1][a2][a3]amix=inputs=4:normalize=0:duration=first[aout]',
    '-map', '[aout]',
    '-acodec', 'pcm_s16le',
    '-ar', '16000',
    '-ac', '1',
    combinedWav,
  ]);

  await execFileAsync(ffmpegBin, [
    '-y',
    '-f', 'lavfi', '-i', 'color=c=0x0f172a:s=320x180:r=2:d=1500',
    '-i', combinedWav,
    '-t', '1500',
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-crf', '34',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '48k',
    outputMp4Path,
  ]);

  await Promise.all([
    fs.rm(wavIntro, { force: true }).catch(() => {}),
    fs.rm(wavMid, { force: true }).catch(() => {}),
    fs.rm(wavLateHook, { force: true }).catch(() => {}),
    fs.rm(combinedWav, { force: true }).catch(() => {}),
  ]);
}

function make30MinFullTimelineTranscript() {
  const segments = [];
  // 20 spaced chapters spanning 0s .. 1790s (~30m)
  for (let i = 0; i < 20; i += 1) {
    const start = i * 90 + 10;
    const isPeakAt2435 = i === 16; // ~1450..1480s (~00:24:35)
    segments.push(
      {
        start,
        end: start + 10,
        text: isPeakAt2435
          ? "Here's why 95% of teams miss the biggest mistake? The secret is latency profiling!"
          : `Section ${i + 1} explains 3 key engineering principles and practical tips?`,
      },
      {
        start: start + 10,
        end: start + 22,
        text: isPeakAt2435
          ? 'The exact solution cuts cost by 10x and boosts reliability across every pipeline!'
          : `Because clear architecture saves hours, this trick delivers 5x better results.`,
      },
      {
        start: start + 22,
        end: start + 30,
        text: isPeakAt2435
          ? 'Always measure real production traffic before scaling servers.'
          : `Keep validating chapter ${i + 1} end to end cleanly.`,
      }
    );
  }
  return segments;
}

test('1. Env config & source duration validation accept 20m/25m/30m and reject >30m without truncating', () => {
  const validEnv = validateEnv({
    PORT: '5000',
    MONGODB_URI: 'mongodb://127.0.0.1:27017/clipforge',
    MEDIA_STORAGE_PROVIDER: 'local',
    VIDEO_SOURCE_PROVIDER: 'youtube',
    MAX_SOURCE_DURATION_MINUTES: '30',
    YOUTUBE_DOWNLOAD_TIMEOUT_MS: '600000',
    YOUTUBE_MAX_DOWNLOAD_SIZE_MB: '1024',
  });
  assert.equal(validEnv.valid, true, validEnv.errors.join(' '));

  const badDurationEnv = validateEnv({
    PORT: '5000',
    MONGODB_URI: 'mongodb://127.0.0.1:27017/clipforge',
    MAX_SOURCE_DURATION_MINUTES: '0',
  });
  assert.equal(badDurationEnv.valid, false);
  assert.ok(badDurationEnv.errors.some((e) => /MAX_SOURCE_DURATION_MINUTES/.test(e)));

  assert.equal(env.resourceLimits.maxSourceDurationMinutes, 30);
  assert.equal(env.resourceLimits.maxSourceDurationSeconds, 1800);

  // 20m, 25m, and exact 30m are accepted
  assert.equal(assertValidSourceDuration(1200), 1200);
  assert.equal(assertValidSourceDuration(1500), 1500);
  assert.equal(assertValidSourceDuration(1800), 1800);

  // Over 30m is rejected cleanly with 422 SOURCE_DURATION_EXCEEDED
  assert.throws(
    () => assertValidSourceDuration(1805),
    (err) =>
      err.statusCode === 422 &&
      err.errorCode === 'SOURCE_DURATION_EXCEEDED' &&
      /30 minutes/i.test(err.message)
  );

  // Configurable override works dynamically
  assert.equal(assertValidSourceDuration(2400, 45), 2400);
  assert.throws(
    () => assertValidSourceDuration(650, 10),
    (err) => err.errorCode === 'SOURCE_DURATION_EXCEEDED'
  );
});

test('2. YouTube provider & Upload provider enforce MAX_SOURCE_DURATION_MINUTES and delete oversized temp files immediately', async () => {
  const scratchDir = path.join(env.tmpRoot, `dur-limit-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });
  const prevMaxMinutes = env.resourceLimits.maxSourceDurationMinutes;

  try {
    const sampleSrc = path.join(scratchDir, 'sample-6s.mp4');
    await generateDeveloperSampleVideo(sampleSrc, 6);

    // Lower configured limit to 0.05 min (3s) so 6s real MP4 exceeds the limit deterministically
    env.resourceLimits.maxSourceDurationMinutes = 0.05;

    await assert.rejects(
      () =>
        youtubeProvider.acquireSource({
          youtubeUrl: 'https://www.youtube.com/watch?v=_eeZQw9PBc0',
          inputDir: scratchDir,
          downloadFn: async ({ outputPath }) => {
            await fs.copyFile(sampleSrc, outputPath);
            return { title: 'Too Long Video' };
          },
        }),
      (err) => err.statusCode === 422 && err.errorCode === 'SOURCE_DURATION_EXCEEDED'
    );

    // Downloaded YouTube file must be removed immediately
    const remainingYt = (await fs.readdir(scratchDir)).filter((n) => n.startsWith('yt-'));
    assert.deepEqual(remainingYt, []);

    const uploadCandidate = path.join(scratchDir, 'up-too-long.mp4');
    await fs.copyFile(sampleSrc, uploadCandidate);
    await assert.rejects(
      () =>
        registerUploadedVideo({
          filePath: uploadCandidate,
          originalFilename: 'too-long.mp4',
          sizeBytes: 1000,
        }),
      (err) => err.statusCode === 422 && err.errorCode === 'SOURCE_DURATION_EXCEEDED'
    );

    const upExists = await fs
      .access(uploadCandidate)
      .then(() => true)
      .catch(() => false);
    assert.equal(upExists, false, 'Oversized duration upload file must be deleted');
  } finally {
    env.resourceLimits.maxSourceDurationMinutes = prevMaxMinutes;
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('3. Highlight analysis across 30-min timeline locates beginning, middle, and 00:24:35 peaks and spreads 15 clips cleanly', async () => {
  const duration30m = 1800;

  // A. Peak in beginning vs weak rest
  const beginSegments = [
    {
      start: 20,
      end: 50,
      text: "Here's why 95% of apps crash! The biggest secret mistake is missing timeouts and caching!",
    },
    { start: 600, end: 630, text: 'Later we mentioned ordinary routine updates.' },
    { start: 1500, end: 1530, text: 'Finally wrapping up standard administrative items.' },
  ];
  const beginPick = selectBestMoment({
    segments: beginSegments,
    sourceDuration: duration30m,
    duration: 30,
  });
  assert.ok(beginPick.start <= 50, `Expected beginning peak, got ${beginPick.start}s`);

  // B. Peak at exact 00:24:35 (1475s) beats bland beginning & middle
  const lateSegments = [
    { start: 15, end: 45, text: 'Today we start with ordinary greetings and basic slides.' },
    { start: 850, end: 880, text: 'Midway through we looked at general folders on disk.' },
    {
      start: 1475,
      end: 1505,
      text: "What's the secret truth nobody tells you? Here is why 99% fail: unindexed queries slow systems by 10x!",
    },
  ];
  const latePick = selectBestMoment({
    segments: lateSegments,
    sourceDuration: duration30m,
    duration: 30,
  });
  assert.ok(
    latePick.start >= 1465 && latePick.start <= 1485,
    `Expected late 00:24:35 peak (~1475s), got ${latePick.start}s`
  );

  // C. Multi-clip (15 clips) on 30m crowded-early + strong-across-video transcript does not cluster all 15 in one tiny section
  const distributedSegments = make30MinFullTimelineTranscript();
  // Inject a dense 5-minute chatter cluster near start (5..260s)
  for (let t = 5; t < 240; t += 30) {
    distributedSegments.push({
      start: t,
      end: t + 28,
      text: 'Important secret why 80% of people make mistakes! Always optimize and measure performance!',
    });
  }
  const top15 = selectTopMoments({
    segments: distributedSegments,
    sourceDuration: duration30m,
    duration: 30,
    clipCount: 15,
  });
  assert.equal(top15.selectedCandidates.length, 15);
  for (let i = 0; i < top15.selectedCandidates.length; i += 1) {
    for (let j = i + 1; j < top15.selectedCandidates.length; j += 1) {
      assert.ok(
        computeTimeIoU(top15.selectedCandidates[i], top15.selectedCandidates[j]) <= 0.2,
        'Selected clips must not duplicate or heavily overlap'
      );
    }
  }
  const starts = top15.selectedCandidates.map((c) => c.start);
  assert.ok(starts.some((s) => s < 600), 'Expected highlights from beginning third');
  assert.ok(starts.some((s) => s >= 600 && s < 1200), 'Expected highlights from middle third');
  assert.ok(starts.some((s) => s >= 1200), 'Expected highlights from final third');

  // D. 30m 15-clip processMultiClipJob runs Whisper ONCE and cleans temp directory
  const scratchDir = path.join(env.tmpRoot, `multi-30m-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });
  const sampleMp4 = path.join(scratchDir, 'src.mp4');
  let whisperCalls = 0;
  const jobId = `job-multi-30m-${Date.now()}`;

  try {
    await generateDeveloperSampleVideo(sampleMp4, 4);
    const sampleBytes = await fs.readFile(sampleMp4);
    const out = await processMultiClipJob(
      {
        jobId,
        baseClipId: `clip-30m-${Date.now()}`,
        clipCount: 15,
        duration: 30,
        aspectRatio: '9:16',
        autoCaptions: false,
        aiSelectBestMoments: true,
      },
      {
        resolveSourceFn: async () => ({
          sourceType: 'youtube',
          sourceId: 'youtube:_30minTest0',
          sourceVideoId: '_30minTest0',
          sourceLabel: '30 Min Source',
          localPath: sampleMp4,
          isTemporary: true,
          duration: 1800,
          width: 1280,
          height: 720,
          fps: 24,
          format: 'mp4',
          hasAudio: true,
          cleanup: async () => {},
        }),
        transcribeFn: async () => {
          whisperCalls += 1;
          return {
            language: 'en',
            duration: 1800,
            text: 'Full 30 min transcript.',
            segments: make30MinFullTimelineTranscript(),
          };
        },
        convertClipFn: async ({ outputPath }) => {
          await fs.mkdir(path.dirname(outputPath), { recursive: true });
          await fs.writeFile(outputPath, sampleBytes);
          return { outputPath, width: 1080, height: 1920 };
        },
      }
    );

    assert.equal(whisperCalls, 1, '30-min 15-clip job must transcribe ONCE');
    assert.equal(out.completedClipCount, 15);
    assert.equal(out.failedClipCount, 0);
  } finally {
    await fs.rm(path.join(env.tmpRoot, jobId), { recursive: true, force: true }).catch(() => {});
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('4. Cancelled or failed 25-minute job frees active slots and deletes source/temp artifacts cleanly', async () => {
  const { server, baseUrl } = await createSafeTestServer(app);
  const scratchDir = path.join(env.tmpRoot, `cancel-25m-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });
  let sourceDeleted = false;

  try {
    const sampleMp4 = path.join(scratchDir, 'src-25m.mp4');
    await generateDeveloperSampleVideo(sampleMp4, 4);

    const { job: initJob } = await startClipGenerationJob(
      {
        youtubeUrl: 'https://www.youtube.com/watch?v=_eeZQw9PBc0',
        duration: 30,
        aspectRatio: '9:16',
        autoCaptions: true,
        captionLanguage: 'en',
        aiSelectBestMoments: true,
      },
      {
        resolveSourceFn: async () => ({
          sourceType: 'youtube',
          sourceId: 'youtube:_eeZQw9PBc0',
          sourceVideoId: '_eeZQw9PBc0',
          sourceLabel: 'Cancel 25m Test',
          localPath: sampleMp4,
          isTemporary: true,
          duration: 1500,
          width: 1280,
          height: 720,
          fps: 24,
          format: 'mp4',
          hasAudio: true,
          cleanup: async () => {
            sourceDeleted = true;
          },
        }),
        transcribeFn: async (_wav, { signal }) => {
          for (let i = 0; i < 40; i += 1) {
            if (signal?.aborted) {
              const e = new Error('aborted');
              e.errorCode = 'JOB_CANCELLED';
              throw e;
            }
            await new Promise((r) => setTimeout(r, 80));
          }
          return { language: 'en', duration: 1500, text: '', segments: [] };
        },
      }
    );

    // Wait until worker reaches transcribing (source & audio extracted, transcribeFn active)
    for (let i = 0; i < 60; i += 1) {
      const r = await fetch(`${baseUrl}/clips/jobs/${initJob.jobId}`);
      const d = await r.json();
      if (d?.job?.stage === 'transcribing' || d?.job?.status === 'cancelled') break;
      await new Promise((r2) => setTimeout(r2, 60));
    }

    const cancelRes = await fetch(`${baseUrl}/clips/jobs/${initJob.jobId}/cancel`, {
      method: 'POST',
    });
    assert.equal(cancelRes.status, 200);

    // Wait briefly for worker's async finally cleanup to finish releasing handles and wiping temp files
    const deadline = Date.now() + 4000;
    let tmpExists = true;
    while (Date.now() < deadline) {
      tmpExists = await fs
        .access(path.join(env.tmpRoot, initJob.jobId))
        .then(() => true)
        .catch(() => false);
      if (sourceDeleted && !tmpExists) break;
      await new Promise((r) => setTimeout(r, 80));
    }

    assert.equal(sourceDeleted, true, 'Temp source must be cleaned up on cancellation');
    assert.equal(tmpExists, false, 'Job temp directory must be removed on cancellation');

    const activeCount = await generationJobRepository.countJobsByStatus(['queued', 'processing']);
    assert.equal(activeCount, 0);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('5. Real 25-minute (1500s) E2E pipeline: streaming Whisper transcribes 00:24:35, burns captions, previews, downloads, and auto-cleans', async () => {
  const { server, baseUrl } = await createSafeTestServer(app);
  const scratchDir = path.join(env.tmpRoot, `e2e-25m-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });
  const mp4Path = path.join(scratchDir, 'source-25m-spoken.mp4');
  const createdIds = [];
  let cleanedSourceFile = true;

  try {
    await create25MinSpokenMp4(mp4Path, scratchDir);

    const prevSample = env.sampleVideoPath;
    env.sampleVideoPath = mp4Path;

    const t0 = Date.now();
    // Run via real pipeline using anonymous HTTP + real FFprobe + real FFmpeg + real streaming local Whisper!
    let initJob;
    try {
      const started = await startClipGenerationJob(
        {
          youtubeUrl: 'https://www.youtube.com/watch?v=_eeZQw9PBc0',
          duration: 30,
          aspectRatio: '9:16',
          autoCaptions: true,
          captionLanguage: 'en',
          aiSelectBestMoments: true,
        },
        {
          resolveSourceFn: async ({ inputDir }) => {
            const dlCopy = path.join(inputDir, 'yt-25m-source.mp4');
            await fs.copyFile(mp4Path, dlCopy);
            const meta = await getVideoMetadata(dlCopy);
            cleanedSourceFile = false;
            return {
              sourceType: 'youtube',
              sourceId: 'youtube:_eeZQw9PBc0',
              sourceVideoId: '_eeZQw9PBc0',
              sourceLabel: '25 Minute Spoken E2E Fixture',
              localPath: dlCopy,
              isTemporary: true,
              ...meta,
              cleanup: async () => {
                await fs.rm(dlCopy, { force: true }).catch(() => {});
                cleanedSourceFile = true;
              },
            };
          },
          transcribeFn: transcribeAudio,
        }
      );
      initJob = started.job;
    } finally {
      env.sampleVideoPath = prevSample;
    }

    const doneJob = await pollUntilTerminal(baseUrl, initJob.jobId, 180000);
    const elapsedMs = Date.now() - t0;
    assert.equal(doneJob.status, 'completed', `25m E2E failed: ${doneJob.error}`);
    assert.ok(doneJob.clipId);
    createdIds.push(doneJob.clipId);

    const clipRes = await fetch(`${baseUrl}/clips/${encodeURIComponent(doneJob.clipId)}`);
    assert.equal(clipRes.status, 200);
    const { clip } = await clipRes.json();
    const dbClip = await clipRepository.getClipById(doneJob.clipId);

    assert.equal(clip.sourceDuration >= 1495 && clip.sourceDuration <= 1505, true);
    assert.ok(
      dbClip.transcript?.segments?.length > 0,
      'Real speech across 25m video must produce non-empty transcript segments'
    );
    assert.notEqual(
      clip.highlightReason,
      'Fallback to opening segment because no speech transcript was available'
    );
    assert.ok(
      clip.highlightStart >= 1455 && clip.highlightStart <= 1485,
      `Expected AI highlight to select strong 00:24:35 (~1475s) moment across 25m timeline, got ${clip.highlightStart}s`
    );
    assert.equal(clip.captionRendered, true);
    assert.ok(clip.captionCount >= 1);
    assert.equal(cleanedSourceFile, true, 'Downloaded 25m temporary source must be deleted');

    const jobTmpExists = await fs
      .access(path.join(env.tmpRoot, initJob.jobId))
      .then(() => true)
      .catch(() => false);
    assert.equal(jobTmpExists, false, 'Job temp dir must be cleaned after completion');

    // Preview streams cleanly without deleting
    const previewRes = await fetch(`${baseUrl}/clips/${encodeURIComponent(clip.id)}/video`);
    assert.equal(previewRes.status, 200);
    const previewBytes = await previewRes.arrayBuffer();
    assert.equal(previewBytes.byteLength, clip.videoSizeBytes);
    assert.ok(previewBytes.byteLength > 10000);
    assert.ok(await clipRepository.getClipById(clip.id));

    // Download streams & triggers auto-cleanup
    const dlRes = await fetch(`${baseUrl}/clips/${encodeURIComponent(clip.id)}/video?download=1`);
    assert.equal(dlRes.status, 200);
    const dlBytes = await dlRes.arrayBuffer();
    assert.equal(dlBytes.byteLength, clip.videoSizeBytes);

    await new Promise((r) => setTimeout(r, 250));
    const postDlRes = await fetch(`${baseUrl}/clips/${encodeURIComponent(clip.id)}`);
    assert.equal(postDlRes.status, 404, 'Temporary clip must auto-delete after download');

    console.log(
      'LONG_25MIN_E2E_RESULT=' +
        JSON.stringify({
          sourceDuration: clip.sourceDuration,
          highlightStart: clip.highlightStart,
          highlightEnd: clip.highlightEnd,
          captionCount: clip.captionCount,
          elapsedMs,
          timings: doneJob.timings,
        })
    );
  } finally {
    for (const cid of createdIds) {
      await fetch(`${baseUrl}/clips/${encodeURIComponent(cid)}`, { method: 'DELETE' }).catch(
        () => {}
      );
    }
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('6. Stage A/B VAD chunk packing, adaptive long-video model selection, 30-60% transcription progress, and 20m/25m/30m benchmark metrics', async () => {
  // A. Adaptive model selection: >= 10 min selects fast multilingual long-video model; short uses base
  assert.equal(
    resolveWhisperModel({ language: 'en', sourceDurationSec: 120 }),
    env.whisperModel
  );
  assert.equal(
    resolveWhisperModel({ language: 'en', sourceDurationSec: 1200 }),
    env.whisperLongVideoModel
  );
  assert.equal(
    resolveWhisperModel({ language: 'hi', sourceDurationSec: 1800 }),
    env.whisperModel
  );

  // B. VAD pause-packing coalesces short <=3.5s pauses to eliminate half-empty Whisper calls while skipping long silence
  const sr = 16000;
  const f32 = new Float32Array(70 * sr);
  // 2s silence -> 8s speech -> 2.8s pause -> 10s speech (should pack into ONE chunk <= 28.5s!) -> 12s silence -> 10s speech
  for (let i = 2 * sr; i < 10 * sr; i += 1) f32[i] = Math.sin((2 * Math.PI * 220 * i) / sr) * 0.25;
  for (let i = 12.8 * sr; i < 22.8 * sr; i += 1) f32[i] = Math.sin((2 * Math.PI * 250 * i) / sr) * 0.25;
  for (let i = 34.8 * sr; i < 44.8 * sr; i += 1) f32[i] = Math.sin((2 * Math.PI * 240 * i) / sr) * 0.25;

  const packedVad = detectSpeechChunks(f32);
  assert.equal(
    packedVad.chunks.length,
    2,
    `Expected short 2.8s pause packed into 1 chunk + 1 late chunk = 2 total, got ${packedVad.chunks.length}`
  );
  assert.ok(packedVad.chunks[0].durationSec <= 28.5);
  assert.ok(packedVad.skippedSilenceSec >= 30);

  // C. 20m, 25m, and 30m pipeline stage timing & UX progress check (detecting_speech -> 30..60% transcribing -> 60% highlights -> 65..94% clips)
  const scratchDir = path.join(env.tmpRoot, `bench-20-30-${Date.now()}`);
  await fs.mkdir(scratchDir, { recursive: true });
  const sampleMp4 = path.join(scratchDir, 'src.mp4');

  try {
    await generateDeveloperSampleVideo(sampleMp4, 4);
    const bytes = await fs.readFile(sampleMp4);

    for (const [label, durSec] of [
      ['20m', 1200],
      ['25m', 1500],
      ['30m', 1800],
    ]) {
      const stages = [];
      let whisperCalls = 0;
      const jid = `job-bench-${label}-${Date.now()}`;
      const out = await processMultiClipJob(
        {
          jobId: jid,
          baseClipId: `clip-bench-${label}-${Date.now()}`,
          clipCount: 5,
          duration: 30,
          aspectRatio: '9:16',
          autoCaptions: true,
          captionLanguage: 'en',
          aiSelectBestMoments: true,
        },
        {
          onProgress: (stage, opts) => {
            stages.push({ stage, progress: opts?.progress ?? null });
          },
          resolveSourceFn: async () => ({
            sourceType: 'youtube',
            sourceId: `youtube:_bench${label}0`,
            sourceVideoId: `_bench${label}0`,
            sourceLabel: `Benchmark ${label}`,
            localPath: sampleMp4,
            isTemporary: true,
            duration: durSec,
            width: 1280,
            height: 720,
            fps: 24,
            format: 'mp4',
            hasAudio: true,
            cleanup: async () => {},
          }),
          transcribeFn: async (_wav, opts) => {
            whisperCalls += 1;
            await opts?.onSpeechDetection?.({
              chunkCount: 20,
              selectedChunkCount: 16,
              speechDurationSec: durSec * 0.65,
              skippedSilenceSec: durSec * 0.35,
            });
            await opts?.onChunkProgress?.({
              completedChunks: 8,
              totalChunks: 16,
              timelinePositionSec: durSec * 0.5,
              totalDurationSec: durSec,
            });
            await opts?.onChunkProgress?.({
              completedChunks: 16,
              totalChunks: 16,
              timelinePositionSec: durSec,
              totalDurationSec: durSec,
            });
            return {
              language: 'en',
              duration: durSec,
              text: 'Benchmark full timeline.',
              segments: make30MinFullTimelineTranscript().filter((s) => s.end <= durSec),
              timings: {
                speechDetectionMs: 120,
                whisperInferenceMs: 5000,
                transcriptProcessingMs: 10,
                transcriptionTotalMs: 5130,
              },
            };
          },
          convertClipFn: async ({ outputPath }) => {
            await fs.mkdir(path.dirname(outputPath), { recursive: true });
            await fs.writeFile(outputPath, bytes);
            return { outputPath, width: 1080, height: 1920 };
          },
        }
      );

      assert.equal(whisperCalls, 1);
      assert.equal(out.completedClipCount, 5);
      assert.ok(stages.some((s) => s.stage === 'detecting_speech' && s.progress === 28));
      assert.ok(stages.some((s) => s.stage === 'transcribing' && s.progress >= 30 && s.progress <= 60));
      assert.ok(stages.some((s) => s.stage === 'selecting_highlights' && s.progress === 60));
      assert.ok(typeof out.timings.audioExtractionMs === 'number');
      assert.ok(typeof out.timings.speechDetectionMs === 'number');
      assert.ok(typeof out.timings.whisperInferenceMs === 'number');
      assert.ok(typeof out.timings.highlightSelectionMs === 'number');
      assert.ok(typeof out.timings.clipExtractionMs === 'number');
      assert.ok(typeof out.timings.stage2TotalMs === 'number');
      await fs.rm(path.join(env.tmpRoot, jid), { recursive: true, force: true }).catch(() => {});
    }
  } finally {
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => {});
  }
});
