import React, { useState, useRef, useEffect } from 'react';
import {
  PlayIcon,
  DownloadIcon,
  MoreVerticalIcon,
  CaptionsIcon,
  ClockIcon,
  TrashIcon,
  LinkIcon,
  CheckIcon,
  RefreshCwIcon,
} from '../Icons/Icons';
import { getClipCaptionLabel } from '../../utils/captionLanguages';
import { formatRelativeDate } from '../../utils/formatters';
import './ClipCard.css';

export function ClipCard({
  clip,
  onPreview,
  onDownload,
  onDelete,
  onRegenerate,
  isSelected = false,
  isDownloaded = false,
  onToggleSelect,
  showDeleteButton = false,
  onCopyLink,
  disableActions = false,
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef(null);

  useEffect(() => {
    if (!menuOpen) return;
    const handleOutside = (e) => {
      if (menuRef.current && !menuRef.current.contains(e.target)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [menuOpen]);

  const firstCaption =
    clip.sampleCaptions?.[0]?.text || 'High-engagement highlight ready for export';

  const statusClass = (clip.status || 'Ready').toLowerCase();

  const captionsEnabled = clip.captions ?? clip.autoCaptions;
  const captionLabel = getClipCaptionLabel(clip);
  const isAiSelected =
    clip.selectionMode === 'ai' ||
    (clip.selectionMode !== 'manual' && Boolean(clip.aiBestMoments));

  const reviewLabel = isDownloaded
    ? 'Downloaded'
    : isSelected
      ? 'Selected'
      : clip.status === 'Ready'
        ? 'Ready for review'
        : 'Generated';

  const reviewClass = isDownloaded
    ? 'downloaded'
    : isSelected
      ? 'selected'
      : 'ready';

  const confidenceLabel =
    clip.highlightConfidenceLabel ||
    (typeof clip.highlightConfidence === 'number'
      ? clip.highlightConfidence >= 0.72
        ? 'high'
        : clip.highlightConfidence >= 0.48
          ? 'medium'
          : 'low'
      : null);

  const highlightScoreDisplay =
    typeof clip.highlightScore === 'number'
      ? Math.round(clip.highlightScore * 100)
      : clip.viralityScore || null;

  const isBatchClip = (clip.totalClipsInBatch || 1) > 1;
  const createdLabel = clip.createdAt ? formatRelativeDate(clip.createdAt) : null;

  return (
    <article className={`clip-card ${isSelected ? 'clip-card--selected' : ''}`}>
      {/* Thumbnail Placeholder */}
      <div
        className="clip-thumb"
        style={{ background: clip.themeGradient }}
        onClick={() => onPreview(clip)}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onPreview(clip);
          }
        }}
        aria-label={`Preview ${clip.title}`}
      >
        <div className="clip-thumb-top">
          <div className="clip-thumb-badges-left">
            <span className="clip-ratio-badge">{clip.aspectRatio || '9:16'}</span>
            {isBatchClip && (
              <span className="clip-batch-badge">
                Clip {clip.clipIndex || 1} of {clip.totalClipsInBatch}
              </span>
            )}
            {clip.parentClipId && (
              <span className="clip-regen-badge">Regenerated</span>
            )}
          </div>
          <div className="clip-thumb-badges-right">
            {highlightScoreDisplay !== null && (
              <span className="clip-score-badge">Score {highlightScoreDisplay}</span>
            )}
            {onToggleSelect && (
              <button
                type="button"
                className={`clip-select-toggle ${isSelected ? 'clip-select-toggle--active' : ''}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleSelect(clip.id);
                }}
                aria-pressed={isSelected}
                aria-label={isSelected ? `Deselect ${clip.title}` : `Select ${clip.title}`}
                title={isSelected ? 'Selected for download' : 'Select clip for review'}
              >
                {isSelected && <CheckIcon size={12} />}
              </button>
            )}
          </div>
        </div>

        {/* Center studio frame / play CTA */}
        <div className="clip-thumb-center">
          <div className="clip-play-circle" aria-hidden="true">
            <PlayIcon size={20} />
          </div>
        </div>

        {/* Simulated waveform + caption preview inside thumbnail */}
        <div className="clip-thumb-bottom">
          {captionsEnabled && (
            <div className="clip-thumb-caption-pill">"{firstCaption}"</div>
          )}
          <div className="clip-thumb-meta-bar">
            <span className="clip-timestamp">{clip.timestampRange || '00:00 – 00:30'}</span>
            <span className="clip-duration-pill">
              <ClockIcon size={12} />
              {clip.duration}s
            </span>
          </div>
        </div>
      </div>

      {/* Card Body */}
      <div className="clip-body">
        <div className="clip-header-row">
          <h3 className="clip-title" title={clip.title}>
            {clip.title}
          </h3>
          <span className={`clip-status-pill clip-status-pill--${statusClass}`}>
            {clip.status || 'Ready'}
          </span>
        </div>

        <div className="clip-source-row">
          <p className="clip-source" title={clip.sourceTitle}>
            From: {clip.sourceTitle || 'Source Video'}
          </p>
          {createdLabel && <span className="clip-date">{createdLabel}</span>}
        </div>

        {clip.highlightReason && (
          <p className="clip-reason" title={clip.highlightReason}>
            {clip.highlightReason}
          </p>
        )}

        <div className="clip-badges-row">
          <span className="clip-meta-chip">
            <ClockIcon size={13} />
            {clip.duration} sec
          </span>
          <span
            className={`clip-meta-chip ${
              captionsEnabled ? 'clip-meta-chip--captions-on' : 'clip-meta-chip--captions-off'
            }`}
          >
            <CaptionsIcon size={13} />
            {captionLabel}
          </span>
          <span
            className={`clip-meta-chip ${
              isAiSelected ? 'clip-meta-chip--ai' : ''
            }`}
          >
            {isAiSelected
              ? confidenceLabel
                ? `AI • ${confidenceLabel} conf`
                : 'AI Selected'
              : 'Manual'}
          </span>
          <span className={`clip-meta-chip clip-meta-chip--review-${reviewClass}`}>
            {reviewLabel}
          </span>
        </div>

        <div className="clip-actions-row">
          <button
            type="button"
            className="clip-btn clip-btn--primary"
            onClick={() => onPreview(clip)}
          >
            <PlayIcon size={14} />
            <span>Preview</span>
          </button>

          <button
            type="button"
            className="clip-btn clip-btn--secondary"
            onClick={() => onDownload(clip)}
          >
            <DownloadIcon size={14} />
            <span>Download</span>
          </button>

          {onRegenerate && (
            <button
              type="button"
              className="clip-btn clip-btn--icon"
              disabled={disableActions}
              onClick={() => onRegenerate(clip)}
              aria-label={`Regenerate ${clip.title}`}
              title="Regenerate clip with new settings"
            >
              <RefreshCwIcon size={14} />
            </button>
          )}

          {showDeleteButton && onDelete && (
            <button
              type="button"
              className="clip-btn clip-btn--danger-icon"
              disabled={disableActions}
              onClick={() => onDelete(clip)}
              aria-label={`Delete ${clip.title}`}
              title="Delete clip"
            >
              <TrashIcon size={15} />
            </button>
          )}

          <div className="clip-more-wrap" ref={menuRef}>
            <button
              type="button"
              className="clip-btn clip-btn--icon"
              onClick={() => setMenuOpen((prev) => !prev)}
              aria-expanded={menuOpen}
              aria-label="More options"
              title="More options"
            >
              <MoreVerticalIcon size={15} />
            </button>

            {menuOpen && (
              <div className="clip-more-menu" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  className="clip-menu-item"
                  onClick={() => {
                    setMenuOpen(false);
                    onPreview(clip);
                  }}
                >
                  <PlayIcon size={14} />
                  <span>Open Preview</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="clip-menu-item"
                  onClick={() => {
                    setMenuOpen(false);
                    onDownload(clip);
                  }}
                >
                  <DownloadIcon size={14} />
                  <span>Download MP4</span>
                </button>
                {onRegenerate && (
                  <button
                    type="button"
                    role="menuitem"
                    className="clip-menu-item"
                    disabled={disableActions}
                    onClick={() => {
                      setMenuOpen(false);
                      onRegenerate(clip);
                    }}
                  >
                    <RefreshCwIcon size={14} />
                    <span>Regenerate Clip</span>
                  </button>
                )}
                {onToggleSelect && (
                  <button
                    type="button"
                    role="menuitem"
                    className="clip-menu-item"
                    onClick={() => {
                      setMenuOpen(false);
                      onToggleSelect(clip.id);
                    }}
                  >
                    <CheckIcon size={14} />
                    <span>{isSelected ? 'Deselect Clip' : 'Select for Download'}</span>
                  </button>
                )}
                {onCopyLink && clip.sourceUrl && (
                  <button
                    type="button"
                    role="menuitem"
                    className="clip-menu-item"
                    onClick={() => {
                      setMenuOpen(false);
                      onCopyLink(clip);
                    }}
                  >
                    <LinkIcon size={14} />
                    <span>Copy Source URL</span>
                  </button>
                )}
                {onDelete && (
                  <button
                    type="button"
                    role="menuitem"
                    className="clip-menu-item clip-menu-item--danger"
                    onClick={() => {
                      setMenuOpen(false);
                      onDelete(clip);
                    }}
                  >
                    <TrashIcon size={14} />
                    <span>Delete Clip</span>
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </article>
  );
}
