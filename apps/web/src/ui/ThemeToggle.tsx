import { useSyncExternalStore } from 'react';
import { currentTheme, setTheme, subscribeTheme } from '../lib/theme';
import { MoonIcon, SunIcon } from './icons';

/** Dark or light, remembered in this browser. Shown in the board's top bar and on the other pages. */
export function ThemeToggle() {
  const theme = useSyncExternalStore(subscribeTheme, currentTheme);
  const next = theme === 'dark' ? 'light' : 'dark';
  const label = `Switch to ${next} theme`;
  return (
    <button
      type="button"
      className="icon-button"
      aria-label={label}
      data-tooltip={label}
      data-tooltip-align="end"
      data-testid="theme-toggle"
      data-theme-now={theme}
      onClick={() => setTheme(next)}
    >
      {theme === 'dark' ? <SunIcon /> : <MoonIcon />}
    </button>
  );
}
