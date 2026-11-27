import {
  registerUploadedSource,
  startClipGenerationJob,
  startClipRegenerationJob,
  getClipJobStatus,
  cancelClipJob,
  getAllClips,
  getClipById,
  getClipVideoStreamInfo,
  deleteClipById,
} from '../services/clipService.js';
import { cleanupDownloadedClip } from '../services/tempCleanupService.js';

export async function uploadClipSource(req, res, next) {
  try {
    const source = await registerUploadedSource(req.file);
    res.status(201).json({
      success: true,
      message: 'Video uploaded and validated successfully',
      source,
      requestId: req.requestId || null,
    });
  } catch (err) {
    next(err);
  }
}

export async function generateClips(req, res, next) {
  try {
    const result = await startClipGenerationJob(
      req.body || {},
      {},
      { requestId: req.requestId || null }
    );
    res.status(202).json({
      success: true,
      job: result.job,
      requestId: req.requestId || null,
    });
  } catch (err) {
    next(err);
  }
}

export async function regenerateClip(req, res, next) {
  try {
    const result = await startClipRegenerationJob(
      req.params.id,
      req.body || {},
      {},
      { requestId: req.requestId || null }
    );
    res.status(202).json({
      success: true,
      job: result.job,
      requestId: req.requestId || null,
    });
  } catch (err) {
    next(err);
  }
}

export async function getJobStatusController(req, res, next) {
  try {
    const job = await getClipJobStatus(req.params.jobId);
    const isFailed = job.status === 'failed';
    res.status(200).json({
      success: !isFailed,
      job,
    });
  } catch (err) {
    next(err);
  }
}

export async function cancelJobController(req, res, next) {
  try {
    const job = await cancelClipJob(req.params.jobId);
    res.status(200).json({
      success: true,
      job,
      requestId: req.requestId || null,
    });
  } catch (err) {
    next(err);
  }
}

export async function listClips(_req, res, next) {
  try {
    const clips = await getAllClips();
    res.status(200).json({
      success: true,
      count: clips.length,
      clips,
    });
  } catch (err) {
    next(err);
  }
}

export async function getClip(req, res, next) {
  try {
    const clip = await getClipById(req.params.id);
    res.status(200).json({
      success: true,
      clip,
    });
  } catch (err) {
    next(err);
  }
}

export async function streamClipVideo(req, res, next) {
  try {
    const { clip, fileSize, contentType, openStream } =
      await getClipVideoStreamInfo(req.params.id);
    const range = req.headers.range;
    const isDownload = req.query.download === '1' || req.query.download === 'true';

    if (isDownload) {
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${clip.id}.mp4"`
      );
    }

    res.setHeader('Content-Type', contentType || 'video/mp4');
    res.setHeader('Accept-Ranges', 'bytes');

    const scheduleCleanupOnDownloadComplete = (stream, isFinalDownloadRange = true) => {
      if (!isDownload || !isFinalDownloadRange) return;
      let streamEnded = false;
      stream.once('end', () => {
        streamEnded = true;
      });
      res.once('finish', () => {
        if (streamEnded && res.writableFinished) {
          cleanupDownloadedClip(clip.id).catch(() => {});
        }
      });
    };

    if (range) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;

      if (
        Number.isNaN(start) ||
        Number.isNaN(end) ||
        start < 0 ||
        end >= fileSize ||
        start > end
      ) {
        res.status(416).setHeader('Content-Range', `bytes */${fileSize}`);
        return res.end();
      }

      const chunkSize = end - start + 1;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
      res.setHeader('Content-Length', chunkSize);

      const stream = await openStream({ start, end });
      stream.on('error', next);
      scheduleCleanupOnDownloadComplete(stream, end === fileSize - 1);
      return stream.pipe(res);
    }

    res.status(200);
    res.setHeader('Content-Length', fileSize);
    const stream = await openStream();
    stream.on('error', next);
    scheduleCleanupOnDownloadComplete(stream, true);
    return stream.pipe(res);
  } catch (err) {
    next(err);
  }
}

export async function removeClip(req, res, next) {
  try {
    const result = await deleteClipById(req.params.id);
    res.status(200).json({
      success: true,
      message: 'Clip deleted successfully',
      deletedId: result.deletedId,
    });
  } catch (err) {
    next(err);
  }
}
