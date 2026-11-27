import { AppError } from '../../middleware/notFound.js';
import { assertValidYouTubeUrl } from '../../utils/sourceUrlUtils.js';

/**
 * Authorized Remote Video Source Provider Interface (Step 8)
 * ----------------------------------------------------------
 * Placeholder/contract for future compliant remote media acquisition
 * (e.g., user-owned OAuth creator library exports, signed cloud storage URLs,
 * or licensed partner media APIs).
 *
 * Intentionally does NOT scrape YouTube, bypass DRM/access controls, or
 * download arbitrary copyrighted YouTube videos.
 */
export const authorizedRemoteProvider = {
  sourceType: 'authorized_remote',

  validateUrl(youtubeUrl) {
    return assertValidYouTubeUrl(youtubeUrl);
  },

  async acquireSource({
    youtubeUrl,
    inputDir: _inputDir,
    authorization = null,
  } = {}) {
    this.validateUrl(youtubeUrl);

    if (!authorization || !authorization.configured) {
      throw new AppError(
        'Authorized remote video provider is not configured. Connect an authorized media source or set VIDEO_SOURCE_PROVIDER=local for local development.',
        501
      );
    }

    throw new AppError(
      'Authorized remote download/streaming adapter is not implemented in Step 8.',
      501
    );
  },

  async cleanupSource(_source) {
    // Future remote temp downloads inside inputDir will be cleaned up here
  },
};
