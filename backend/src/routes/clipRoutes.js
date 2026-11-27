import { Router } from 'express';
import {
  uploadClipSource,
  generateClips,
  regenerateClip,
  getJobStatusController,
  cancelJobController,
  listClips,
  getClip,
  streamClipVideo,
  removeClip,
} from '../controllers/clipController.js';
import {
  generationRateLimiter,
  regenerationRateLimiter,
  uploadRateLimiter,
} from '../middleware/rateLimiter.js';
import { videoUploadMiddleware } from '../middleware/uploadMiddleware.js';

const router = Router();

// Anonymous temporary processing routes protected by IP rate-limits & concurrent-job caps
router.post('/upload', uploadRateLimiter, videoUploadMiddleware, uploadClipSource);
router.post('/generate', generationRateLimiter, generateClips);
router.post('/:id/regenerate', regenerationRateLimiter, regenerateClip);
router.get('/jobs/:jobId', getJobStatusController);
router.post('/jobs/:jobId/cancel', cancelJobController);
router.get('/', listClips);
router.get('/:id/video', streamClipVideo);
router.get('/:id', getClip);
router.delete('/:id', removeClip);

export default router;
