import { GenerationJob } from '../models/GenerationJob.js';
import { env } from '../config/env.js';

function nextRetentionDate() {
  return new Date(Date.now() + env.tempDataRetentionMs);
}

export const generationJobRepository = {
  async createJob(jobData) {
    const doc = await GenerationJob.create({
      expiresAt: nextRetentionDate(),
      ...jobData,
    });
    return doc.toObject();
  },

  async getJobById(jobId) {
    return GenerationJob.findOne({ jobId }).lean();
  },

  async countJobsByStatus(statuses = ['queued', 'processing']) {
    return GenerationJob.countDocuments({
      status: { $in: statuses },
    });
  },

  async listActiveJobs() {
    return GenerationJob.find({
      status: { $in: ['queued', 'processing'] },
    }).lean();
  },

  async countActiveJobsReferencingClip(clipId) {
    if (!clipId) return 0;
    return GenerationJob.countDocuments({
      status: { $in: ['queued', 'processing'] },
      $or: [{ clipId }, { parentClipId: clipId }, { clipIds: clipId }],
    });
  },

  async findExpiredTerminalJobs(cutoffDate, now = new Date()) {
    return GenerationJob.find({
      status: { $in: ['completed', 'failed', 'cancelled'] },
      $or: [
        { expiresAt: { $lte: now } },
        { expiresAt: null, createdAt: { $lte: cutoffDate } },
      ],
    }).lean();
  },

  async deleteJob(jobId) {
    return GenerationJob.findOneAndDelete({
      jobId,
      status: { $in: ['completed', 'failed', 'cancelled'] },
    }).lean();
  },

  async updateJob(jobId, updates) {
    return GenerationJob.findOneAndUpdate(
      { jobId },
      { $set: updates },
      { returnDocument: 'after', runValidators: true }
    ).lean();
  },

  /**
   * Atomically claims a queued job for a single worker so duplicate workers never run it twice.
   */
  async claimQueuedJob(
    jobId,
    {
      workerId,
      stage = 'resolving_source',
      progress = 5,
      message = 'Preparing your video...',
    } = {}
  ) {
    const now = new Date();
    return GenerationJob.findOneAndUpdate(
      {
        jobId,
        status: 'queued',
      },
      {
        $set: {
          status: 'processing',
          stage,
          progress,
          message,
          workerId: workerId || `worker-${process.pid}`,
          startedAt: now,
          lastHeartbeatAt: now,
          failedAt: null,
          errorCode: null,
          errorMessage: null,
          error: null,
        },
        $inc: { attempt: 1 },
      },
      { returnDocument: 'after', runValidators: true }
    ).lean();
  },

  async touchHeartbeat(jobId, workerId = null) {
    const filter = { jobId, status: 'processing' };
    if (workerId) {
      filter.workerId = workerId;
    }
    return GenerationJob.findOneAndUpdate(
      filter,
      { $set: { lastHeartbeatAt: new Date() } },
      { returnDocument: 'after' }
    ).lean();
  },

  async requeueJob(jobId, message = 'Requeued for recovery after interruption...') {
    return GenerationJob.findOneAndUpdate(
      {
        jobId,
        status: 'processing',
      },
      {
        $set: {
          status: 'queued',
          stage: 'queued',
          progress: 0,
          message,
          workerId: null,
          lastHeartbeatAt: new Date(),
        },
      },
      { returnDocument: 'after', runValidators: true }
    ).lean();
  },

  async markInterruptedJobFailed(
    jobId,
    {
      expectedStatus = 'processing',
      errorCode = 'JOB_INTERRUPTED',
      errorMessage = 'Job processing was interrupted before completion.',
      preservePartialProgress = false,
    } = {}
  ) {
    const now = new Date();
    const setFields = {
      status: 'failed',
      stage: 'failed',
      message: errorMessage,
      errorCode,
      errorMessage,
      error: errorMessage,
      failedAt: now,
      completedAt: now,
      workerId: null,
    };
    if (!preservePartialProgress) {
      setFields.progress = 100;
    }

    return GenerationJob.findOneAndUpdate(
      {
        jobId,
        status: expectedStatus,
      },
      { $set: setFields },
      { returnDocument: 'after', runValidators: true }
    ).lean();
  },

  async findProcessingJobs() {
    return GenerationJob.find({ status: 'processing' }).sort({ createdAt: 1 }).lean();
  },

  async findQueuedJobs() {
    return GenerationJob.find({ status: 'queued' }).sort({ createdAt: 1 }).lean();
  },

  async findStaleProcessingJobs(cutoffDate) {
    return GenerationJob.find({
      status: 'processing',
      $or: [
        { lastHeartbeatAt: { $lte: cutoffDate } },
        {
          lastHeartbeatAt: null,
          updatedAt: { $lte: cutoffDate },
        },
      ],
    })
      .sort({ createdAt: 1 })
      .lean();
  },

  async completeJob(jobId, completionData = {}) {
    const payload =
      typeof completionData === 'string'
        ? { clipId: completionData, clipIds: completionData ? [completionData] : [] }
        : completionData;

    const clipIds = Array.isArray(payload.clipIds)
      ? payload.clipIds
      : payload.clipId
        ? [payload.clipId]
        : [];
    const primaryClipId = payload.clipId || clipIds[0] || null;
    const completedClipCount =
      payload.completedClipCount !== undefined
        ? payload.completedClipCount
        : clipIds.length;
    const failedClipCount = payload.failedClipCount || 0;
    const partialFailure = Boolean(payload.partialFailure || failedClipCount > 0);
    const defaultMessage =
      completedClipCount > 1
        ? `Generated ${completedClipCount} shorts!`
        : 'Your short is ready!';

    return GenerationJob.findOneAndUpdate(
      {
        jobId,
        status: { $in: ['queued', 'processing'] },
      },
      {
        $set: {
          status: 'completed',
          stage: 'completed',
          progress: 100,
          message: payload.message || defaultMessage,
          clipId: primaryClipId,
          clipIds,
          completedClipCount,
          failedClipCount,
          partialFailure,
          ...(payload.failedClips ? { failedClips: payload.failedClips } : {}),
          ...(payload.availabilityNote !== undefined
            ? { availabilityNote: payload.availabilityNote }
            : {}),
          ...(payload.timings ? { timings: payload.timings } : {}),
          errorCode: null,
          errorMessage: null,
          error: null,
          failedAt: null,
          workerId: null,
          completedAt: new Date(),
          expiresAt: nextRetentionDate(),
        },
      },
      { returnDocument: 'after', runValidators: true }
    ).lean();
  },

  async failJob(jobId, safeError, extra = {}) {
    const now = new Date();
    return GenerationJob.findOneAndUpdate(
      {
        jobId,
        status: { $in: ['queued', 'processing'] },
      },
      {
        $set: {
          status: 'failed',
          stage: 'failed',
          progress: 100,
          message: safeError,
          errorCode: extra.errorCode || 'PROCESSING_FAILED',
          errorMessage: safeError,
          error: safeError,
          failedAt: now,
          workerId: null,
          ...(extra.failedClipCount !== undefined
            ? { failedClipCount: extra.failedClipCount }
            : {}),
          ...(extra.failedClips ? { failedClips: extra.failedClips } : {}),
          ...(extra.timings ? { timings: extra.timings } : {}),
          completedAt: now,
        },
      },
      { returnDocument: 'after', runValidators: true }
    ).lean();
  },

  async cancelJob(
    jobId,
    {
      message = 'Clip generation cancelled by user.',
      errorCode = 'JOB_CANCELLED',
      timings = null,
    } = {}
  ) {
    const now = new Date();
    return GenerationJob.findOneAndUpdate(
      {
        jobId,
        status: { $in: ['queued', 'processing'] },
      },
      {
        $set: {
          status: 'cancelled',
          stage: 'cancelled',
          progress: 100,
          message,
          errorCode,
          errorMessage: null,
          error: null,
          cancelledAt: now,
          completedAt: now,
          workerId: null,
          ...(timings ? { timings } : {}),
        },
      },
      { returnDocument: 'after', runValidators: true }
    ).lean();
  },
};
