import React from 'react';
import { SparklesIcon, CheckIcon } from '../Icons/Icons';
import './LoadingState.css';

const STAGE_LABELS = {
  uploading: 'Uploading your video...',
  queued: 'Your video is queued...',
  resolving_source: 'Preparing your video...',
  probing_video: 'Inspecting video metadata...',
  extracting_audio: 'Extracting speech audio...',
  detecting_speech: 'Scanning speech regions across timeline...',
  transcribing: 'Transcribing speech with Whisper...',
  selecting_highlight: 'Finding highlights across video...',
  selecting_highlights: 'Ranking top highlights across timeline...',
  extracting_clip: 'Rendering vertical short...',
  generating_captions: 'Formatting timed captions...',
  burning_captions: 'Rendering clip & burning captions...',
  finalizing: 'Finalizing and saving clip...',
  completed: 'Your shorts are ready!',
  cancelled: 'Clip generation cancelled.',
};

const MILESTONE_STEPS = [
  { key: 'prepare', label: 'Preparing & extracting audio', minProgress: 0, doneAt: 28 },
  { key: 'analyze', label: 'Detecting speech, transcribing & ranking', minProgress: 28, doneAt: 65 },
  { key: 'render', label: 'Generating clips & burning captions', minProgress: 65, doneAt: 100 },
];

export function LoadingState({
  aspectRatio = '9:16',
  duration = 30,
  clipCount = 1,
  job = null,
  onCancel = null,
  isCancelling = false,
}) {
  const progress = Math.min(100, Math.max(0, Number(job?.progress) || 0));
  const stage = job?.stage || 'queued';
  const requestedCount = job?.requestedClipCount || clipCount || 1;
  const completedCount = job?.completedClipCount || 0;
  const failedCount = job?.failedClipCount || 0;

  const stageMessage =
    (stage.startsWith('processing_clip_') ? job?.message : null) ||
    STAGE_LABELS[stage] ||
    job?.message ||
    'Processing your video...';

  const heading = job?.parentClipId
    ? 'Regenerating selected clip...'
    : requestedCount > 1
      ? `Generating up to ${requestedCount} shorts...`
      : 'Generating your short...';

  const batchProgressText =
    requestedCount > 1
      ? ` • ${completedCount}/${requestedCount} completed${
          failedCount > 0 ? ` (${failedCount} failed)` : ''
        }`
      : '';

  return (
    <section className="loading-panel" aria-live="polite" aria-label="Generating Shorts">
      <div className="loading-header">
        <div className="loading-spinner-ring" aria-hidden="true">
          <SparklesIcon size={18} />
        </div>
        <div className="loading-header-copy">
          <div className="loading-title-row">
            <h3 className="loading-title">{heading}</h3>
            <div className="loading-header-right">
              <span className="loading-percent-pill">{progress}%</span>
              {job?.jobId && onCancel && (
                <button
                  type="button"
                  className="loading-cancel-btn"
                  onClick={() => onCancel(job.jobId)}
                  disabled={isCancelling}
                >
                  {isCancelling ? 'Cancelling...' : 'Cancel'}
                </button>
              )}
            </div>
          </div>
          <p className="loading-subtitle">
            {stageMessage} • {aspectRatio} • Target {duration} sec{batchProgressText}
          </p>
        </div>
      </div>

      <div
        className="loading-progress-track"
        role="progressbar"
        aria-valuenow={progress}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div
          className="loading-progress-fill"
          style={{ width: `${Math.max(4, progress)}%` }}
        />
      </div>

      <div className="loading-steps">
        {MILESTONE_STEPS.map((milestone, idx) => {
          const isDone = progress >= milestone.doneAt;
          const isCurrent =
            !isDone && progress >= milestone.minProgress;
          return (
            <div
              key={milestone.key}
              className={`loading-step ${isDone ? 'loading-step--done' : ''} ${
                isCurrent ? 'loading-step--active' : ''
              }`}
            >
              <span className="loading-step-dot">
                {isDone ? <CheckIcon size={12} /> : idx + 1}
              </span>
              <span className="loading-step-label">{milestone.label}</span>
            </div>
          );
        })}
      </div>

      <div className="loading-skeleton-grid">
        {[0, 1, 2].map((item) => (
          <div key={item} className="skeleton-card">
            <div className="skeleton-thumb shimmer" />
            <div className="skeleton-body">
              <div className="skeleton-line skeleton-line--lg shimmer" />
              <div className="skeleton-line skeleton-line--sm shimmer" />
              <div className="skeleton-actions shimmer" />
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
