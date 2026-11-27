import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import {
  generateCaptions,
  convertTranscriptToClipTimeline,
  segmentCaptionCues,
  CAPTION_SEGMENTATION_CONFIG,
} from '../src/services/captionService.js';
import {
  normalizeCaptionLanguage,
  resolveTranscriptionPlan,
  transcribeAudio,
} from '../src/services/transcriptionService.js';
import { resolveWhisperModel } from '../src/services/providers/localWhisperProvider.js';
import { validateClipGenerationPayload } from '../src/services/clipService.js';
import {
  generateSrtContent,
  writeSubtitleFile,
} from '../src/services/subtitleService.js';
import {
  detectFfmpegCapabilities,
  burnSubtitlesIntoVideo,
} from '../src/services/ffmpegService.js';
import { resolveCaptionStyle } from '../src/config/captionStyle.js';
import {
  processClipJob,
  getVideoMetadata,
} from '../src/services/videoService.js';
import { env } from '../src/config/env.js';

const execFileAsync = promisify(execFile);

/**
 * Extracts raw RGB24 pixel stats for the lower-middle caption region (y: 1440..1720)
 * of a 1080x1920 MP4 at `timestampSec`, returning the count of bright white pixels (>225).
 * Proves captions are physically burned into the rendered video frames.
 */
async function countWhitePixelsInCaptionZone(mp4Path, timestampSec = 1.2) {
  const caps = await detectFfmpegCapabilities();
  const ffmpegBin = caps.ffmpeg.path;

  const { stdout } = await execFileAsync(
    ffmpegBin,
    [
      '-ss',
      String(timestampSec),
      '-i',
      mp4Path,
      '-frames:v',
      '1',
      '-vf',
      'crop=760:260:160:1450',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      'pipe:1',
    ],
    { encoding: 'buffer', maxBuffer: 5 * 1024 * 1024 }
  );

  let brightPixels = 0;
  for (let i = 0; i + 2 < stdout.length; i += 3) {
    if (stdout[i] > 225 && stdout[i + 1] > 225 && stdout[i + 2] > 225) {
      brightPixels += 1;
    }
  }
  return brightPixels;
}

test('1-3. English and Hindi Devanagari caption generation preserve exact language semantics', async () => {
  const enOut = await generateCaptions(
    [{ start: 0, end: 3, text: 'Where are you going?' }],
    { enabled: true, language: 'en', clipDuration: 30, segmentsAreLocal: true }
  );
  assert.equal(enOut.captionLanguage, 'en');
  assert.equal(enOut.captionSegments[0].text, 'Where are you going?');

  const hiOut = await generateCaptions(
    [{ start: 0, end: 3, text: 'आप कहाँ जा रहे हो?' }],
    { enabled: true, language: 'hi', clipDuration: 30, segmentsAreLocal: true }
  );
  assert.equal(hiOut.captionLanguage, 'hi');
  assert.equal(hiOut.captionSegments[0].text, 'आप कहाँ जा रहे हो?');
});

test('4. Highlight-relative timestamp conversion shifts source timestamps to clip-local timeline', () => {
  const local = convertTranscriptToClipTimeline({
    segments: [
      { start: 10, end: 14, text: 'Before highlight' },
      { start: 45.0, end: 48.0, text: 'This is very important.' },
      { start: 70.0, end: 76.0, text: 'Partially clipped end.' },
    ],
    highlightStart: 42.5,
    highlightEnd: 72.5,
    clipDuration: 30,
    language: 'en',
  });

  assert.equal(local.length, 2);
  assert.deepEqual(local[0], {
    start: 2.5,
    end: 5.5,
    text: 'This is very important.',
  });
  assert.equal(local[1].start, 27.5);
  assert.equal(local[1].end, 30);
});

