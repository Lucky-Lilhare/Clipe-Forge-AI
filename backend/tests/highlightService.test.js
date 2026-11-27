import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'path';
import {
  selectBestMoment,
  generateCandidateWindows,
  scoreCandidateWindow,
  detectHookSignals,
  computeTimeIoU,
  filterDiverseCandidates,
  rankCandidateWindows,
} from '../src/services/highlightService.js';
import { processClipJob } from '../src/services/videoService.js';
import { env } from '../src/config/env.js';

function makeRichTranscript() {
  return [
    // 0-30s: Weak intro filler with long silence gap
    { start: 0, end: 3.5, text: 'Hey everyone, welcome back to the channel today.' },
    { start: 18, end: 22, text: 'Let me adjust my microphone and check the camera.' },
    // 36-66s: High-density middle section with strong emphasis, problem/solution & clean conclusion
    { start: 36, end: 42, text: 'Here is the biggest mistake developers always make when scaling APIs.' },
    { start: 42, end: 49, text: 'The problem is never the database speed alone, because network round trips block everything.' },
    { start: 49, end: 57, text: 'Our best solution is a secret caching trick that cuts latency dramatically and improves results!' },
    { start: 57, end: 65.5, text: 'Finally, avoid premature optimization and measure real user impact first.' },
    // 80-120s: Moderate closing remarks
    { start: 82, end: 88, text: 'Thanks for watching this episode and see you next week.' },
    { start: 98, end: 104, text: 'Leave a comment below with your thoughts.' },
  ];
}

test('1. Selects 30-second best moment accurately', () => {
  const segments = makeRichTranscript();
  const result = selectBestMoment({
    segments,
    sourceDuration: 120,
    duration: 30,
  });

  assert.equal(result.duration, 30);
  assert.equal(result.usedFallback, false);
  assert.ok(result.start >= 34 && result.start <= 38, `Expected middle start near 36s, got ${result.start}`);
  assert.ok(result.end <= 120);
  assert.ok(result.score > 0.5);
  assert.ok(result.confidence > 0.5);
  assert.ok(typeof result.reason === 'string' && result.reason.length > 10);
});

test('2. Selects 45-second best moment accurately', () => {
  const segments = [
    { start: 0, end: 5, text: 'Intro check.' },
    { start: 40, end: 52, text: 'Why do most AI products fail? The important thing is solving one painful problem.' },
    { start: 52, end: 64, text: 'Always focus on user workflow, because speed and clarity beat raw complexity.' },
    { start: 64, end: 76, text: 'Here is a surprising tip: never ship without testing edge cases and final latency.' },
    { start: 76, end: 84.5, text: 'The result is a fast, reliable tool users actually love using!' },
    { start: 105, end: 112, text: 'Subscribe for more.' },
  ];

  const result = selectBestMoment({
    segments,
    sourceDuration: 130,
    duration: 45,
  });

  assert.equal(result.duration, 45);
  assert.equal(result.usedFallback, false);
  assert.ok(result.start >= 38 && result.start <= 42, `Expected start near 40s, got ${result.start}`);
  assert.ok(result.end <= 130);
});

test('3. Selects 60-second best moment accurately', () => {
  const segments = [
    { start: 0, end: 6, text: 'Just setting up.' },
    { start: 50, end: 65, text: 'Let me explain how this architecture solves the worst bottleneck in video pipelines.' },
    { start: 65, end: 80, text: 'First, extract clean mono audio so transcription avoids noisy silence.' },
    { start: 80, end: 95, text: 'Next, score candidate windows using speech density and important keyword signals.' },
    { start: 95, end: 109, text: 'Finally, cut the clip on clean sentence boundaries for the best viewer retention!' },
    { start: 140, end: 150, text: 'Goodbye everyone.' },
  ];

  const result = selectBestMoment({
    segments,
    sourceDuration: 160,
    duration: 60,
  });

  assert.equal(result.duration, 60);
  assert.equal(result.usedFallback, false);
  assert.ok(result.start >= 48 && result.start <= 54, `Expected start near 50s, got ${result.start}`);
  assert.ok(result.end <= 160);
});

