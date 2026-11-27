import mongoose from 'mongoose';

const uploadedSourceSchema = new mongoose.Schema(
  {
    sourceId: { type: String, required: true, unique: true, index: true },
    sourceType: { type: String, default: 'upload' },
    originalFilename: { type: String, required: true },
    safeFilename: { type: String, required: true },
    storedPath: { type: String, required: true },
    sizeBytes: { type: Number, default: 0 },
    duration: { type: Number, required: true },
    width: { type: Number, required: true },
    height: { type: Number, required: true },
    fps: { type: Number, default: 24 },
    format: { type: String, default: 'mp4' },
    hasAudio: { type: Boolean, default: true },
    status: {
      type: String,
      enum: ['active', 'processing', 'completed', 'expired', 'deleted'],
      default: 'active',
      index: true,
    },
    expiresAt: { type: Date, required: true, index: true },
  },
  {
    timestamps: true,
  }
);

export const UploadedSource =
  mongoose.models.UploadedSource ||
  mongoose.model('UploadedSource', uploadedSourceSchema);
