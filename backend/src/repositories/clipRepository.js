import { Clip } from '../models/Clip.js';

export const clipRepository = {
  async createClip(clipData) {
    const doc = await Clip.create(clipData);
    return doc.toObject();
  },

  async getClipById(clipId) {
    return Clip.findOne({ clipId }).lean();
  },

  async getClipsByIds(clipIds = []) {
    if (!Array.isArray(clipIds) || clipIds.length === 0) return [];
    const docs = await Clip.find({ clipId: { $in: clipIds } }).lean();
    const byId = new Map(docs.map((doc) => [doc.clipId, doc]));
    return clipIds.map((id) => byId.get(id)).filter(Boolean);
  },

  async listClips() {
    return Clip.find().sort({ createdAt: -1 }).lean();
  },

  async countClipsForJob(jobId) {
    if (!jobId) return 0;
    return Clip.countDocuments({ $or: [{ jobId }, { generationJobId: jobId }] });
  },

  async findExpiredClips(cutoffDate, now = new Date()) {
    return Clip.find({
      $or: [
        { expiresAt: { $lte: now } },
        { expiresAt: null, createdAt: { $lte: cutoffDate } },
      ],
    }).lean();
  },

  async updateClip(clipId, updates) {
    return Clip.findOneAndUpdate(
      { clipId },
      { $set: updates },
      { returnDocument: 'after', runValidators: true }
    ).lean();
  },

  async incrementRegenerationCount(clipId) {
    return Clip.findOneAndUpdate(
      { clipId },
      { $inc: { regenerationCount: 1 } },
      { returnDocument: 'after', runValidators: true }
    ).lean();
  },

  async deleteClip(clipId) {
    return Clip.findOneAndDelete({ clipId }).lean();
  },
};