test('4. Best moment occurring in the middle of the video wins over intro', () => {
  const segments = [
    { start: 0, end: 28, text: 'General background discussion about everyday weather and normal office routines.' },
    { start: 60, end: 72, text: 'The secret reason startups fail is ignoring the core customer problem!' },
    { start: 72, end: 82, text: 'Why? Because building features without feedback is always a costly mistake.' },
    { start: 82, end: 90, text: 'Here is the best tip: validate fast, measure results, and ship cleanly.' },
  ];

  const result = selectBestMoment({
    segments,
    sourceDuration: 140,
    duration: 30,
  });

  assert.ok(result.start >= 58 && result.start <= 63, `Expected middle highlight around 60s, got ${result.start}`);
});

test('5. Silence penalty penalizes dead-air windows', () => {
  const segments = [
    { start: 2, end: 6, text: 'Important secret tip!' },
    // 24 seconds of silence from 6 to 30
    { start: 40, end: 50, text: 'Consistent explanation of how clean systems work in production.' },
    { start: 50, end: 60, text: 'Every component handles errors clearly and avoids silent failures.' },
    { start: 60, end: 70, text: 'That is why modular pipelines produce reliable results every time.' },
  ];

  const silentWin = scoreCandidateWindow({ start: 0, end: 30 }, segments, 90);
  const denseWin = scoreCandidateWindow({ start: 40, end: 70 }, segments, 90);

  assert.ok(silentWin.breakdown.silencePenalty > denseWin.breakdown.silencePenalty);
  assert.ok(denseWin.score > silentWin.score);
});

test('6. Keyword and emphasis signals increase score when density is equal', () => {
  const blandSegments = [
    { start: 0, end: 15, text: 'Today we walked through several folders and opened standard text files.' },
    { start: 15, end: 30, text: 'Afterward we reviewed a list of routine items on our desk.' },
  ];
  const strongSegments = [
    { start: 0, end: 15, text: 'Here is the secret mistake to avoid: why slow queries are the worst problem!' },
    { start: 15, end: 30, text: 'Use this best trick and important tip because the final result is always faster.' },
  ];

  const bland = scoreCandidateWindow({ start: 0, end: 30 }, blandSegments, 60);
  const strong = scoreCandidateWindow({ start: 0, end: 30 }, strongSegments, 60);

  assert.ok(strong.breakdown.keywordScore > bland.breakdown.keywordScore);
  assert.ok(strong.score > bland.score);
});

test('7. Sentence boundary preference favors clean starts and conclusions over mid-sentence cuts', () => {
  const segments = [
    { start: 0, end: 20, text: 'In the first long section we introduce the topic gradually without finishing early' },
    { start: 20, end: 35, text: 'Here is how to solve the core problem with one clear tip!' },
    { start: 35, end: 50, text: 'Finally, test everything carefully and ship the best result.' },
  ];

  const midCut = scoreCandidateWindow({ start: 10, end: 40 }, segments, 60);
  const cleanBoundary = scoreCandidateWindow({ start: 20, end: 50 }, segments, 60);

  assert.ok(cleanBoundary.breakdown.boundaryScore > midCut.breakdown.boundaryScore);
});

test('8. Source shorter than requested duration uses full available duration safely', () => {
  const segments = [
    { start: 0, end: 10, text: 'Short source video clip explaining why clarity matters.' },
    { start: 10, end: 21, text: 'Always keep clips concise for maximum retention!' },
  ];

  const result = selectBestMoment({
    segments,
    sourceDuration: 21.5,
    duration: 30,
  });

  assert.equal(result.start, 0);
  assert.equal(result.end, 21.5);
  assert.equal(result.duration, 21.5);
  assert.ok(result.end <= 21.5);
});

test('9. Empty transcript returns deterministic fallback without crashing', () => {
  const result = selectBestMoment({
    segments: [],
    sourceDuration: 75,
    duration: 30,
  });

  assert.equal(result.start, 0);
  assert.equal(result.end, 30);
  assert.equal(result.duration, 30);
  assert.equal(result.usedFallback, true);
  assert.equal(result.fallbackReason, 'empty_transcript');
});

