import React from 'react';
import { CAPTION_LANGUAGE_OPTIONS } from '../../utils/captionLanguages';
import './Settings.css';

const DURATION_CHOICES = [30, 45, 60];
const ASPECT_CHOICES = [
  { value: '9:16', label: '9:16 — Shorts/Reels' },
  { value: '16:9', label: '16:9 — YouTube' },
  { value: '1:1', label: '1:1 — Square' },
];
const THEME_CHOICES = [
  { value: 'obsidian', label: 'Obsidian Violet', swatch: '#7c5cff' },
  { value: 'midnight', label: 'Midnight Cyan', swatch: '#3b82f6' },
  { value: 'cinema', label: 'Cinema Rose', swatch: '#ec4899' },
];

export function Settings({
  settings,
  onUpdateSettings,
  onResetSettings,
  onNotify,
}) {
  const handleSave = (e) => {
    e.preventDefault();
    onNotify('Preferences updated for this browser session.', 'success');
  };

  const handleReset = () => {
    onResetSettings();
    onNotify('Settings restored to defaults.', 'info');
  };

  return (
    <div className="settings-page">
      <div className="settings-header">
        <h1 className="settings-title">Settings</h1>
        <p className="settings-subtitle">
          Configure your default Shorts generation parameters and studio theme. No account needed.
        </p>
      </div>

      <form className="settings-stack" onSubmit={handleSave}>
        {/* Generation Defaults */}
        <section className="settings-card">
          <div className="settings-card-head">
            <h2>Clip Generation Defaults</h2>
          </div>

          <div className="settings-row">
            <div className="settings-row-info">
              <h3>Default Clip Duration</h3>
              <p>Pre-selected target length when opening the dashboard.</p>
            </div>
            <div className="settings-pill-group">
              {DURATION_CHOICES.map((sec) => (
                <button
                  key={sec}
                  type="button"
                  onClick={() => onUpdateSettings({ defaultDuration: sec })}
                  className={`settings-pill-btn ${
                    settings.defaultDuration === sec ? 'settings-pill-btn--active' : ''
                  }`}
                >
                  {sec} sec
                </button>
              ))}
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row-info">
              <h3>Default Aspect Ratio</h3>
              <p>Choose your primary output frame orientation.</p>
            </div>
            <div className="settings-pill-group">
              {ASPECT_CHOICES.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => onUpdateSettings({ defaultAspectRatio: opt.value })}
                  className={`settings-pill-btn ${
                    settings.defaultAspectRatio === opt.value ? 'settings-pill-btn--active' : ''
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row-info">
              <h3>Auto Captions</h3>
              <p>Enable automatic synchronized subtitles by default.</p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.autoCaptions}
              onClick={() => onUpdateSettings({ autoCaptions: !settings.autoCaptions })}
              className={`switch-pill ${settings.autoCaptions ? 'switch-pill--on' : ''}`}
            >
              <span className="switch-thumb" />
            </button>
          </div>

          <div className="settings-row">
            <div className="settings-row-info">
              <h3>Default Caption Language</h3>
              <p>Choose the caption script/language used when Auto Captions is ON.</p>
            </div>
            <div className="settings-pill-group">
              {CAPTION_LANGUAGE_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  disabled={!settings.autoCaptions}
                  onClick={() => onUpdateSettings({ captionLanguage: opt.value })}
                  className={`settings-pill-btn ${
                    settings.captionLanguage === opt.value && settings.autoCaptions
                      ? 'settings-pill-btn--active'
                      : ''
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="settings-row">
            <div className="settings-row-info">
              <h3>AI Moment Detection</h3>
              <p>Automatically rank and clip high-retention video segments.</p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.aiMomentDetection}
              onClick={() =>
                onUpdateSettings({ aiMomentDetection: !settings.aiMomentDetection })
              }
              className={`switch-pill ${settings.aiMomentDetection ? 'switch-pill--on' : ''}`}
            >
              <span className="switch-thumb" />
            </button>
          </div>
        </section>

        {/* Theme Preference */}
        <section className="settings-card">
          <div className="settings-card-head">
            <h2>Theme Preference</h2>
          </div>

          <div className="theme-options-grid">
            {THEME_CHOICES.map((theme) => {
              const active = settings.themePreference === theme.value;
              return (
                <button
                  key={theme.value}
                  type="button"
                  onClick={() => onUpdateSettings({ themePreference: theme.value })}
                  className={`theme-choice-card ${
                    active ? 'theme-choice-card--active' : ''
                  }`}
                >
                  <span
                    className="theme-swatch"
                    style={{ background: theme.swatch }}
                    aria-hidden="true"
                  />
                  <span className="theme-choice-label">{theme.label}</span>
                </button>
              );
            })}
          </div>
        </section>

        <div className="settings-footer-actions">
          <button type="button" className="settings-reset-btn" onClick={handleReset}>
            Reset Defaults
          </button>
          <button type="submit" className="settings-save-btn">
            Save Preferences
          </button>
        </div>
      </form>
    </div>
  );
}
