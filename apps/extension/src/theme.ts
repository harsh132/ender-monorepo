/**
 * The theme: the system's, unless the user chose one. A choice of look, not a part of the wallet:
 * it is in this extension's local storage, and every page of the extension follows it.
 */
import { useEffect, useInsertionEffect, useSyncExternalStore } from 'react';
import { addressPalette, paletteNames, walletPalettes, type ThemeName, type WalletPalette } from '@ender/design';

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

// The same dark canvas for every palette. The original charcoal and neutral
// near-black are the two reference points before the slider reaches black.
const DARKNESS_KEY = 'ender.backgroundDarkness';
const DEFAULT_DARKNESS = 30; // #08090A
const darknessListeners = new Set<() => void>();
function readDarkness(): number {
  try {
    const value = Number(localStorage.getItem(DARKNESS_KEY) ?? DEFAULT_DARKNESS);
    if (Number.isInteger(value) && value >= 0 && value <= 100) return value;
  } catch {
    // Storage unavailable.
  }
  return DEFAULT_DARKNESS;
}

export function backgroundHex(value: number): string {
  const channel = (original: number) => {
    const level = value <= 50 ? original + (5 - original) * value / 50 : (100 - value) / 10;
    return Math.round(level).toString(16).padStart(2, '0');
  };
  return `#${channel(12)}${channel(16)}${channel(18)}`.toUpperCase();
}

let darkness = readDarkness();
function applyDarkness(value: number): void {
  darkness = value;
  document.documentElement.style.setProperty('--dark-bg', backgroundHex(value));
  for (const listener of darknessListeners) listener();
}
applyDarkness(darkness);
addEventListener('storage', (event) => {
  if (event.key === DARKNESS_KEY || event.key === null) applyDarkness(readDarkness());
});

export function setDarkness(value: number): void {
  applyDarkness(value);
  try {
    localStorage.setItem(DARKNESS_KEY, String(value));
  } catch {
    // Keep the current page's choice.
  }
}

export const useDarkness = (): number =>
  useSyncExternalStore((listener) => {
    darknessListeners.add(listener);
    return () => darknessListeners.delete(listener);
  }, () => darkness);

// One local appearance preference, independent of the colour scheme and of public addresses.
// Only a palette name is persisted, never the wallet address.
export type HomePalette = 'Automatic' | 'Original mint' | WalletPalette;
const PALETTE_KEY = 'ender.homePalette';
const AUTO_KEY = 'ender.autoPalette';
const readPalette = (): HomePalette => {
  try {
    const stored = localStorage.getItem(PALETTE_KEY);
    if (stored === 'Original mint') return stored;
    return paletteNames.find((name) => name === stored) ?? 'Automatic';
  } catch {
    return 'Automatic';
  }
};

let palette = readPalette();
const paletteListeners = new Set<() => void>();
const applyPalette = (next: HomePalette) => {
  palette = next;
  for (const listener of paletteListeners) listener();
};

export function setHomePalette(next: HomePalette): void {
  try {
    if (next === 'Automatic') localStorage.removeItem(PALETTE_KEY);
    else localStorage.setItem(PALETTE_KEY, next);
  } catch {
    // Storage unavailable: keep the selection for this page.
  }
  applyPalette(next);
}

addEventListener('storage', (event) => {
  if (event.key === AUTO_KEY || event.key === null) {
    automatic = lastColour();
    for (const listener of paletteListeners) listener();
  }
  if (event.key === PALETTE_KEY || event.key === null) applyPalette(readPalette());
});

const subscribePalette = (listener: () => void) => {
  paletteListeners.add(listener);
  return () => paletteListeners.delete(listener);
};

export const useHomePalette = (): HomePalette => useSyncExternalStore(subscribePalette, () => palette);

export function homePalette(address: string, choice: HomePalette): WalletPalette | undefined {
  if (choice === 'Original mint') return undefined;
  return choice === 'Automatic' ? addressPalette(address) : choice;
}

// The locked wallet has no address. Remember only the automatic colour name,
// never the address, its seed or the identifying landscape.
function lastColour(): WalletPalette | undefined {
  try {
    const saved = localStorage.getItem(AUTO_KEY);
    return paletteNames.find((name) => name === saved);
  } catch {
    return undefined;
  }
}
let automatic = lastColour();

export function paletteStyle(name: WalletPalette): Record<string, string> {
  const [sky, haze, , , ridge, valley] = walletPalettes[name][0];
  return { '--sky': sky, '--haze': haze, '--ridge': ridge, '--valley': valley };
}

/** One palette per window, including the space outside the app and toasts
 * portalled to the body. An individual address can override it locally. */
export function usePagePalette(address = ''): WalletPalette | undefined {
  const choice = useHomePalette();
  const saved = useSyncExternalStore(subscribePalette, () => automatic);
  const colour = choice === 'Automatic' && !address ? saved ?? 'Lagoon' : homePalette(address, choice);
  // Install before layout effects and autofocus can start colour transitions.
  useInsertionEffect(() => {
    if (!colour) return;
    const { classList, style } = document.body;
    const vars = {
      ...paletteStyle(colour),
      '--unlock-day': `url("art/unlock-day-${colour}.svg")`,
      '--unlock-night': `url("art/unlock-night-${colour}.svg")`,
    };
    for (const [key, value] of Object.entries(vars)) style.setProperty(key, value);
    classList.add('tinted');
    return () => {
      classList.remove('tinted');
      for (const key of Object.keys(vars)) style.removeProperty(key);
    };
  }, [colour]);
  useEffect(() => {
    if (choice !== 'Automatic' || !address || !colour || colour === automatic) return;
    automatic = colour;
    for (const listener of paletteListeners) listener();
    try {
      localStorage.setItem(AUTO_KEY, colour);
    } catch {
      // Keep it in memory for this page.
    }
  }, [choice, address, colour]);
  return colour;
}