test('10. Sparse transcript triggers deterministic fallback and still covers speech', () => {
  const result = selectBestMoment({
    segments: [{ start: 42, end: 43.2, text: 'Hello.' }],
    sourceDuration: 90,
    duration: 30,
  });

  assert.equal(result.usedFallback, true);
  assert.equal(result.fallbackReason, 'sparse_transcript');
  assert.ok(result.end <= 90);
});

test('11. Candidate windows and final selection never exceed source duration', () => {
  const windows = generateCandidateWindows(75, 45, [{ start: 62, end: 74, text: 'End' }], 3);
  for (const w of windows) {
    assert.ok(w.start >= 0);
    assert.ok(w.end <= 75, `Window end ${w.end} exceeded 75`);
    assert.ok(w.end > w.start);
  }

  const result = selectBestMoment({
    segments: [{ start: 50, end: 74.8, text: 'Why this final secret tip works so well!' }],
    sourceDuration: 75,
    duration: 45,
  });
  assert.ok(result.end <= 75);
});

test('12. Invalid duration is rejected cleanly', () => {
  assert.throws(
    () => selectBestMoment({ segments: [], sourceDuration: 90, duration: 25 }),
    /30, 45, or 60/
  );
});

test('13 & 14. processClipJob: AI ON calls Whisper once and extracts best moment; AI OFF preserves manual window', async () => {
  const jobIds = [];

  // Test AI ON with mock transcribeFn spy verifying single call & middle highlight extraction
  let whisperCallsAiOn = 0;
  const fakeTranscribeMiddle = async () => {
    whisperCallsAiOn += 1;
    return {
      language: 'en',
      asrLanguage: 'en',
      provider: 'test-stub',
      duration: 75,
      text: '...',
      segments: [
        { start: 0, end: 5, text: 'Intro check.' },
        { start: 35, end: 45, text: 'Here is the secret problem why most apps fail and how to fix it!' },
        { start: 45, end: 55, text: 'The best solution is always keeping latency low for great results.' },
        { start: 55, end: 64.5, text: 'Finally, never skip testing your pipeline end to end.' },
      ],
    };
  };

  const aiJobId = `job-test-aion-${Date.now()}`;
  const aiClipId = `clip-test-aion-${Date.now()}`;
  jobIds.push(aiJobId);

  const aiRes = await processClipJob(
    {
      jobId: aiJobId,
      clipId: aiClipId,
      youtubeUrl: 'https://www.youtube.com/watch?v=9bZkp7q19f0',
      startTime: 0,
      duration: 30,
      aspectRatio: '9:16',
      autoCaptions: true,
      captionLanguage: 'en',
      aiSelectBestMoments: true,
    },
    { transcribeFn: fakeTranscribeMiddle }
  );

  assert.equal(whisperCallsAiOn, 1, 'Whisper must be called at most once per job');
  assert.equal(aiRes.selectionMode, 'ai');
  assert.ok(aiRes.highlightStart >= 33 && aiRes.highlightStart <= 37, `Expected AI start near 35s, got ${aiRes.highlightStart}`);
  assert.equal(aiRes.width, 1080);
  assert.equal(aiRes.height, 1920);
  assert.equal(aiRes.duration, 30);
  assert.ok(aiRes.transcript?.segments?.length >= 3, 'Sliced transcript should reuse source Whisper segments');
  assert.ok(aiRes.transcript.segments[0].start >= 0 && aiRes.transcript.segments[0].start < 5);

  // Test AI OFF preserves manual/default startTime window
  let whisperCallsAiOff = 0;
  const fakeTranscribeManual = async () => {
    whisperCallsAiOff += 1;
    return {
      language: 'en',
      asrLanguage: 'en',
      provider: 'test-stub',
      duration: 30,
      text: 'Manual window speech.',
      segments: [{ start: 0, end: 4, text: 'Manual window speech.' }],
    };
  };

  const manualJobId = `job-test-manual-${Date.now()}`;
  const manualClipId = `clip-test-manual-${Date.now()}`;
  jobIds.push(manualJobId);

  const manualRes = await processClipJob(
    {
      jobId: manualJobId,
      clipId: manualClipId,
      youtubeUrl: 'https://www.youtube.com/watch?v=9bZkp7q19f0',
      startTime: 10,
      duration: 30,
      aspectRatio: '9:16',
      autoCaptions: true,
      captionLanguage: 'en',
      aiSelectBestMoments: false,
    },
    { transcribeFn: fakeTranscribeManual }
  );

  assert.equal(whisperCallsAiOff, 1);
  assert.equal(manualRes.selectionMode, 'manual');
  assert.equal(manualRes.highlightStart, 10);
  assert.equal(manualRes.highlightEnd, 40);
  assert.equal(manualRes.highlightScore, null);
  assert.equal(manualRes.width, 1080);
  assert.equal(manualRes.height, 1920);

  // Cleanup test temp directories
  await Promise.all(
    jobIds.map((jid) =>
      fs.rm(path.join(env.tmpRoot, jid), { recursive: true, force: true })
    )
  );
});

