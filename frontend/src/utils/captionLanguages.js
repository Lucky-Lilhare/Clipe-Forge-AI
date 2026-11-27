export const CAPTION_LANGUAGE_OPTIONS = [
  { value: 'en', label: 'English' },
  { value: 'hi', label: 'Hindi' },
];

const LANGUAGE_LABEL_MAP = {
  en: 'English',
  hi: 'Hindi',
};

/**
 * Returns the human-readable display name for a caption language identifier.
 */
export function getCaptionLanguageLabel(code) {
  if (!code) return 'English';
  return LANGUAGE_LABEL_MAP[code] || 'English';
}

/**
 * Formats the concise caption badge text displayed on ClipCard.
 */
export function getClipCaptionLabel(clip) {
  const enabled = clip?.captions ?? clip?.autoCaptions;
  if (!enabled) return 'No Captions';
  const langLabel = getCaptionLanguageLabel(clip?.captionLanguage || 'en');
  return `${langLabel} Captions`;
}
