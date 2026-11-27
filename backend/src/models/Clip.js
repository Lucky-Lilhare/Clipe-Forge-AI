import mongoose from 'mongoose';

const captionCueSchema = new mongoose.Schema(
  {
    start: { type: Number, required: true },
    end: { type: Number, required: true },
    text: { type: String, required: true },
  },
  { _id: false }
);

const transcriptSchema = new mongoose.Schema(
  {
    language: { type: String, default: 'en' },
    duration: { type: Number, default: 0 },
    text: { type: String, default: '' },
    segments: { type: [captionCueSchema], default: [] },
  },
  { _id: false }
);

const clipSchema = new mongoose.Schema(
  {
    clipId: { type: String, required: true, unique: true, index: true },
    jobId: { type: String, required: true, index: true },
    generationJobId: { type: String, default: null, index: true },
    clipIndex: { type: Number, default: 1 },
    totalClipsInBatch: { type: Number, default: 1 },
    parentClipId: { type: String, default: null, index: true },
    regenerationCount: { type: Number, default: 0 },
    title: { type: String, required: true },
    sourceTitle: { type: String, default: null },
    sourceUrl: { type: String, default: null },
    sourceType: { type: String, default: 'local' },
    sourceVideoId: { type: String, default: null },
    sourceId: { type: String, default: null },
    sourceDuration: { type: Number, default: null },
    sourceWidth: { type: Number, default: null },
    sourceHeight: { type: Number, default: null },
    width: { type: Number, required: true },
    height: { type: Number, required: true },
    duration: { type: Number, required: true },
    fps: { type: Number, default: 24 },
    format: { type: String, default: 'mp4' },
    aspectRatio: { type: String, default: '9:16' },
    hasAudio: { type: Boolean, default: true },
    videoUrl: { type: String, required: true },
    videoStorageProvider: { type: String, default: null },
    videoStorageKey: { type: String, default: null, index: true },
    videoMimeType: { type: String, default: 'video/mp4' },
    videoSizeBytes: { type: Number, default: null },
    selectionMode: { type: String, enum: ['ai', 'manual'], default: 'ai' },
    aiBestMoments: { type: Boolean, default: true },
    highlightStart: { type: Number, default: 0 },
    highlightEnd: { type: Number, default: 30 },
    highlightScore: { type: Number, default: null },
    highlightConfidence: { type: Number, default: null },
    highlightConfidenceLabel: { type: String, default: null },
    highlightReason: { type: String, default: null },
    highlightFeatures: { type: mongoose.Schema.Types.Mixed, default: null },
    candidateCount: { type: Number, default: 0 },
    rankedCandidates: { type: [mongoose.Schema.Types.Mixed], default: [] },
    selectedCandidateIndex: { type: Number, default: null },
    transcript: { type: transcriptSchema, default: null },
    transcriptSegments: { type: [captionCueSchema], default: [] },
    captionsEnabled: { type: Boolean, default: true },
    captions: { type: Boolean, default: true },
    autoCaptions: { type: Boolean, default: true },
    captionLanguage: { type: String, default: null },
    captionCount: { type: Number, default: 0 },
    captionSegments: { type: [captionCueSchema], default: [] },
    captionStyle: { type: mongoose.Schema.Types.Mixed, default: null },
    captionRendered: { type: Boolean, default: false },
    sampleCaptions: { type: [captionCueSchema], default: [] },
    status: { type: String, default: 'Ready' },
    viralityScore: { type: Number, default: 84 },
    timestampRange: { type: String, default: '00:00 – 00:30' },
    themeGradient: { type: String, default: '' },
    accentColor: { type: String, default: '#8f73ff' },
    outputFilename: { type: String, default: null },
    outputPath: { type: String, default: null },
    downloadedAt: { type: Date, default: null },
    expiresAt: {
      type: Date,
      default: () => new Date(Date.now() + 60 * 60 * 1000),
      index: true,
    },
  },
  {
    timestamps: true,
  }
);

clipSchema.index({ createdAt: -1 });

export const Clip = mongoose.models.Clip || mongoose.model('Clip', clipSchema);