test('15. Hook, question/answer, and numerical/factual detection scores strong openings higher', () => {
  const blandSig = detectHookSignals('Yesterday we opened the office door and turned on the lights.');
  const hookSig = detectHookSignals(
    "Here's why 87% of teams fail: the biggest mistake is never measuring latency?"
  );

  assert.equal(blandSig.hookPhraseHits, 0);
  assert.equal(blandSig.hasQuestion, false);
  assert.equal(blandSig.numericFactHits, 0);

  assert.ok(hookSig.hookPhraseHits >= 2);
  assert.equal(hookSig.hasQuestion, true);
  assert.ok(hookSig.numericFactHits >= 1);
  assert.ok(hookSig.hookScore > blandSig.hookScore + 0.5);

  const segments = [
    { start: 0, end: 15, text: 'We walked into the room and sat at the large wooden table.' },
    { start: 15, end: 30, text: 'Then we reviewed several basic folders from last Tuesday afternoon.' },
    { start: 40, end: 52, text: 'Why do 90% of APIs slow down? The biggest mistake is unindexed queries.' },
    { start: 52, end: 64, text: 'The answer is simple: adding a covering index cuts latency by 10x!' },
    { start: 64, end: 70, text: 'Always verify your query plan before shipping.' },
  ];

  const blandWin = scoreCandidateWindow({ start: 0, end: 30 }, segments, 90);
  const hookWin = scoreCandidateWindow({ start: 40, end: 70 }, segments, 90);

  assert.ok(hookWin.features.hookStrength > blandWin.features.hookStrength);
  assert.ok(hookWin.features.questionAnswerScore > blandWin.features.questionAnswerScore);
  assert.ok(hookWin.features.numericFactualScore > blandWin.features.numericFactualScore);
  assert.ok(hookWin.features.beginningQuality > blandWin.features.beginningQuality);
  assert.ok(hookWin.score > blandWin.score);
});

test('16. Filler-word and repetition penalties lower weak/cluttered windows relative to concise speech', () => {
  const crispSegments = [
    { start: 0, end: 15, text: 'Three core techniques cut backend latency and stabilize database throughput quickly.' },
    { start: 15, end: 30, text: 'Connection pooling eliminates handshake overhead and protects query reliability cleanly.' },
  ];
  const fillerRepeatSegments = [
    { start: 0, end: 15, text: 'Um uh basically welcome back to the channel um check the mic subscribe.' },
    { start: 15, end: 30, text: 'Like you know like you know yeah yeah basically um welcome back check mic.' },
  ];

  const crisp = scoreCandidateWindow({ start: 0, end: 30 }, crispSegments, 60);
  const cluttered = scoreCandidateWindow({ start: 0, end: 30 }, fillerRepeatSegments, 60);

  assert.ok(cluttered.features.fillerPenalty > crisp.features.fillerPenalty);
  assert.ok(cluttered.features.repetitionPenalty > crisp.features.repetitionPenalty);
  assert.ok(crisp.score > cluttered.score);
});

