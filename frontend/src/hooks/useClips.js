import { useState, useEffect, useCallback, useRef } from 'react';
import {
  getGeneratedClips,
  startGeneration,
  regenerateClip,
  getGenerationJobStatus,
  cancelGenerationJob,
  getClipById,
  uploadVideoSource,
  deleteClip,
  formatApiErrorMessage,
  ApiError,
} from '../services/api';

const POLL_INTERVAL_MS = 1300;

/**
 * Manages generated clips state, client-side review workflow state,
 * and asynchronous generation/regeneration job polling.
 */
export function useClips({ onError } = {}) {
  const [clips, setClips] = useState([]);
  const [selectedClipIds, setSelectedClipIds] = useState(() => new Set());
  const [downloadedClipIds, setDownloadedClipIds] = useState(() => new Set());
  const [isLoadingInitial, setIsLoadingInitial] = useState(true);
  const [isGenerating, setIsGenerating] = useState(false);
  const [isCancelling, setIsCancelling] = useState(false);
  const [generationJob, setGenerationJob] = useState(null);
  const [loadError, setLoadError] = useState('');

  const isMountedRef = useRef(true);
  const pollTimerRef = useRef(null);
  const downloadRefreshTimerRef = useRef(null);
  const inFlightPollRef = useRef(false);
  const activeRunIdRef = useRef(0);

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      activeRunIdRef.current += 1;
      clearPollTimer();
      if (downloadRefreshTimerRef.current) {
        clearTimeout(downloadRefreshTimerRef.current);
        downloadRefreshTimerRef.current = null;
      }
    };
  }, [clearPollTimer]);

  const refreshClips = useCallback(
    async ({ silent = false } = {}) => {
      if (!silent) {
        setLoadError('');
      }
      try {
        const data = await getGeneratedClips();
        if (isMountedRef.current) {
          setClips(data);
        }
        return data;
      } catch (err) {
        const formatted = formatApiErrorMessage(err, 'Unable to load clips');
        if (isMountedRef.current && !silent) {
          setLoadError(formatted);
        }
        if (onError && !silent) onError(formatted);
        return null;
      } finally {
        if (isMountedRef.current) {
          setIsLoadingInitial(false);
        }
      }
    },
    [onError]
  );

  useEffect(() => {
    setIsLoadingInitial(true);
    refreshClips();
  }, [refreshClips]);

  const pollUntilComplete = useCallback(
    (jobId, runId) =>
      new Promise((resolve, reject) => {
        const step = async () => {
          if (!isMountedRef.current || activeRunIdRef.current !== runId) {
            return;
          }

          if (inFlightPollRef.current) {
            pollTimerRef.current = setTimeout(step, POLL_INTERVAL_MS);
            return;
          }

          inFlightPollRef.current = true;
          try {
            const job = await getGenerationJobStatus(jobId);

            if (!isMountedRef.current || activeRunIdRef.current !== runId) {
              return;
            }

            setGenerationJob(job);

            if (job.status === 'completed') {
              clearPollTimer();
              resolve(job);
              return;
            }

            if (job.status === 'cancelled') {
              clearPollTimer();
              resolve(job);
              return;
            }

            if (job.status === 'failed') {
              clearPollTimer();
              const safeErrMsg =
                job.errorMessage ||
                job.error ||
                'Your video could not be processed. Please try again.';
              reject(
                new ApiError(safeErrMsg, 500, {
                  code: job.errorCode || 'PROCESSING_FAILED',
                  requestId: job.requestId || null,
                  rawMessage: safeErrMsg,
                })
              );
              return;
            }

            pollTimerRef.current = setTimeout(step, POLL_INTERVAL_MS);
          } catch (err) {
            clearPollTimer();
            reject(err);
          } finally {
            inFlightPollRef.current = false;
          }
        };

        pollTimerRef.current = setTimeout(step, POLL_INTERVAL_MS);
      }),
    [clearPollTimer]
  );

  const createShorts = useCallback(
    async (params) => {
      clearPollTimer();
      const runId = activeRunIdRef.current + 1;
      activeRunIdRef.current = runId;

      setIsGenerating(true);
      setGenerationJob({
        jobId: null,
        status: 'queued',
        progress: params.sourceMode === 'upload' ? 2 : 0,
        stage: params.sourceMode === 'upload' ? 'uploading' : 'queued',
        requestedClipCount: params.clipCount || 1,
        completedClipCount: 0,
        failedClipCount: 0,
        message:
          params.sourceMode === 'upload'
            ? 'Uploading your video...'
            : 'Your video is queued...',
      });

      try {
        let generateParams = params;
        if (params.sourceMode === 'upload' && params.file) {
          const uploadedSource = await uploadVideoSource(params.file);
          if (!isMountedRef.current || activeRunIdRef.current !== runId) {
            return null;
          }
          generateParams = {
            ...params,
            sourceId: uploadedSource.sourceId,
            url: null,
          };
        }

        const initialJob = await startGeneration(generateParams);
        if (!isMountedRef.current || activeRunIdRef.current !== runId) {
          return null;
        }
        setGenerationJob(initialJob);

        const finalJob = await pollUntilComplete(initialJob.jobId, runId);
        if (!isMountedRef.current || activeRunIdRef.current !== runId) {
          return null;
        }

        if (finalJob.status === 'cancelled') {
          return {
            jobId: finalJob.jobId,
            status: 'cancelled',
            cancelled: true,
            message: finalJob.message || 'Clip generation cancelled.',
            clips: [],
          };
        }

        let createdClips = Array.isArray(finalJob.clips) ? finalJob.clips : [];
        if (createdClips.length === 0) {
          const ids =
            Array.isArray(finalJob.clipIds) && finalJob.clipIds.length > 0
              ? finalJob.clipIds
              : finalJob.clipId
                ? [finalJob.clipId]
                : [];
          if (ids.length > 0) {
            createdClips = await Promise.all(ids.map((id) => getClipById(id)));
          }
        }

        if (isMountedRef.current && createdClips.length > 0) {
          const newIds = new Set(createdClips.map((c) => c.id));
          setClips((prev) => [
            ...createdClips,
            ...prev.filter((item) => !newIds.has(item.id)),
          ]);
        } else if (isMountedRef.current) {
          await refreshClips();
        }

        return {
          jobId: finalJob.jobId,
          status: finalJob.status,
          message: finalJob.message || 'Your short is ready!',
          requestedClipCount: finalJob.requestedClipCount || 1,
          completedClipCount: finalJob.completedClipCount ?? createdClips.length,
          failedClipCount: finalJob.failedClipCount || 0,
          partialFailure: Boolean(finalJob.partialFailure),
          availabilityNote: finalJob.availabilityNote || null,
          clipIds: finalJob.clipIds || createdClips.map((c) => c.id),
          clip: createdClips[0] || null,
          clips: createdClips,
        };
      } finally {
        clearPollTimer();
        if (isMountedRef.current && activeRunIdRef.current === runId) {
          setIsGenerating(false);
          setGenerationJob(null);
        }
      }
    },
    [clearPollTimer, pollUntilComplete, refreshClips]
  );

  const removeClip = useCallback(async (clipId) => {
    await deleteClip(clipId);
    setClips((prev) => prev.filter((clip) => clip.id !== clipId));
    setSelectedClipIds((prev) => {
      if (!prev.has(clipId)) return prev;
      const next = new Set(prev);
      next.delete(clipId);
      return next;
    });
  }, []);

  const toggleClipSelected = useCallback((clipId) => {
    setSelectedClipIds((prev) => {
      const next = new Set(prev);
      if (next.has(clipId)) {
        next.delete(clipId);
      } else {
        next.add(clipId);
      }
      return next;
    });
  }, []);

  const clearSelectedClips = useCallback(() => {
    setSelectedClipIds(new Set());
  }, []);

  const markClipDownloaded = useCallback(
    (clipId) => {
      if (!clipId) return;
      setDownloadedClipIds((prev) => {
        if (prev.has(clipId)) return prev;
        const next = new Set(prev);
        next.add(clipId);
        return next;
      });
      setSelectedClipIds((prev) => {
        if (!prev.has(clipId)) return prev;
        const next = new Set(prev);
        next.delete(clipId);
        return next;
      });
      // Backend deletes temporary clip assets after the download stream completes; refresh list shortly after
      if (downloadRefreshTimerRef.current) {
        clearTimeout(downloadRefreshTimerRef.current);
      }
      downloadRefreshTimerRef.current = setTimeout(() => {
        if (isMountedRef.current) {
          refreshClips({ silent: true });
        }
      }, 2000);
    },
    [refreshClips]
  );

  const regenerateExistingClip = useCallback(
    async (clipId, options = {}) => {
      clearPollTimer();
      const runId = activeRunIdRef.current + 1;
      activeRunIdRef.current = runId;

      setIsGenerating(true);
      setGenerationJob({
        jobId: null,
        parentClipId: clipId,
        status: 'queued',
        progress: 0,
        stage: 'queued',
        requestedClipCount: 1,
        completedClipCount: 0,
        failedClipCount: 0,
        message: 'Queuing clip regeneration...',
      });

      try {
        const initialJob = await regenerateClip(clipId, options);
        if (!isMountedRef.current || activeRunIdRef.current !== runId) {
          return null;
        }
        setGenerationJob(initialJob);

        const finalJob = await pollUntilComplete(initialJob.jobId, runId);
        if (!isMountedRef.current || activeRunIdRef.current !== runId) {
          return null;
        }

        if (finalJob.status === 'cancelled') {
          return {
            jobId: finalJob.jobId,
            status: 'cancelled',
            cancelled: true,
            message: finalJob.message || 'Clip generation cancelled.',
            clips: [],
          };
        }

        let createdClips = Array.isArray(finalJob.clips) ? finalJob.clips : [];
        if (createdClips.length === 0 && finalJob.clipId) {
          createdClips = [await getClipById(finalJob.clipId)];
        }

        if (isMountedRef.current && createdClips.length > 0) {
          const newIds = new Set(createdClips.map((c) => c.id));
          setClips((prev) => [
            ...createdClips,
            ...prev
              .filter((item) => !newIds.has(item.id))
              .map((item) =>
                item.id === clipId
                  ? {
                      ...item,
                      regenerationCount: (item.regenerationCount || 0) + 1,
                    }
                  : item
              ),
          ]);
        } else if (isMountedRef.current) {
          await refreshClips();
        }

        return {
          jobId: finalJob.jobId,
          status: finalJob.status,
          message: finalJob.message || 'Clip regenerated successfully!',
          clip: createdClips[0] || null,
          clips: createdClips,
        };
      } finally {
        clearPollTimer();
        if (isMountedRef.current && activeRunIdRef.current === runId) {
          setIsGenerating(false);
          setGenerationJob(null);
        }
      }
    },
    [clearPollTimer, pollUntilComplete, refreshClips]
  );

  const cancelActiveJob = useCallback(
    async (explicitJobId = null) => {
      const targetJobId = explicitJobId || generationJob?.jobId;
      if (!targetJobId) return null;

      setIsCancelling(true);
      activeRunIdRef.current += 1;
      clearPollTimer();
      try {
        return await cancelGenerationJob(targetJobId);
      } finally {
        if (isMountedRef.current) {
          setIsCancelling(false);
          setIsGenerating(false);
          setGenerationJob(null);
        }
      }
    },
    [clearPollTimer, generationJob]
  );

  return {
    clips,
    selectedClipIds,
    downloadedClipIds,
    isLoadingInitial,
    isGenerating,
    isCancelling,
    generationJob,
    loadError,
    refreshClips,
    createShorts,
    cancelActiveJob,
    regenerateExistingClip,
    removeClip,
    toggleClipSelected,
    clearSelectedClips,
    markClipDownloaded,
  };
}
