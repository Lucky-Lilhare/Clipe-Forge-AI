import React, { useState, useEffect } from 'react';
import { CloseIcon, RefreshCwIcon } from '../Icons/Icons';
import { CAPTION_LANGUAGE_OPTIONS } from '../../utils/captionLanguages';
import './RegenerateModal.css';

const DURATION_OPTIONS = [
  { value: 30, label: '30 sec' },
  { value: 45, label: '45 sec' },
  { value: 60, label: '60 sec' },
];

export function RegenerateModal({
  clip,
  isSubmitting = false,
  onClose,
  onConfirm,
}) {
  const [duration, setDuration] = useState(clip?.duration || 30);
  const [autoCaptions, setAutoCaptions] = useState(
    Boolean(clip?.captions ?? clip?.autoCaptions ?? true)
  );
  const [captionLanguage, setCaptionLanguage] = useState(
    clip?.captionLanguage || 'en'
  );

  useEffect(() => {
    if (!clip) return;
    setDuration([30, 45, 60].includes(clip.duration) ? clip.duration : 30);
    setAutoCaptions(Boolean(clip.captions ?? clip.autoCaptions ?? true));
    setCaptionLanguage(clip.captionLanguage || 'en');
  }, [clip]);

  useEffect(() => {
    if (!clip) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && !isSubmitting) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [clip, isSubmitting, onClose]);

  if (!clip) return null;

  const handleSubmit = async (e) => {
    e.preventDefault();
    await onConfirm(clip.id, {
      duration,
      autoCaptions,
      captionLanguage: autoCaptions ? captionLanguage : null,
    });
  };

  return (
    <div
      className="regen-backdrop"
      onClick={() => !isSubmitting && onClose()}
      role="dialog"
      aria-modal="true"
      aria-labelledby="regen-modal-title"
    >
      <div className="regen-modal" onClick={(e) => e.stopPropagation()}>
        <div className="regen-modal-header">
          <div>
            <h2 id="regen-modal-title" className="regen-modal-title">
              Regenerate Clip
            </h2>
            <p className="regen-modal-subtitle">
              Creates a new version of &ldquo;{clip.title}&rdquo; while keeping the original intact.
            </p>
          </div>
          <button
            type="button"
            className="regen-close-btn"
            onClick={onClose}
            disabled={isSubmitting}
            aria-label="Close regenerate options"
          >
            <CloseIcon size={18} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="regen-form">
          <div className="regen-field">
            <span className="regen-label">Clip Duration</span>
            <div className="segmented-control" role="radiogroup" aria-label="Clip Duration">
              {DURATION_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={duration === opt.value}
                  disabled={isSubmitting}
                  onClick={() => setDuration(opt.value)}
                  className={`segment-btn ${duration === opt.value ? 'segment-btn--active' : ''}`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <label className="toggle-row">
            <div className="toggle-copy">
              <span className="toggle-label">Auto Captions</span>
              <span className="toggle-hint">Burn subtitles directly onto the video</span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={autoCaptions}
              disabled={isSubmitting}
              onClick={() => setAutoCaptions((prev) => !prev)}
              className={`switch-pill ${autoCaptions ? 'switch-pill--on' : ''}`}
            >
              <span className="switch-thumb" />
            </button>
          </label>

          <div
            className={`regen-field ${!autoCaptions ? 'regen-field--disabled' : ''}`}
          >
            <span className="regen-label">Caption Language</span>
            <div className="segmented-control" role="radiogroup" aria-label="Caption Language">
              {CAPTION_LANGUAGE_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={captionLanguage === opt.value}
                  disabled={isSubmitting || !autoCaptions}
                  onClick={() => setCaptionLanguage(opt.value)}
                  className={`segment-btn ${
                    captionLanguage === opt.value && autoCaptions
                      ? 'segment-btn--active'
                      : ''
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="regen-actions">
            <button
              type="button"
              className="regen-cancel-btn"
              onClick={onClose}
              disabled={isSubmitting}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="regen-submit-btn"
              disabled={isSubmitting}
            >
              <RefreshCwIcon size={15} />
              <span>{isSubmitting ? 'Starting...' : 'Regenerate Clip'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