test('5-8. Caption segmentation respects readability, min/max duration, and non-overlapping timestamps', () => {
  const longSegments = [
    {
      start: 0,
      end: 10,
      text: 'This is a very long spoken explanation that contains many important details and must be split into short readable phrases for vertical viewers.',
    },
    {
      start: 10.2,
      end: 10.6,
      text: 'Quick point.',
    },
    {
      start: 14,
      end: 21,
      text: 'Finally test your entire system cleanly before shipping anything.',
    },
  ];

  const cues = segmentCaptionCues(longSegments, 30);
  assert.ok(cues.length >= 4, `Expected long text to split into >=4 cues, got ${cues.length}`);

  let prevEnd = 0;
  for (const cue of cues) {
    const dur = cue.end - cue.start;
    assert.ok(cue.start >= 0);
    assert.ok(cue.end > cue.start, 'No zero/negative duration');
    assert.ok(cue.start >= prevEnd - 0.001, `No overlap: ${cue.start} < ${prevEnd}`);
    assert.ok(
      dur <= CAPTION_SEGMENTATION_CONFIG.maxDurationSeconds + 0.01,
      `Duration ${dur} exceeded max ${CAPTION_SEGMENTATION_CONFIG.maxDurationSeconds}`
    );
    const lines = cue.text.split('\n');
    assert.ok(lines.length <= 2, 'At most 2 lines per cue');
    prevEnd = cue.end;
  }

  // Verify the short 0.4s segment expanded to >= 0.8s minDuration because timeline space existed
  const quickCue = cues.find((c) => c.text.includes('Quick point'));
  assert.ok(quickCue);
  assert.ok(quickCue.end - quickCue.start >= CAPTION_SEGMENTATION_CONFIG.minDurationSeconds - 0.01);
});

test('9. Empty transcript produces zero caption cues cleanly without crashing', async () => {
  const res = await generateCaptions([], {
    enabled: true,
    language: 'en',
    clipDuration: 30,
  });

  assert.equal(res.captions, true);
  assert.equal(res.captionCount, 0);
  assert.deepEqual(res.captionSegments, []);
});

test('10-14. Subtitle SRT generation & physical FFmpeg burning for English, Hindi Unicode, and Captions OFF', async () => {
  const testDir = path.join(env.tmpRoot, `sub-render-test-${Date.now()}`);
  await fs.mkdir(testDir, { recursive: true });

  try {
    const caps = await detectFfmpegCapabilities();
    const ffmpegBin = caps.ffmpeg.path;

    // Create a clean dark 1080x1920 3s base MP4 (no white pixels in caption zone)
    const baseMp4 = path.join(testDir, 'base-1080x1920.mp4');
    await execFileAsync(ffmpegBin, [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=0x0d1024:s=1080x1920:d=3:r=24',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=44100:duration=3',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      baseMp4,
    ]);

    const baseWhite = await countWhitePixelsInCaptionZone(baseMp4, 1.2);
    assert.equal(baseWhite, 0, 'Unburned base video should have 0 white caption pixels');

    const style = resolveCaptionStyle({ width: 1080, height: 1920 });

    const cases = [
      { lang: 'en', text: 'Where are you going today?', file: 'en' },
      { lang: 'hi', text: 'आप कहाँ जा रहे हो?', file: 'hi' },
    ];

    for (const item of cases) {
      const srtPath = path.join(testDir, `${item.file}.srt`);
      const outMp4 = path.join(testDir, `${item.file}.mp4`);
      const cues = [{ start: 0.2, end: 2.6, text: item.text }];

      await writeSubtitleFile(cues, srtPath);
      const srtDisk = await fs.readFile(srtPath, 'utf8');
      assert.ok(srtDisk.includes(item.text), `SRT must preserve exact UTF-8 text for ${item.lang}`);

      await burnSubtitlesIntoVideo(baseMp4, srtPath, outMp4, {
        style,
        width: 1080,
        height: 1920,
        hasAudio: true,
      });

      const meta = await getVideoMetadata(outMp4);
      assert.equal(meta.width, 1080);
      assert.equal(meta.height, 1920);
      assert.equal(meta.hasAudio, true);
      assert.ok(meta.duration >= 2.8);

      const whitePixels = await countWhitePixelsInCaptionZone(outMp4, 1.2);
      assert.ok(
        whitePixels > 500,
        `Expected burned ${item.lang} caption pixels > 500 in 1080x1920 frame, got ${whitePixels}`
      );
    }

    // Also test SRT formatting rejects invalid/overlapping cues
    assert.throws(() => generateSrtContent([]), /empty/i);
    assert.throws(
      () => generateSrtContent([{ start: 2, end: 1, text: 'Bad' }]),
      /Invalid caption timestamp/
    );
  } finally {
    await fs.rm(testDir, { recursive: true, force: true });
  }
});

