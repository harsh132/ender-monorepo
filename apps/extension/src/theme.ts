/**
 * The theme: the system's, unless the user chose one. A choice of look, not a part of the wallet:
 * it is in this extension's local storage, and every page of the extension follows it.
 */
import { useSyncExternalStore } from 'react';
import type { ThemeName } from '@ender/design';

export type ThemeChoice = 'system' | ThemeName;

const KEY = 'ender.theme';
const listeners = new Set<() => void>();

// The browser's storage can refuse (a site's storage blocked): the theme is then the system's.
const read = (): ThemeChoice => {
  try {
    const stored = localStorage.getItem(KEY);
    return stored === 'light' || stored === 'dark' ? stored : 'system';
  } catch {
    return 'system';
  }
};
/** `data-theme` on the page forces a theme; without it, the CSS follows the system. */
const apply = (): void => {
  const choice = read();
  if (choice === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = choice;
  for (const l of listeners) l();
};

export const setTheme = (choice: ThemeChoice): void => {
  try {
    if (choice === 'system') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, choice);
  } catch {
    // Not kept: the choice holds for this page only.
    if (choice === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = choice;
    return;
  }
  apply();
};

export const useTheme = (): ThemeChoice =>
  useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, read);

// At load, before the first paint, and when another page changes the choice.
apply();
addEventListener('storage', (e) => {
  if (e.key === KEY) apply();
});
