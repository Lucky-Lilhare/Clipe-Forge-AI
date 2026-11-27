/**
 * Service Layer — Step 3 Backend API Client
 * ----------------------------------------
 * Communicates with the Express REST API configured via VITE_API_URL.
 */

const API_BASE_URL = (
  import.meta.env?.VITE_API_URL || 'http://localhost:5000/api'
).replace(/\/+$/, '');

const API_ORIGIN = API_BASE_URL.replace(/\/api$/i, '');

export class ApiError extends Error {
  constructor(message, status = 0, { code = null, requestId = null, rawMessage = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.rawMessage = rawMessage || message;
  }
}

/**
 * Strips any accidental paths or stack lines and builds a clear, human-readable error message
 * with optional machine error code and correlation request ID.
 */
export function sanitizeClientErrorText(text) {
  if (!text) return '';
  return String(text)
    .replace(/[a-zA-Z]:\\[^\s'"]+/g, '')
    .replace(/\/(?:Users|home|var|tmp|app|srv|etc)\/[^\s'"]+/g, '')
    .split(/\r?\n/)[0]
    .trim();
}

export function formatApiErrorMessage(err, title = 'Request failed') {
  const safeDetail =
    sanitizeClientErrorText(err?.rawMessage || err?.message) ||
    'Please check your request and try again.';
  const lines = [title, safeDetail];
  if (err?.code) {
    lines.push(`Error code: ${err.code}`);
  }
  if (err?.requestId) {
    lines.push(`Request ID: ${err.requestId}`);
  }
  return lines.join('\n');
}

/**
 * Resolves a backend-relative video path (e.g., "/api/clips/clip-123/video")
 * into a full URL against VITE_API_URL.
 */
export function resolveClipVideoUrl(videoUrl) {
  if (!videoUrl) return '';
  if (/^https?:\/\//i.test(videoUrl)) return videoUrl;
  const normalizedPath = videoUrl.startsWith('/') ? videoUrl : `/${videoUrl}`;
  return `${API_ORIGIN}${normalizedPath}`;
}

function getFallbackMessageForStatus(status) {
  if (status === 400) return 'Invalid request parameters. Please check your input.';
  if (status === 404) return 'Requested clip or API endpoint was not found.';
  if (status === 413) return 'Uploaded file exceeds the maximum allowed size.';
  if (status === 501) return 'Configured remote video source provider is not enabled yet.';
  if (status >= 500) return 'Server error occurred while processing your request.';
  return `Request failed with status ${status}.`;
}

async function requestJson(path, options = {}) {
  const url = `${API_BASE_URL}${path}`;
  const isFormData =
    typeof FormData !== 'undefined' && options.body instanceof FormData;
  let response;

  try {
    response = await fetch(url, {
      ...options,
      credentials: 'include',
      headers: {
        ...(isFormData ? {} : { 'Content-Type': 'application/json' }),
        'X-Requested-With': 'ClipForge',
        ...(options.headers || {}),
      },
    });
  } catch {
    throw new ApiError(
      'Unable to connect to the ClipForge backend. Make sure the API server is running.',
      0
    );
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw new ApiError(
      'Received an invalid non-JSON response from the backend server.',
      response.status
    );
  }

  if (!data || typeof data !== 'object') {
    throw new ApiError('Unexpected response format from the backend server.', response.status);
  }

  if (!response.ok || data.success === false) {
    const serverMessage =
      sanitizeClientErrorText(data?.error?.message) ||
      sanitizeClientErrorText(data?.message) ||
      getFallbackMessageForStatus(response.status);
    const code = data?.error?.code || null;
    const requestId =
      data?.requestId || response.headers?.get?.('X-Request-Id') || null;
    throw new ApiError(serverMessage, response.status, {
      code,
      requestId,
      rawMessage: serverMessage,
    });
  }

  return data;
}

/**
 * Checks backend API health status.
 * GET /api/health
 */
export async function checkApiHealth() {
  return requestJson('/health', { method: 'GET' });
}

/**
 * Uploads a local video file using multipart FormData.
 * Allows the browser to set the Content-Type multipart boundary automatically.
 * POST /api/clips/upload
 */
export async function uploadVideoSource(file) {
  const formData = new FormData();
  formData.append('video', file);

  const data = await requestJson('/clips/upload', {
    method: 'POST',
    body: formData,
  });

  if (!data.source?.sourceId) {
    throw new ApiError('Invalid upload response: missing sourceId.', 500);
  }

  return data.source;
}

/**
 * Starts an asynchronous Shorts generation job (returns HTTP 202 with initial job).
 * POST /api/clips/generate
 */
export async function startGeneration({
  url,
  sourceId = null,
  clipCount = 1,
  duration = 30,
  aspectRatio = '9:16',
  autoCaptions = true,
  captionLanguage = 'en',
  aiBestMoments = true,
  startTime = 10,
}) {
  const payload = {
    ...(sourceId ? { sourceId } : { youtubeUrl: url }),
    clipCount: Number(clipCount) || 1,
    duration,
    aspectRatio,
    autoCaptions,
    captionLanguage: autoCaptions ? (captionLanguage || 'en') : null,
    aiSelectBestMoments: aiBestMoments,
    startTime,
  };

  const data = await requestJson('/clips/generate', {
    method: 'POST',
    body: JSON.stringify(payload),
  });

  if (!data.job?.jobId) {
    throw new ApiError('Invalid response from server: missing jobId.', 500);
  }

  return data.job;
}

/**
 * Starts an asynchronous clip regeneration job for an existing clip.
 * POST /api/clips/:id/regenerate
 */
export async function regenerateClip(
  clipId,
  { duration, captionLanguage, autoCaptions } = {}
) {
  const payload = {
    ...(duration !== undefined ? { duration } : {}),
    ...(autoCaptions !== undefined ? { autoCaptions: Boolean(autoCaptions) } : {}),
    ...(autoCaptions !== false && captionLanguage !== undefined
      ? { captionLanguage }
      : {}),
  };

  const data = await requestJson(
    `/clips/${encodeURIComponent(clipId)}/regenerate`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    }
  );

  if (!data.job?.jobId) {
    throw new ApiError('Invalid response from server: missing jobId.', 500);
  }

  return data.job;
}

/**
 * Polls the status and progress of an asynchronous generation job.
 * GET /api/clips/jobs/:jobId
 */
export async function getGenerationJobStatus(jobId) {
  const url = `${API_BASE_URL}/clips/jobs/${encodeURIComponent(jobId)}`;
  let response;

  try {
    response = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'ClipForge',
      },
    });
  } catch {
    throw new ApiError(
      'Unable to connect to the ClipForge backend while checking job progress.',
      0
    );
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw new ApiError(
      'Received an invalid non-JSON job status response from the backend.',
      response.status
    );
  }

  if (!response.ok) {
    const serverMessage =
      sanitizeClientErrorText(data?.error?.message) ||
      sanitizeClientErrorText(data?.message) ||
      getFallbackMessageForStatus(response.status);
    const code = data?.error?.code || null;
    const requestId =
      data?.requestId || response.headers?.get?.('X-Request-Id') || null;
    if (response.status === 401 && onUnauthorizedCallback) {
      onUnauthorizedCallback();
    }
    throw new ApiError(serverMessage, response.status, {
      code,
      requestId,
      rawMessage: serverMessage,
    });
  }

  if (!data?.job?.jobId) {
    throw new ApiError('Invalid job status payload returned by backend.', 500, {
      code: 'INVALID_RESPONSE',
      requestId: response.headers?.get?.('X-Request-Id') || null,
    });
  }

  return data.job;
}

/**
 * Requests cooperative cancellation of a queued or in-progress generation job.
 * POST /api/clips/jobs/:jobId/cancel
 */
export async function cancelGenerationJob(jobId) {
  const data = await requestJson(`/clips/jobs/${encodeURIComponent(jobId)}/cancel`, {
    method: 'POST',
  });
  return data.job;
}

/**
 * Convenience helper: starts a generation job, polls until completion, and returns the completed clip.
 */
export async function generateShorts(params, { pollIntervalMs = 1200, onProgress } = {}) {
  const job = await startGeneration(params);
  if (onProgress) onProgress(job);

  let latestJob = job;
  while (latestJob.status === 'queued' || latestJob.status === 'processing') {
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    latestJob = await getGenerationJobStatus(job.jobId);
    if (onProgress) onProgress(latestJob);
  }

  if (latestJob.status === 'cancelled') {
    throw new ApiError(
      latestJob.message || 'Clip generation was cancelled.',
      499,
      {
        code: latestJob.errorCode || 'JOB_CANCELLED',
        requestId: latestJob.requestId || null,
        rawMessage: latestJob.message || 'Clip generation was cancelled.',
      }
    );
  }

  if (latestJob.status === 'failed') {
    const msg =
      sanitizeClientErrorText(latestJob.errorMessage || latestJob.error) ||
      'Your video could not be processed. Please try again.';
    throw new ApiError(msg, 500, {
      code: latestJob.errorCode || 'PROCESSING_FAILED',
      requestId: latestJob.requestId || null,
      rawMessage: msg,
    });
  }

  const hydratedClips = Array.isArray(latestJob.clips) && latestJob.clips.length > 0
    ? latestJob.clips
    : latestJob.clipId
      ? [await getClipById(latestJob.clipId)]
      : [];

  return {
    jobId: latestJob.jobId,
    status: latestJob.status,
    message: latestJob.message || 'Your short is ready!',
    requestedClipCount: latestJob.requestedClipCount || 1,
    completedClipCount: latestJob.completedClipCount ?? hydratedClips.length,
    failedClipCount: latestJob.failedClipCount || 0,
    partialFailure: Boolean(latestJob.partialFailure),
    availabilityNote: latestJob.availabilityNote || null,
    clipIds: latestJob.clipIds || hydratedClips.map((c) => c.id),
    clip: hydratedClips[0] || null,
    clips: hydratedClips,
  };
}

/**
 * Retrieves generated clips from the backend.
 * GET /api/clips
 */
export async function getGeneratedClips() {
  const data = await requestJson('/clips', { method: 'GET' });
  if (!Array.isArray(data.clips)) {
    throw new ApiError('Invalid clips payload returned by the backend.', 500);
  }
  return data.clips;
}

/**
 * Retrieves a single clip by ID.
 * GET /api/clips/:id
 */
export async function getClipById(clipId) {
  const data = await requestJson(`/clips/${encodeURIComponent(clipId)}`, {
    method: 'GET',
  });
  if (!data.clip) {
    throw new ApiError('Invalid clip payload returned by the backend.', 500);
  }
  return data.clip;
}

/**
 * Deletes a generated clip by ID on the backend.
 * DELETE /api/clips/:id
 */
export async function deleteClip(clipId) {
  return requestJson(`/clips/${encodeURIComponent(clipId)}`, {
    method: 'DELETE',
  });
}
