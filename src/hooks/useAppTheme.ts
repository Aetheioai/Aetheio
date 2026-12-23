import { useState, useEffect } from 'react';
import { getDeviceTier } from '../utils/devicePerformance';

export function useAppTheme() {
  const deviceTier = getDeviceTier();

  // Tag the document with its device tier for stream throttling
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.deviceTier = deviceTier;
  }, [deviceTier]);

  const [isDarkMode, setIsDarkMode] = useState(() =>
    typeof document !== 'undefined' ? document.documentElement.classList.contains('dark') : false
  );

  useEffect(() => {
    const handleThemeChange = () => {
      setIsDarkMode(document.documentElement.classList.contains('dark'));
    };
    window.addEventListener('theme-change', handleThemeChange);

    const observer = new MutationObserver(handleThemeChange);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });

    return () => {
      window.removeEventListener('theme-change', handleThemeChange);
      observer.disconnect();
    };
  }, []);

  // The appearance engine (src/lib/appearance.ts) owns the brand/accent
  // variables and the theme-color meta; it re-applies them on every
  // theme-change, so this hook only tracks the mode for consumers.

  useEffect(() => {
    document.documentElement.style.colorScheme = isDarkMode ? 'dark' : 'light';
  }, [isDarkMode]);

  return {
    isDarkMode,
    deviceTier,
  };
}
