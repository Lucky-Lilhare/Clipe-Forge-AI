import React from 'react';
import { CAPTION_LANGUAGE_OPTIONS } from '../../utils/captionLanguages';
import './ClipSettings.css';

const DURATION_OPTIONS = [
  { value: 30, label: '30 sec' },
  { value: 45, label: '45 sec' },
  { value: 60, label: '60 sec' },
];

const CLIP_COUNT_OPTIONS = [1, 2, 3, 5, 10, 12, 15];

const ASPECT_OPTIONS = [
  { value: '9:16', label: '9:16 — Shorts/Reels', shortLabel: '9:16' },
  { value: '16:9', label: '16:9 — YouTube', shortLabel: '16:9' },
  { value: '1:1', label: '1:1 — Square', shortLabel: '1:1' },
];

export function ClipSettings({
  duration,
  onDurationChange,
  clipCount = 1,
  onClipCountChange,
  aspectRatio,
  onAspectRatioChange,
  autoCaptions,
  onAutoCaptionsChange,
  captionLanguage = 'en',
  onCaptionLanguageChange,
  aiBestMoments,
  onAiBestMomentsChange,
  disabled = false,
}) {
  const languageDisabled = disabled || !autoCaptions;

  return (
    <div className="clip-settings-grid">
      {/* Clip Duration & Number of Clips */}
      <div className="setting-block">
        <span className="setting-title">Clip Duration</span>
        <div className="segmented-control" role="radiogroup" aria-label="Clip Duration">
          {DURATION_OPTIONS.map((opt) => {
            const active = duration === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={disabled}
                onClick={() => onDurationChange(opt.value)}
                className={`segment-btn ${active ? 'segment-btn--active' : ''}`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>

        <span className="setting-title">Number of Clips</span>
        <div
          className="segmented-control segmented-control--seven"
          role="radiogroup"
          aria-label="Number of Clips"
        >
          {CLIP_COUNT_OPTIONS.map((count) => {
            const active = clipCount === count;
            return (
              <button
                key={count}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={disabled}
                onClick={() => onClipCountChange && onClipCountChange(count)}
                className={`segment-btn ${active ? 'segment-btn--active' : ''}`}
              >
                {count}
              </button>
            );
          })}
        </div>
      </div>

      {/* Aspect Ratio */}
      <div className="setting-block">
        <span className="setting-title">Aspect Ratio</span>
        <div className="aspect-control" role="radiogroup" aria-label="Aspect Ratio">
          {ASPECT_OPTIONS.map((opt) => {
            const active = aspectRatio === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={disabled}
                onClick={() => onAspectRatioChange(opt.value)}
                className={`aspect-btn ${active ? 'aspect-btn--active' : ''}`}
              >
                <span className={`ratio-glyph ratio-glyph--${opt.value.replace(':', '-')}`} />
                <span className="aspect-label">{opt.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Toggles & Caption Language */}
      <div className="setting-block setting-block--toggles">
        <label className="toggle-row">
          <div className="toggle-copy">
            <span className="toggle-label">Auto Captions</span>
            <span className="toggle-hint">Burn animated captions automatically</span>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={autoCaptions}
            disabled={disabled}
            onClick={() => onAutoCaptionsChange(!autoCaptions)}
            className={`switch-pill ${autoCaptions ? 'switch-pill--on' : ''}`}
          >
            <span className="switch-thumb" />
          </button>
        </label>

        <div
          className={`caption-lang-block ${languageDisabled ? 'caption-lang-block--disabled' : ''
            }`}
        >
          <div className="caption-lang-head">
            <span className="setting-title">Caption Language</span>
            {!autoCaptions && (
              <span className="caption-lang-muted-note">Enable Auto Captions</span>
            )}
          </div>
          <div
            className="segmented-control segmented-control--two"
            role="radiogroup"
            aria-label="Caption Language"
            aria-disabled={languageDisabled}
          >
            {CAPTION_LANGUAGE_OPTIONS.map((opt) => {
              const active = captionLanguage === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={languageDisabled}
                  onClick={() =>
                    onCaptionLanguageChange && onCaptionLanguageChange(opt.value)
                  }
                  className={`segment-btn ${active && autoCaptions ? 'segment-btn--active' : ''
                    }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        <label className="toggle-row">
          <div className="toggle-copy">
            <span className="toggle-label">AI Select Best Moments</span>
            <span className="toggle-hint">Rank viral hooks &amp; key takeaways</span>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={aiBestMoments}
            disabled={disabled}
            onClick={() => onAiBestMomentsChange(!aiBestMoments)}
            className={`switch-pill ${aiBestMoments ? 'switch-pill--on' : ''}`}
          >
            <span className="switch-thumb" />
          </button>
        </label>
      </div>
    </div>
  );
}
