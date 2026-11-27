import React, { useState, useMemo, useEffect } from 'react';
import { Link } from 'react-router-dom';
import {
  SearchIcon,
  SparklesIcon,
  DownloadIcon,
} from '../../components/Icons/Icons';
import { ClipCard } from '../../components/ClipCard/ClipCard';
import './Clips.css';

const DURATION_FILTERS = [
  { value: 'all', label: 'All durations' },
  { value: '30', label: '30 sec' },
  { value: '45', label: '45 sec' },
  { value: '60', label: '60 sec' },
];

const TYPE_FILTERS = [
  { value: 'all', label: 'All clips' },
  { value: 'single', label: 'Single clip' },
  { value: 'multi', label: 'Multi-clip' },
  { value: 'regenerated', label: 'Regenerated' },
  { value: 'captions_on', label: 'Captions enabled' },
  { value: 'captions_off', label: 'Captions disabled' },
];

export function Clips({
  clips,
  selectedClipIds,
  downloadedClipIds,
  isGenerating,
  isLoading,
  loadError,
  onRefresh,
  onPreview,
  onDownload,
  onDownloadSelected,
  onClearSelection,
  onRegenerate,
  onToggleSelect,
  onDelete,
  onCopyLink,
}) {
  const [searchQuery, setSearchQuery] = useState('');
  const [durationFilter, setDurationFilter] = useState('all');
  const [typeFilter, setTypeFilter] = useState('all');

  useEffect(() => {
    if (onRefresh) {
      onRefresh();
    }
  }, [onRefresh]);

  const filteredClips = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return clips.filter((clip) => {
      const matchesSearch =
        !query ||
        (clip.title || '').toLowerCase().includes(query) ||
        (clip.sourceTitle || '').toLowerCase().includes(query) ||
        (clip.highlightReason || '').toLowerCase().includes(query);
      const matchesDuration =
        durationFilter === 'all' || String(clip.duration) === durationFilter;

      const captionsOn = Boolean(clip.captions ?? clip.autoCaptions);
      const isMulti = (clip.totalClipsInBatch || 1) > 1;
      const isRegen = Boolean(clip.parentClipId);

      let matchesType = true;
      if (typeFilter === 'single') matchesType = !isMulti;
      else if (typeFilter === 'multi') matchesType = isMulti;
      else if (typeFilter === 'regenerated') matchesType = isRegen;
      else if (typeFilter === 'captions_on') matchesType = captionsOn;
      else if (typeFilter === 'captions_off') matchesType = !captionsOn;

      return matchesSearch && matchesDuration && matchesType;
    });
  }, [clips, searchQuery, durationFilter, typeFilter]);

  const resetFilters = () => {
    setSearchQuery('');
    setDurationFilter('all');
    setTypeFilter('all');
  };

  return (
    <div className="clips-page">
      <div className="clips-page-header">
        <div>
          <h1 className="clips-page-title">Generated Clips</h1>
          <p className="clips-page-subtitle">
            Preview, regenerate, or download generated Shorts before temporary auto-cleanup.
          </p>
        </div>
        <Link to="/" className="clips-new-btn">
          <SparklesIcon size={16} />
          <span>New Short</span>
        </Link>
      </div>

      {/* Search & Filters */}
      <div className="clips-toolbar">
        <div className="clips-search-wrap">
          <span className="clips-search-icon" aria-hidden="true">
            <SearchIcon size={16} />
          </span>
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search clips by title or source video..."
            className="clips-search-input"
            aria-label="Search clips"
          />
        </div>

        <div className="clips-filters-group">
          <select
            value={durationFilter}
            onChange={(e) => setDurationFilter(e.target.value)}
            className="clips-select"
            aria-label="Filter by duration"
          >
            {DURATION_FILTERS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>

          <select
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value)}
            className="clips-select"
            aria-label="Filter clips"
          >
            {TYPE_FILTERS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {loadError && (
        <div className="clips-error-banner" role="alert">
          <span>{loadError}</span>
          {onRefresh && (
            <button type="button" className="clips-retry-btn" onClick={onRefresh}>
              Retry
            </button>
          )}
        </div>
      )}

      <div className="clips-results-meta">
        <span>
          {isLoading ? (
            'Loading clips...'
          ) : (
            <>
              Showing <strong>{filteredClips.length}</strong> of {clips.length} clips
            </>
          )}
        </span>
        <div className="clips-meta-actions">
          {selectedClipIds?.size > 0 && onDownloadSelected && (
            <>
              <button
                type="button"
                className="clips-batch-download"
                onClick={onDownloadSelected}
              >
                <DownloadIcon size={14} />
                <span>Download Selected ({selectedClipIds.size})</span>
              </button>
              {onClearSelection && (
                <button
                  type="button"
                  className="clips-reset-link"
                  onClick={onClearSelection}
                >
                  Clear selection
                </button>
              )}
            </>
          )}
          {(searchQuery || durationFilter !== 'all' || typeFilter !== 'all') && (
            <button type="button" className="clips-reset-link" onClick={resetFilters}>
              Clear filters
            </button>
          )}
        </div>
      </div>

      {!isLoading && filteredClips.length === 0 ? (
        <div className="clips-empty-state">
          <h3>No matching clips found</h3>
          <p>Try adjusting your search or filter criteria, or generate a new Short.</p>
          <button type="button" className="clips-empty-btn" onClick={resetFilters}>
            Reset Filters
          </button>
        </div>
      ) : (
        <div className="clips-grid">
          {filteredClips.map((clip) => (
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
              showDeleteButton
              disableActions={isGenerating}
            />
          ))}
        </div>
      )}
    </div>
  );
}
