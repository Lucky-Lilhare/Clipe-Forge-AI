import React, { useState, useEffect, useRef } from 'react';
import {
  PlayIcon,
  PauseIcon,
  CloseIcon,
  DownloadIcon,
  CaptionsIcon,
  ClockIcon,
  RotateCcwIcon,
  Volume2Icon,
  VolumeXIcon,
  MaximizeIcon,
  RefreshCwIcon,
} from '../Icons/Icons';
import { formatSeconds } from '../../utils/formatters';
import { getClipCaptionLabel } from '../../utils/captionLanguages';
import { resolveClipVideoUrl } from '../../services/api';
import './VideoPreview.css';

export function VideoPreview({ clip, onClose, onDownload, onRegenerate }) {
  const [isPlaying, setIsPlaying] = useState(true);
  const [isMuted, setIsMuted] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [videoDuration, setVideoDuration] = useState(clip?.duration || 30);
  const [videoError, setVideoError] = useState(false);
  const videoRef = useRef(null);
  const stageFrameRef = useRef(null);

  const hasVideoStream = Boolean(clip?.videoUrl) && !videoError;
  const resolvedVideoUrl = resolveClipVideoUrl(clip?.videoUrl);
  const duration = hasVideoStream ? videoDuration : clip?.duration || 30;

  // Reset playback state whenever a new clip opens
  useEffect(() => {
    setCurrentTime(0);
    setIsPlaying(true);
    setIsMuted(false);
    setVideoDuration(clip?.duration || 30);
    setVideoError(false);
  }, [clip?.id, clip?.duration]);

  // Sync play/pause & mute with real <video> element when available
  useEffect(() => {
    const videoEl = videoRef.current;
    if (!hasVideoStream || !videoEl) return;

    videoEl.muted = isMuted;
    if (isPlaying) {
      videoEl.play().catch(() => {
        setIsPlaying(false);
      });
    } else {
      videoEl.pause();
    }
  }, [isPlaying, isMuted, hasVideoStream, resolvedVideoUrl]);

  // Simulated local playback timer when viewing mock clips without videoUrl
  useEffect(() => {
    if (!clip || !isPlaying || hasVideoStream) return undefined;
    const interval = setInterval(() => {
      setCurrentTime((prev) => {
        if (prev + 0.25 >= duration) {
          return 0;
        }
        return prev + 0.25;
      });
    }, 250);
    return () => clearInterval(interval);
  }, [clip, isPlaying, duration, hasVideoStream]);

  // Close on Escape
  useEffect(() => {
    if (!clip) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [clip, onClose]);

  if (!clip) return null;

  const progressPct = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;
  const captionsEnabled = clip?.captions ?? clip?.autoCaptions;
  const previewCaptions = clip?.captionSegments?.length
    ? clip.captionSegments
    : clip?.sampleCaptions || [];
  const activeCaption =
    previewCaptions.find(
      (c) => currentTime >= c.start && currentTime <= c.end
    )?.text || previewCaptions[0]?.text;
  const showHtmlCaptionOverlay =
    Boolean(captionsEnabled && activeCaption) &&
    !(hasVideoStream && clip?.captionRendered);

  const highlightScoreDisplay =
    typeof clip.highlightScore === 'number'
      ? Math.round(clip.highlightScore * 100)
      : clip.viralityScore || null;

  const handleScrub = (e) => {
    const value = Number(e.target.value);
    setCurrentTime(value);
    if (hasVideoStream && videoRef.current) {
      videoRef.current.currentTime = value;
    }
  };

  const handleRestart = () => {
    setCurrentTime(0);
    if (hasVideoStream && videoRef.current) {
      videoRef.current.currentTime = 0;
    }
    setIsPlaying(true);
  };

  const handleToggleFullscreen = () => {
    if (!stageFrameRef.current) return;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else if (stageFrameRef.current.requestFullscreen) {
      stageFrameRef.current.requestFullscreen().catch(() => {});
    }
  };

  return (
    <div
      className="preview-backdrop"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="preview-modal-title"
    >
      <div className="preview-modal" onClick={(e) => e.stopPropagation()}>
        <div className="preview-modal-header">
          <div className="preview-header-info">
            <h2 id="preview-modal-title" className="preview-title">
              {clip.title}
            </h2>
            <div className="preview-meta-pills">
              <span className="preview-pill">
                <ClockIcon size={13} />
                {Math.round(duration)} sec
              </span>
              <span className="preview-pill">
                {clip.aspectRatio || '9:16'}
              </span>
              <span className="preview-pill">
                <CaptionsIcon size={13} />
                {getClipCaptionLabel(clip)}
              </span>
              {highlightScoreDisplay !== null && (
                <span className="preview-pill">Score {highlightScoreDisplay}</span>
              )}
              {clip.highlightConfidenceLabel && (
                <span className="preview-pill">
                  {clip.highlightConfidenceLabel} conf
                </span>
              )}
            </div>
            {clip.highlightReason && (
              <p className="preview-reason-line" title={clip.highlightReason}>
                {clip.highlightReason}
              </p>
            )}
          </div>

          <button
            type="button"
            className="preview-close-btn"
            onClick={onClose}
            aria-label="Close preview"
          >
            <CloseIcon size={18} />
          </button>
        </div>

        {/* Vertical 9:16 Player Stage */}
        <div className="preview-stage">
          <div
            ref={stageFrameRef}
            className="preview-vertical-frame"
            style={{ background: clip.themeGradient }}
          >
            {hasVideoStream && (
              <video
                ref={videoRef}
                src={resolvedVideoUrl}
                muted={isMuted}
                className="preview-video-element"
                playsInline
                loop
                preload="metadata"
                onClick={() => setIsPlaying((prev) => !prev)}
                onLoadedMetadata={(e) => {
                  const realDur = e.currentTarget.duration;
                  if (Number.isFinite(realDur) && realDur > 0) {
                    setVideoDuration(realDur);
                  }
                }}
                onTimeUpdate={(e) => {
                  setCurrentTime(e.currentTarget.currentTime);
                }}
                onError={() => {
                  setVideoError(true);
                }}
              />
            )}

            <div className="preview-frame-topbar">
              <span className="preview-live-badge">
                {hasVideoStream ? 'RENDERED MP4' : '9:16 SHORTS PREVIEW'}
              </span>
              <span className="preview-timer-badge">
                {formatSeconds(currentTime)} / {formatSeconds(duration)}
              </span>
            </div>

            {!hasVideoStream && (
              <div
                className="preview-visual-center"
                onClick={() => setIsPlaying((prev) => !prev)}
              >
                <div className={`preview-waveform ${isPlaying ? 'preview-waveform--active' : ''}`}>
                  <span />
                  <span />
                  <span />
                  <span />
                  <span />
                  <span />
                  <span />
                </div>

                <button
                  type="button"
                  className="preview-center-play"
                  aria-label={isPlaying ? 'Pause clip' : 'Play clip'}
                >
                  {isPlaying ? <PauseIcon size={24} /> : <PlayIcon size={24} />}
                </button>

                <p className="preview-placeholder-note">
                  {videoError
                    ? 'Stream unavailable — showing local preview fallback'
                    : 'Local Demo Player • Generate a new clip to preview rendered MP4'}
                </p>
              </div>
            )}

            {/* Simulated Auto-Captions (hidden when captions are already burned into the MP4) */}
            <div className="preview-caption-zone">
              {showHtmlCaptionOverlay && (
                <div className="preview-caption-box">{activeCaption}</div>
              )}
            </div>
          </div>
        </div>

        {/* Transport & Scrubber Controls */}
        <div className="preview-controls">
          <button
            type="button"
            className="preview-play-btn"
            onClick={() => setIsPlaying((prev) => !prev)}
            aria-label={isPlaying ? 'Pause' : 'Play'}
          >
            {isPlaying ? <PauseIcon size={16} /> : <PlayIcon size={16} />}
            <span>{isPlaying ? 'Pause' : 'Play'}</span>
          </button>

          <button
            type="button"
            className="preview-icon-btn"
            onClick={handleRestart}
            aria-label="Restart clip"
            title="Restart clip"
          >
            <RotateCcwIcon size={15} />
          </button>

          <button
            type="button"
            className="preview-icon-btn"
            onClick={() => setIsMuted((prev) => !prev)}
            aria-label={isMuted ? 'Unmute audio' : 'Mute audio'}
            title={isMuted ? 'Unmute audio' : 'Mute audio'}
          >
            {isMuted ? <VolumeXIcon size={15} /> : <Volume2Icon size={15} />}
          </button>

          <div className="preview-scrubber-wrap">
            <input
              type="range"
              min={0}
              max={duration}
              step={0.25}
              value={currentTime}
              onChange={handleScrub}
              className="preview-scrubber"
              aria-label="Seek clip timeline"
              style={{ '--progress': `${progressPct}%` }}
            />
          </div>

          <button
            type="button"
            className="preview-icon-btn"
            onClick={handleToggleFullscreen}
            aria-label="Toggle fullscreen"
            title="Toggle fullscreen"
          >
            <MaximizeIcon size={15} />
          </button>

          {onRegenerate && (
            <button
              type="button"
              className="preview-icon-btn"
              onClick={() => {
                onClose();
                onRegenerate(clip);
              }}
              aria-label="Regenerate clip"
              title="Regenerate clip"
            >
              <RefreshCwIcon size={15} />
            </button>
          )}

          <button
            type="button"
            className="preview-download-btn"
            onClick={() => onDownload(clip)}
          >
            <DownloadIcon size={15} />
            <span>Download</span>
          </button>
        </div>
      </div>
    </div>
  );
}
