import React, { useState, useCallback } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { Navbar } from './components/Navbar/Navbar';
import { VideoPreview } from './components/VideoPreview/VideoPreview';
import { RegenerateModal } from './components/RegenerateModal/RegenerateModal';
import { ToastContainer } from './components/Toast/Toast';
import { Dashboard } from './pages/Dashboard/Dashboard';
import { Clips } from './pages/Clips/Clips';
import { Settings } from './pages/Settings/Settings';
import { useClips } from './hooks/useClips';
import { useSettings } from './hooks/useSettings';
import { useToast } from './hooks/useToast';
import { formatApiErrorMessage, resolveClipVideoUrl } from './services/api';

function ClipForgeWorkspace() {
  const { toasts, showToast, dismissToast } = useToast();

  const handleApiError = useCallback(
    (message) => {
      showToast(message, 'error');
    },
    [showToast]
  );

  const {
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
  } = useClips({
    onError: handleApiError,
  });

  const { settings, updateSettings, resetSettings } = useSettings();
  const [previewClip, setPreviewClip] = useState(null);
  const [regenTargetClip, setRegenTargetClip] = useState(null);

  const handleGenerate = async (params) => {
    try {
      const result = await createShorts(params);
      if (!result) return;
      if (result.cancelled) {
        showToast(result.message || 'Clip generation cancelled.', 'info');
        return;
      }
      const generatedList = result.clips || [];
      const created = result.clip || generatedList[0];
      const resolutionInfo =
        created?.width && created?.height
          ? ` (${created.width}x${created.height} MP4)`
          : '';
      const countSummary =
        generatedList.length > 1
          ? `Generated ${generatedList.length} clips${result.failedClipCount > 0
            ? `, ${result.failedClipCount} failed`
            : ''
          }`
          : result.message;
      const noteSuffix = result.availabilityNote
        ? ` — ${result.availabilityNote}`
        : '';
      showToast(
        `${countSummary} (Job: ${result.jobId})${resolutionInfo}${noteSuffix}`,
        result.partialFailure ? 'info' : 'success'
      );
    } catch (err) {
      showToast(formatApiErrorMessage(err, 'Generation failed'), 'error');
    }
  };

  const handleCancelGeneration = async (jobId) => {
    try {
      await cancelActiveJob(jobId);
      showToast('Clip generation cancelled.', 'info');
    } catch (err) {
      showToast(formatApiErrorMessage(err, 'Cancel failed'), 'error');
    }
  };

  const handleRegenerateConfirm = async (clipId, options) => {
    setRegenTargetClip(null);
    try {
      const result = await regenerateExistingClip(clipId, options);
      if (!result) return;
      if (result.cancelled) {
        showToast(result.message || 'Clip regeneration cancelled.', 'info');
        return;
      }
      const created = result.clip || result.clips?.[0];
      showToast(
        `${result.message} (Job: ${result.jobId})${created ? ` • ${created.duration}s MP4` : ''
        }`,
        'success'
      );
    } catch (err) {
      showToast(formatApiErrorMessage(err, 'Regeneration failed'), 'error');
    }
  };

  const triggerClipFileDownload = (clip) => {
    if (!clip?.videoUrl) return false;
    const downloadUrl = `${resolveClipVideoUrl(clip.videoUrl)}?download=1`;
    const anchor = document.createElement('a');
    anchor.href = downloadUrl;
    anchor.download = `${clip.id || 'clip'}.mp4`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    markClipDownloaded(clip.id);
    return true;
  };

  const handleDownload = (clip) => {
    if (triggerClipFileDownload(clip)) {
      if (previewClip?.id === clip.id) {
        setPreviewClip(null);
      }
      showToast(
        `Downloading "${clip.title}" MP4 — temporary file will auto-clean after download.`,
        'success'
      );
      return;
    }

    showToast(
      `Demo mode: "${clip.title}" has no rendered MP4 yet. Generate a new clip to export MP4.`,
      'info'
    );
  };

  const handleDownloadSelected = () => {
    const selectedList = clips.filter((c) => selectedClipIds.has(c.id));
    if (selectedList.length === 0) return;

    let startedCount = 0;
    selectedList.forEach((clip, idx) => {
      if (!clip.videoUrl) return;
      startedCount += 1;
      setTimeout(() => {
        triggerClipFileDownload(clip);
      }, idx * 250);
    });

    if (startedCount > 0) {
      showToast(`Starting download for ${startedCount} selected clip(s)...`, 'success');
      clearSelectedClips();
    } else {
      showToast('Selected clips have no rendered MP4 files available.', 'info');
    }
  };

  const handleDelete = async (clip) => {
    try {
      await removeClip(clip.id);
      if (previewClip?.id === clip.id) {
        setPreviewClip(null);
      }
      showToast(`Removed "${clip.title}" from clips.`, 'info');
    } catch (err) {
      showToast(formatApiErrorMessage(err, 'Delete failed'), 'error');
    }
  };

  const handleCopyLink = async (clip) => {
    const targetUrl = clip.sourceUrl || 'https://www.youtube.com';
    try {
      await navigator.clipboard.writeText(targetUrl);
      showToast('Source YouTube URL copied to clipboard.', 'success');
    } catch {
      showToast(`Source URL: ${targetUrl}`, 'info');
    }
  };

  return (
    <div className="app-shell">
      <Navbar clipsCount={clips.length} />

      <main className="main-content">
        <Routes>
          <Route
            path="/"
            element={
              <Dashboard
                clips={clips}
                selectedClipIds={selectedClipIds}
                downloadedClipIds={downloadedClipIds}
                isGenerating={isGenerating}
                isCancelling={isCancelling}
                generationJob={generationJob}
                settings={settings}
                onGenerate={handleGenerate}
                onCancelGeneration={handleCancelGeneration}
                onPreview={setPreviewClip}
                onDownload={handleDownload}
                onDownloadSelected={handleDownloadSelected}
                onRegenerate={setRegenTargetClip}
                onToggleSelect={toggleClipSelected}
                onDelete={handleDelete}
                onCopyLink={handleCopyLink}
              />
            }
          />
          <Route
            path="/clips"
            element={
              <Clips
                clips={clips}
                selectedClipIds={selectedClipIds}
                downloadedClipIds={downloadedClipIds}
                isGenerating={isGenerating}
                isLoading={isLoadingInitial}
                loadError={loadError}
                onRefresh={refreshClips}
                onPreview={setPreviewClip}
                onDownload={handleDownload}
                onDownloadSelected={handleDownloadSelected}
                onClearSelection={clearSelectedClips}
                onRegenerate={setRegenTargetClip}
                onToggleSelect={toggleClipSelected}
                onDelete={handleDelete}
                onCopyLink={handleCopyLink}
              />
            }
          />
          <Route
            path="/settings"
            element={
              <Settings
                settings={settings}
                onUpdateSettings={updateSettings}
                onResetSettings={resetSettings}
                onNotify={showToast}
              />
            }
          />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>

      <VideoPreview
        clip={previewClip}
        onClose={() => setPreviewClip(null)}
        onDownload={handleDownload}
        onRegenerate={setRegenTargetClip}
      />

      <RegenerateModal
        clip={regenTargetClip}
        isSubmitting={isGenerating}
        onClose={() => setRegenTargetClip(null)}
        onConfirm={handleRegenerateConfirm}
      />

      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <ClipForgeWorkspace />
    </BrowserRouter>
  );
}
