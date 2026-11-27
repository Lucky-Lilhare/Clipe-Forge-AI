import { UploadedSource } from '../models/UploadedSource.js';

export const uploadedSourceRepository = {
  async createSource(sourceData) {
    const doc = await UploadedSource.create(sourceData);
    return doc.toObject();
  },

  async getSourceById(sourceId) {
    return UploadedSource.findOne({ sourceId }).lean();
  },

  async updateSource(sourceId, updates) {
    return UploadedSource.findOneAndUpdate(
      { sourceId },
      { $set: updates },
      { returnDocument: 'after', runValidators: true }
    ).lean();
  },

  async deleteSource(sourceId) {
    return UploadedSource.findOneAndDelete({ sourceId }).lean();
  },

  async findExpiredSources(now = new Date()) {
    return UploadedSource.find({
      $or: [
        { status: 'active', expiresAt: { $lte: now } },
        { status: { $in: ['completed', 'expired', 'deleted'] } },
      ],
    }).lean();
  },
};