test('15-19. Full processClipJob: AI highlight + single Whisper call + burned 1080x1920 MP4 + Captions OFF + temp cleanup', async () => {
  const jobIds = [];

  try {
    // Job A: AI highlight ON + autoCaptions ON (Whisper called once, captions burned physically)
    let whisperCalls = 0;
    const stubTranscribe = async () => {
      whisperCalls += 1;
      return {
        language: 'en',
        asrLanguage: 'en',
        provider: 'test-stub',
        duration: 75,
        text: '...',
        segments: [
          { start: 0, end: 4, text: 'Intro setup.' },
          {
            start: 34,
            end: 44,
            text: 'Here is the secret mistake developers make and how to avoid the worst problem!',
          },
          {
            start: 44,
            end: 54,
            text: 'Always use clean segmentation because short readable captions keep viewers watching.',
          },
          {
            start: 54,
            end: 63.5,
            text: 'Finally, verify every rendered clip with FFprobe for the best results.',
          },
        ],
      };
    };

    const jobOn = `job-cap-on-${Date.now()}`;
    const clipOn = `clip-cap-on-${Date.now()}`;
    jobIds.push(jobOn);

    const resOn = await processClipJob(
      {
        jobId: jobOn,
        clipId: clipOn,
        youtubeUrl: 'https://www.youtube.com/watch?v=9bZkp7q19f0',
        startTime: 0,
        duration: 30,
        aspectRatio: '9:16',
        autoCaptions: true,
        captionLanguage: 'en',
        aiSelectBestMoments: true,
      },
      { transcribeFn: stubTranscribe }
    );

    assert.equal(whisperCalls, 1, 'Whisper must be called only once');
    assert.equal(resOn.selectionMode, 'ai');
    assert.equal(resOn.captions, true);
    assert.equal(resOn.captionLanguage, 'en');
    assert.equal(resOn.captionRendered, true);
    assert.ok(resOn.captionCount >= 3);
    assert.equal(resOn.width, 1080);
    assert.equal(resOn.height, 1920);
    assert.equal(resOn.hasAudio, true);
    assert.equal(resOn.duration, 30);

    // Verify captions are physically burned into the output MP4
    const burnedWhitePixels = await countWhitePixelsInCaptionZone(resOn.outputPath, 2.0);
    assert.ok(
      burnedWhitePixels > 400,
      `Expected physically burned caption pixels in final MP4, got ${burnedWhitePixels}`
    );

    // Verify temporary input/srt/wav/selected files were cleaned up
    const inputExists = await fs
      .access(path.join(env.tmpRoot, jobOn, 'input'))
      .then(() => true)
      .catch(() => false);
    assert.equal(inputExists, false, 'Temporary input directory must be cleaned up');

    // Job B: autoCaptions OFF skips subtitle generation & burns zero captions
    const jobOff = `job-cap-off-${Date.now()}`;
    const clipOff = `clip-cap-off-${Date.now()}`;
    jobIds.push(jobOff);

    const resOff = await processClipJob(
      {
        jobId: jobOff,
        clipId: clipOff,
        youtubeUrl: 'https://www.youtube.com/watch?v=9bZkp7q19f0',
        startTime: 10,
        duration: 30,
        aspectRatio: '9:16',
        autoCaptions: false,
        captionLanguage: null,
        aiSelectBestMoments: false,
      },
      { transcribeFn: stubTranscribe }
    );

    assert.equal(whisperCalls, 1, 'Whisper should not run when AI OFF and captions OFF');
    assert.equal(resOff.captions, false);
    assert.equal(resOff.captionLanguage, null);
    assert.equal(resOff.captionCount, 0);
    assert.equal(resOff.captionRendered, false);
    assert.equal(resOff.width, 1080);
    assert.equal(resOff.height, 1920);
  } finally {
    await Promise.all(
      jobIds.map((jid) =>
        fs.rm(path.join(env.tmpRoot, jid), { recursive: true, force: true })
      )
    );
  }
});

