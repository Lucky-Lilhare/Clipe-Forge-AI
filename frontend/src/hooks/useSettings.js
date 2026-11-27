import { useState, useEffect, useCallback } from 'react';
import { DEFAULT_SETTINGS } from '../data/mockClips';

/**
 * Manages user preferences in memory for Step 1 (no backend persistence yet),
 * applying theme attribute to document root for instant visual feedback.
 */
export function useSettings() {
  const [settings, setSettings] = useState(DEFAULT_SETTINGS);

  useEffect(() => {
    const theme = settings.themePreference || 'obsidian';
    if (theme === 'obsidian') {
      document.documentElement.removeAttribute('data-theme');
    } else {
      document.documentElement.setAttribute('data-theme', theme);
    }
  }, [settings.themePreference]);

  const updateSettings = useCallback((patch) => {
    setSettings((prev) => ({
      ...prev,
      ...patch,
    }));
  }, []);

  const resetSettings = useCallback(() => {
    setSettings(DEFAULT_SETTINGS);
  }, []);

  return {
    settings,
    updateSettings,
    resetSettings,
  };
}
