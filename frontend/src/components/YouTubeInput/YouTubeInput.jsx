import React, { useState, useRef } from 'react';
import { LinkIcon, SparklesIcon } from '../Icons/Icons';
import {
  validateYouTubeUrl,
  validateUploadFile,
  formatFileSize,
} from '../../utils/validators';
import './YouTubeInput.css';

const SAMPLE_URL = 'https://www.youtube.com/watch?v=9bZkp7q19f0';

export function YouTubeInput({
  sourceMode = 'url',
  onSourceModeChange,
  url,
  onUrlChange,
  selectedFile,
  onFileChange,
  onGenerate,
  isGenerating,
  clipCount = 1,
  children,
}) {
  const [error, setError] = useState('');
  const fileInputRef = useRef(null);

  const countNum = Number(clipCount) || 1;
  const generateIdleLabel = countNum > 1 ? `Generate ${countNum} Clips` : 'Generate Clip';

  const urlValidation = url.trim() ? validateYouTubeUrl(url) : { valid: false };
  const fileValidation = selectedFile ? validateUploadFile(selectedFile) : { valid: false };
  const isSourceValid =
    sourceMode === 'upload' ? fileValidation.valid : urlValidation.valid;

  const handleSubmit = (e) => {
    e.preventDefault();

    if (sourceMode === 'upload') {
      const validation = validateUploadFile(selectedFile);
      if (!validation.valid) {
        setError(validation.error);
        return;
      }
      setError('');
      onGenerate({ sourceMode: 'upload', file: selectedFile });
      return;
    }

    const validation = validateYouTubeUrl(url);
    if (!validation.valid) {
      setError(validation.error);
      return;
    }
    setError('');
    onGenerate({ sourceMode: 'url', url: url.trim() });
  };

  const handleInputChange = (e) => {
    const nextUrl = e.target.value;
    onUrlChange(nextUrl);

    if (!nextUrl.trim()) {
      setError('');
      return;
    }

    const check = validateYouTubeUrl(nextUrl);
    setError(check.valid ? '' : check.error);
  };

  const handleUseSample = () => {
    setError('');
    if (onSourceModeChange) onSourceModeChange('url');
    onUrlChange(SAMPLE_URL);
  };

  const handleFileSelect = (e) => {
    const file = e.target.files?.[0] || null;
    if (!file) return;

    const check = validateUploadFile(file);
    if (!check.valid) {
      setError(check.error);
      if (onFileChange) onFileChange(null);
      e.target.value = '';
      return;
    }

    setError('');
    if (onFileChange) onFileChange(file);
  };

  const handleModeSwitch = (mode) => {
    if (isGenerating || mode === sourceMode) return;
    setError('');
    if (onSourceModeChange) onSourceModeChange(mode);
  };

  const handleClearFile = () => {
    setError('');
    if (onFileChange) onFileChange(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  return (
    <section className="studio-input-card" aria-label="Video source generator">
      <form onSubmit={handleSubmit} className="yt-form" noValidate>
        <div className="yt-label-row">
          <div className="source-mode-tabs" role="tablist" aria-label="Video source type">
            <button
              type="button"
              role="tab"
              aria-selected={sourceMode === 'url'}
              disabled={isGenerating}
              onClick={() => handleModeSwitch('url')}
              className={`source-mode-tab ${
                sourceMode === 'url' ? 'source-mode-tab--active' : ''
              }`}
            >
              YouTube URL
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sourceMode === 'upload'}
              disabled={isGenerating}
              onClick={() => handleModeSwitch('upload')}
              className={`source-mode-tab ${
                sourceMode === 'upload' ? 'source-mode-tab--active' : ''
              }`}
            >
              Upload Video
            </button>
          </div>

          {sourceMode === 'url' ? (
            <button
              type="button"
              className="yt-sample-btn"
              onClick={handleUseSample}
              disabled={isGenerating}
            >
              Use sample link
            </button>
          ) : (
            <span className="upload-formats-hint">MP4, MOV, WebM • Max 250 MB</span>
          )}
        </div>

        {sourceMode === 'url' ? (
          <>
            <label htmlFor="youtube-url-input" className="yt-label">
              YouTube Video URL
            </label>
            <div className="yt-input-row">
              <div className={`yt-field-wrap ${error ? 'yt-field-wrap--error' : ''}`}>
                <span className="yt-field-icon" aria-hidden="true">
                  <LinkIcon size={18} />
                </span>
                <input
                  id="youtube-url-input"
                  type="url"
                  value={url}
                  onChange={handleInputChange}
                  placeholder="Paste your YouTube video link here..."
                  className="yt-input"
                  disabled={isGenerating}
                  autoComplete="off"
                />
                {url && !isGenerating && (
                  <button
                    type="button"
                    className="yt-clear-btn"
                    onClick={() => {
                      setError('');
                      onUrlChange('');
                    }}
                    aria-label="Clear URL"
                  >
                    Clear
                  </button>
                )}
              </div>

              <button
                type="submit"
                className="yt-submit-btn"
                disabled={isGenerating || !isSourceValid}
              >
                <SparklesIcon size={17} />
                <span>{isGenerating ? 'Generating...' : generateIdleLabel}</span>
              </button>
            </div>
          </>
        ) : (
          <>
            <label htmlFor="video-upload-input" className="yt-label">
              Upload Owned or Authorized Video
            </label>
            <div className="yt-input-row">
              <div className={`upload-picker-box ${error ? 'yt-field-wrap--error' : ''}`}>
                <input
                  ref={fileInputRef}
                  id="video-upload-input"
                  type="file"
                  accept=".mp4,.mov,.webm,video/mp4,video/quicktime,video/webm"
                  onChange={handleFileSelect}
                  disabled={isGenerating}
                  className="sr-only"
                />

                {selectedFile ? (
                  <div className="upload-selected-info">
                    <div className="upload-file-meta">
                      <span className="upload-file-name" title={selectedFile.name}>
                        {selectedFile.name}
                      </span>
                      <span className="upload-file-size">
                        {formatFileSize(selectedFile.size)}
                      </span>
                    </div>
                    <div className="upload-file-actions">
                      <button
                        type="button"
                        className="yt-sample-btn"
                        disabled={isGenerating}
                        onClick={() => fileInputRef.current?.click()}
                      >
                        Replace
                      </button>
                      <button
                        type="button"
                        className="yt-clear-btn"
                        disabled={isGenerating}
                        onClick={handleClearFile}
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="upload-choose-btn"
                    disabled={isGenerating}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <span>Choose a local video file (.mp4, .mov, .webm)</span>
                  </button>
                )}
              </div>

              <button
                type="submit"
                className="yt-submit-btn"
                disabled={isGenerating || !isSourceValid}
              >
                <SparklesIcon size={17} />
                <span>{isGenerating ? 'Uploading & Processing...' : generateIdleLabel}</span>
              </button>
            </div>
          </>
        )}

        {error && (
          <p className="yt-error-msg" role="alert">
            {error}
          </p>
        )}
      </form>

      {children && <div className="studio-settings-divider">{children}</div>}
    </section>
  );
}
