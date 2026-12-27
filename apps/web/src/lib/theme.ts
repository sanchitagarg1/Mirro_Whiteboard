import type { Theme } from '@mirro/shared';
import { preferences } from './storage';

/**
 * The app's colour theme: dark unless this browser chose light. Kept in localStorage (a per-browser preference) and
 * set on `<html data-theme>` so the stylesheet's tokens follow it; `index.html` applies the stored choice before the
 * first paint, so a light page never flashes dark. The canvas listens and repaints.
 */
export const THEME_KEY = 'mirro.theme';
const listeners = new Set<() => void>();
const colours = new Map<string, string>();

/**
 * A colour token's value for the current theme (e.g. `--accent-primary`), for canvas painting, where CSS variables
 * do not apply. Read from the stylesheet once per theme.
 */
export function themeColor(token: string, fallback: string): string {
  const cached = colours.get(token);
  if (cached) return cached;
  const value = getComputedStyle(document.documentElement).getPropertyValue(token).trim() || fallback;
  colours.set(token, value);
  return value;
}

export function storedTheme(): Theme {
  return preferences.get(THEME_KEY) === 'light' ? 'light' : 'dark';
}

export function currentTheme(): Theme {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

export function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
  colours.clear();
}

export function setTheme(theme: Theme): void {
  preferences.set(THEME_KEY, theme);
  applyTheme(theme);
  for (const listener of listeners) listener();
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
