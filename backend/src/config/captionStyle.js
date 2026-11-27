import fs from 'fs';

/**
 * Centralized short-form vertical caption style configuration.
 * Tuned for TikTok / Reels / YouTube Shorts readability in the safe lower-middle zone.
 */
export const CAPTION_STYLE_PRESETS = {
  'shorts-bold-classic': {
    id: 'shorts-bold-classic',
    fontName: 'Nirmala UI', // Supports both Devanagari Unicode and Latin cleanly
    fallbackFontNames: ['Segoe UI', 'Arial'],
    fontSize: 88, // Pixel height on 1080x1920 (scaled to libass 288p virtual PlayRes for SRT)
    bold: 1,
    primaryColor: '&H00FFFFFF',
    outlineColor: '&H00000000',
    backColor: '&H80000000',
    borderStyle: 1,
    outlineWidth: 10,
    shadow: 4,
    alignment: 2, // Bottom-center (ASS numpad 2)
    marginL: 64,
    marginR: 64,
    marginV: 280, // Safe zone above bottom Shorts/Reels UI overlays
    playResX: 1080,
    playResY: 1920,
  },
};

export const DEFAULT_CAPTION_STYLE_ID = 'shorts-bold-classic';

/**
 * Resolves a suitable installed font name, prioritizing Devanagari-capable Nirmala UI on Windows.
 */
export function resolveAvailableCaptionFont(preferredFont = 'Nirmala UI') {
  if (process.platform === 'win32') {
    const nirmalaPath = 'C:\\Windows\\Fonts\\Nirmala.ttf';
    if (preferredFont === 'Nirmala UI' && fs.existsSync(nirmalaPath)) {
      return 'Nirmala UI';
    }
    const segoePath = 'C:\\Windows\\Fonts\\segoeui.ttf';
    if (fs.existsSync(segoePath)) {
      return preferredFont || 'Segoe UI';
    }
  }
  return preferredFont || 'Arial';
}

/**
 * Computes resolution-aware caption styling for the final video dimensions.
 */
export function resolveCaptionStyle({
  width = 1080,
  height = 1920,
  presetId = DEFAULT_CAPTION_STYLE_ID,
} = {}) {
  const base =
    CAPTION_STYLE_PRESETS[presetId] || CAPTION_STYLE_PRESETS[DEFAULT_CAPTION_STYLE_ID];

  const safeW = Math.max(240, Number(width) || 1080);
  const safeH = Math.max(240, Number(height) || 1920);
  const scaleFactor = Math.min(safeW / 1080, safeH / 1920);
  const isLandscape = safeW > safeH;

  const fontSize = Math.max(28, Math.round(base.fontSize * (isLandscape ? 0.85 : scaleFactor)));
  const marginV = isLandscape
    ? Math.round(safeH * 0.1)
    : Math.round(base.marginV * (safeH / 1920));
  const marginL = Math.round(safeW * 0.06);
  const marginR = Math.round(safeW * 0.06);
  const fontName = resolveAvailableCaptionFont(base.fontName);

  return {
    ...base,
    fontName,
    fontSize,
    marginV,
    marginL,
    marginR,
    playResX: safeW,
    playResY: safeH,
  };
}

/**
 * Formats a resolved caption style object into an ASS force_style string for FFmpeg's subtitles filter.
 * Scales dimensions from the target video height to libass's default SRT PlayResY (288).
 */
export function buildAssForceStyle(style) {
  const resolved = style || resolveCaptionStyle();
  const libassScale = 288 / Math.max(240, Number(resolved.playResY) || 1920);
  const scaledFontSize = Math.max(10, Math.round(resolved.fontSize * libassScale));
  const scaledMarginV = Math.max(12, Math.round(resolved.marginV * libassScale));
  const scaledMarginL = Math.max(6, Math.round(resolved.marginL * libassScale));
  const scaledMarginR = Math.max(6, Math.round(resolved.marginR * libassScale));
  const scaledOutline = Math.max(1, Number((resolved.outlineWidth * libassScale).toFixed(1)));
  const scaledShadow = Math.max(0.5, Number((resolved.shadow * libassScale).toFixed(1)));

  const pairs = [
    `FontName=${resolved.fontName}`,
    `FontSize=${scaledFontSize}`,
    `Bold=${resolved.bold}`,
    `PrimaryColour=${resolved.primaryColor}`,
    `OutlineColour=${resolved.outlineColor}`,
    `BackColour=${resolved.backColor}`,
    `BorderStyle=${resolved.borderStyle}`,
    `Outline=${scaledOutline}`,
    `Shadow=${scaledShadow}`,
    `Alignment=${resolved.alignment}`,
    `MarginL=${scaledMarginL}`,
    `MarginR=${scaledMarginR}`,
    `MarginV=${scaledMarginV}`,
  ];
  return pairs.join(',');
}

/**
 * Public-safe style summary included in clip API metadata.
 */
export function toPublicCaptionStyle(style) {
  if (!style) return null;
  return {
    preset: style.id,
    fontName: style.fontName,
    fontSize: style.fontSize,
    primaryColor: style.primaryColor,
    outlineColor: style.outlineColor,
    outlineWidth: style.outlineWidth,
    alignment: style.alignment,
    marginV: style.marginV,
  };
}