test('17. Candidate ranking, confidence label, explanations, and candidateCount metadata', () => {
  const segments = makeRichTranscript();
  const result = selectBestMoment({
    segments,
    sourceDuration: 120,
    duration: 30,
  });

  assert.ok(result.candidateCount >= 5);
  assert.equal(result.candidateCount, result.candidatesEvaluated);
  assert.equal(result.selectedCandidateIndex, 0);
  assert.ok(['high', 'medium', 'low'].includes(result.confidenceLabel));
  assert.ok(result.scorePercent >= 0 && result.scorePercent <= 100);
  assert.ok(Array.isArray(result.rankedCandidates));
  assert.ok(result.rankedCandidates.length >= 2);
  assert.equal(result.rankedCandidates[0].rank, 1);
  assert.equal(result.rankedCandidates[0].start, result.start);
  assert.equal(result.rankedCandidates[0].end, result.end);
  assert.ok(typeof result.rankedCandidates[0].reason === 'string' && result.rankedCandidates[0].reason.length > 10);
  assert.ok(typeof result.rankedCandidates[0].features.hookStrength === 'number');
  assert.ok(typeof result.rankedCandidates[0].features.speechDensity === 'number');
});

test('18. Diversity filtering avoids nearly identical overlapping windows via IoU threshold', () => {
  const w1 = { start: 30, end: 60, score: 0.9 };
  const w2 = { start: 33, end: 63, score: 0.88 }; // High overlap with w1
  const w3 = { start: 70, end: 100, score: 0.78 }; // Disjoint from w1

  assert.ok(computeTimeIoU(w1, w2) > 0.7);
  assert.equal(computeTimeIoU(w1, w3), 0);

  const diverse = filterDiverseCandidates([w1, w2, w3], { maxCandidates: 5, maxIoU: 0.45 });
  assert.equal(diverse.length, 2);
  assert.deepEqual(
    diverse.map((w) => w.start),
    [30, 70]
  );

  // Also check end-to-end rankedCandidates respect IoU <= 0.45
  const rich = rankCandidateWindows({
    segments: makeRichTranscript(),
    sourceDuration: 120,
    duration: 30,
  });
  for (let i = 0; i < rich.rankedCandidates.length; i += 1) {
    for (let j = i + 1; j < rich.rankedCandidates.length; j += 1) {
      const iou = computeTimeIoU(rich.rankedCandidates[i], rich.rankedCandidates[j]);
      assert.ok(iou <= 0.45, `Ranked candidates ${i} and ${j} had excessive overlap IoU=${iou}`);
    }
  }
});

test('19. Hindi Devanagari and Hinglish hook detection and deterministic ranking', () => {
  const hindiSegments = [
    { start: 0, end: 15, text: 'आज हम कमरे में बैठकर सामान्य बातें कर रहे हैं।' },
    { start: 15, end: 30, text: 'चैनल पर बने रहें और वीडियो देखते रहें।' },
    { start: 40, end: 52, text: 'सबसे बड़ी गलती क्या होती है? असली सच यह है कि 80% लोग यहीं रुक जाते हैं।' },
    { start: 52, end: 64, text: 'इसका सही तरीका और समाधान यह है कि हमेशा आधार मजबूत रखें।' },
    { start: 64, end: 70, text: 'यही कारण है कि नतीजा सबसे अलग आता है।' },
  ];

  const hi1 = selectBestMoment({ segments: hindiSegments, sourceDuration: 90, duration: 30 });
  const hi2 = selectBestMoment({ segments: hindiSegments, sourceDuration: 90, duration: 30 });
  assert.ok(hi1.start >= 38 && hi1.start <= 42, `Expected Hindi hook section near 40s, got ${hi1.start}`);
  assert.ok(hi1.features.hookStrength > 0.35);
  assert.deepEqual(hi1, hi2, 'Highlight selection must be completely deterministic');

  const hinglishSegments = [
    { start: 0, end: 25, text: 'Aaj bas aise hi normal baat kar rahe hain office ke baare mein.' },
    { start: 35, end: 50, text: 'Sabse badi galti kya hai? Zyadatar log 3 important rules hamesha bhool jaate hain.' },
    { start: 50, end: 65, text: 'Asli sach aur sahi tarika yeh hai kyunki isse result 5x tez milta hai!' },
  ];

  const hg = selectBestMoment({ segments: hinglishSegments, sourceDuration: 85, duration: 30 });
  assert.ok(hg.start >= 33 && hg.start <= 37, `Expected Hinglish hook section near 35s, got ${hg.start}`);
  assert.ok(hg.features.hookStrength > 0.4);
  assert.ok(hg.features.numericFactualScore > 0.4);
});