test('15-16. Supported caption languages are strictly en/hi, unsupported Hinglish variants are rejected, and Hindi SRT renders cleanly into FFmpeg', async () => {
  // 1. Supported language aliases normalize to en / hi
  assert.equal(normalizeCaptionLanguage('en'), 'en');
  assert.equal(normalizeCaptionLanguage('English'), 'en');
  assert.equal(normalizeCaptionLanguage('hi'), 'hi');
  assert.equal(normalizeCaptionLanguage('Hindi'), 'hi');

  // Hinglish and its aliases are unsupported and rejected with 400
  for (const unsupported of ['hinglish', 'Hinglish', 'hi-en', 'hi_en', 'en-hi', 'en_hi', 'hindi-english']) {
    assert.equal(normalizeCaptionLanguage(unsupported), null);
    assert.throws(
      () => resolveTranscriptionPlan(unsupported),
      (err) => err.statusCode === 400 && /Unsupported captionLanguage/i.test(err.message)
    );
    assert.throws(
      () =>
        validateClipGenerationPayload({
          youtubeUrl: 'https://www.youtube.com/watch?v=9bZkp7q19f0',
          autoCaptions: true,
          captionLanguage: unsupported,
        }),
      (err) => err.statusCode === 400 && /Unsupported captionLanguage/i.test(err.message)
    );
  }

  // 2. Whisper configuration & long-video routing for English and Hindi stays on task: 'transcribe'
  const enPlan = resolveTranscriptionPlan('en');
  assert.equal(enPlan.captionLanguage, 'en');
  assert.equal(enPlan.asrLanguageCode, 'en');

  const hiPlan = resolveTranscriptionPlan('hi');
  assert.equal(hiPlan.captionLanguage, 'hi');
  assert.equal(hiPlan.asrLanguageCode, 'hi');
  assert.equal(
    resolveWhisperModel({ language: 'hi', sourceDurationSec: 1500 }),
    env.whisperModel
  );

  // Verify localWhisperProvider uses task: 'transcribe' (never 'translate')
  const whisperSource = await fs.readFile(
    path.resolve(process.cwd(), 'src/services/providers/localWhisperProvider.js'),
    'utf8'
  );
  assert.match(whisperSource, /task:\s*'transcribe'/);
  assert.doesNotMatch(whisperSource, /task:\s*'translate'/);

  // 3. Hindi Devanagari text is preserved cleanly and rendered via SRT + FFmpeg
  const hindiText = 'आज हम इस विषय के बारे में बात करेंगे';
  const outHi = await generateCaptions(
    [{ start: 0, end: 3.2, text: hindiText }],
    { enabled: true, language: 'hi', clipDuration: 30, segmentsAreLocal: true }
  );
  assert.equal(outHi.captionLanguage, 'hi');
  const joinedHi = outHi.captionSegments.map((c) => c.text.replace(/\n/g, ' ')).join(' ');
  assert.match(joinedHi, /आज हम इस विषय/);

  const srt = generateSrtContent(outHi.captionSegments);
  assert.match(srt, /आज हम इस विषय/);

  const jobId = `job-hindi-e2e-${Date.now()}`;
  const clipId = `clip-hindi-e2e-${Date.now()}`;
  try {
    const res = await processClipJob(
      {
        jobId,
        clipId,
        youtubeUrl: 'https://www.youtube.com/watch?v=9bZkp7q19f0',
        startTime: 0,
        duration: 30,
        aspectRatio: '9:16',
        autoCaptions: true,
        captionLanguage: 'hi',
        aiSelectBestMoments: false,
      },
      {
        transcribeFn: async (_wav, opts) => {
          assert.equal(opts.language, 'hi');
          return {
            language: 'hi',
            asrLanguage: 'hi',
            provider: 'test-stub',
            duration: 30,
            text: hindiText,
            segments: [{ start: 0.4, end: 4.5, text: hindiText }],
          };
        },
      }
    );

    assert.equal(res.captionLanguage, 'hi');
    assert.equal(res.captionRendered, true);
    assert.ok(res.captionCount >= 1);
    const allRenderedText = res.captionSegments.map((c) => c.text.replace(/\n/g, ' ')).join(' ');
    assert.match(allRenderedText, /आज हम इस विषय/);
    const burnedWhitePixels = await countWhitePixelsInCaptionZone(res.outputPath, 2.0);
    assert.ok(
      burnedWhitePixels > 400,
      `Expected burned Hindi caption pixels in rendered MP4, got ${burnedWhitePixels}`
    );
  } finally {
    await fs.rm(path.join(env.tmpRoot, jobId), { recursive: true, force: true }).catch(() => { });
  }
});
