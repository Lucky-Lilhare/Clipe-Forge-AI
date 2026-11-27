import React, { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { Hero } from '../../components/Hero/Hero';
import { YouTubeInput } from '../../components/YouTubeInput/YouTubeInput';
import { ClipSettings } from '../../components/ClipSettings/ClipSettings';
import { LoadingState } from '../../components/LoadingState/LoadingState';
import { ClipCard } from '../../components/ClipCard/ClipCard';
import { DownloadIcon } from '../../components/Icons/Icons';
import './Dashboard.css';

export function Dashboard({
  clips,
  selectedClipIds,
  downloadedClipIds,
  isGenerating,
  isCancelling = false,
  generationJob,
  settings,
  onGenerate,
  onCancelGeneration,
  onPreview,
  onDownload,
  onDownloadSelected,
  onRegenerate,
  onToggleSelect,
  onDelete,
  onCopyLink,
}) {
  const [sourceMode, setSourceMode] = useState('url');
  const [url, setUrl] = useState('');
  const [selectedFile, setSelectedFile] = useState(null);
  const [duration, setDuration] = useState(settings.defaultDuration);
  const [clipCount, setClipCount] = useState(1);
  const [aspectRatio, setAspectRatio] = useState(settings.defaultAspectRatio);
  const [autoCaptions, setAutoCaptions] = useState(settings.autoCaptions);
  const [captionLanguage, setCaptionLanguage] = useState(settings.captionLanguage || 'en');
  const [aiBestMoments, setAiBestMoments] = useState(settings.aiMomentDetection);

  // Sync defaults if user updates them in Settings
  useEffect(() => {
    setDuration(settings.defaultDuration);
    setAspectRatio(settings.defaultAspectRatio);
    setAutoCaptions(settings.autoCaptions);
    setCaptionLanguage(settings.captionLanguage || 'en');
    setAiBestMoments(settings.aiMomentDetection);
  }, [
    settings.defaultDuration,
    settings.defaultAspectRatio,
    settings.autoCaptions,
    settings.captionLanguage,
    settings.aiMomentDetection,
  ]);

  const handleGenerate = async (sourcePayload) => {
    await onGenerate({
      sourceMode: sourcePayload.sourceMode,
      url: sourcePayload.url || '',
      file: sourcePayload.file || null,
      clipCount,
      duration,
      aspectRatio,
      autoCaptions,
      captionLanguage: autoCaptions ? captionLanguage : null,
      aiBestMoments,
    });
  };

  return (
    <div className="dashboard-page">
      <Hero />

      <YouTubeInput
        sourceMode={sourceMode}
        onSourceModeChange={setSourceMode}
        url={url}
        onUrlChange={setUrl}
        selectedFile={selectedFile}
        onFileChange={setSelectedFile}
        onGenerate={handleGenerate}
        isGenerating={isGenerating}
        clipCount={clipCount}
      >
        <ClipSettings
          duration={duration}
          onDurationChange={setDuration}
          clipCount={clipCount}
          onClipCountChange={setClipCount}
          aspectRatio={aspectRatio}
          onAspectRatioChange={setAspectRatio}
          autoCaptions={autoCaptions}
          onAutoCaptionsChange={setAutoCaptions}
          captionLanguage={captionLanguage}
          onCaptionLanguageChange={setCaptionLanguage}
          aiBestMoments={aiBestMoments}
          onAiBestMomentsChange={setAiBestMoments}
          disabled={isGenerating}
        />
      </YouTubeInput>

      {isGenerating && (
        <LoadingState
          aspectRatio={aspectRatio}
          duration={duration}
          clipCount={clipCount}
          job={generationJob}
          onCancel={onCancelGeneration}
          isCancelling={isCancelling}
        />
      )}

      <section className="generated-section" aria-labelledby="generated-shorts-heading">
        <div className="generated-header">
          <div>
            <h2 id="generated-shorts-heading" className="generated-heading">
              Your Generated Shorts
            </h2>
            <p className="generated-subheading">
              Temporary AI-extracted highlights ready to preview or download (auto-deleted after download or expiry)
            </p>
          </div>
          <div className="generated-header-actions">
            {selectedClipIds?.size > 0 && onDownloadSelected && (
              <button
                type="button"
                className="generated-batch-download"
                onClick={onDownloadSelected}
              >
                <DownloadIcon size={14} />
                <span>Download Selected ({selectedClipIds.size})</span>
              </button>
            )}
            <Link to="/clips" className="generated-view-all">
              View all in My Clips ({clips.length})
            </Link>
          </div>
        </div>

        {clips.length === 0 ? (
          <div className="generated-empty">
            <p>No clips yet. Paste a YouTube link above to generate demo Shorts.</p>
          </div>
        ) : (
          <div className="clips-grid">
            {clips.map((clip) => (
              <ClipCard
                key={clip.id}
                clip={clip}
                isSelected={Boolean(selectedClipIds?.has(clip.id))}
                isDownloaded={Boolean(downloadedClipIds?.has(clip.id))}
                onToggleSelect={onToggleSelect}
                onPreview={onPreview}
                onDownload={onDownload}
                onRegenerate={onRegenerate}
                onDelete={onDelete}
                onCopyLink={onCopyLink}
                disableActions={isGenerating}
              />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
