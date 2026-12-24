/**
 * "Keep it public": the user's answer to home's offer to make the first deposit private. Each page
 * of the wallet follows it at once. It names no address: a locked wallet tells nobody whose it is.
 * Thus it holds for the wallet that is here, and it ends when a page sees that there is none (a page
 * that makes a wallet always sees that first).
 */
import { useEffect, useSyncExternalStore } from 'react';

const KEY = 'ender.keepPublic';
const read = (): boolean => {
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
};
let kept = read();
const listeners = new Set<() => void>();
const apply = (next: boolean): void => {
  kept = next;
  for (const l of listeners) l();
};
addEventListener('storage', (e) => {
  if (e.key === KEY || e.key === null) apply(read());
});

const setKeepPublic = (next: boolean): void => {
  try {
    if (next) localStorage.setItem(KEY, '1');
    else localStorage.removeItem(KEY);
  } catch {
    // Storage unavailable: it holds for this page.
  }
  apply(next);
};
export const keepPublic = (): void => setKeepPublic(true);

export const useKeepPublic = (): boolean =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => kept,
  );

/** For the frame: with no wallet, the answer of the last one is over. */
export const useForgetKeepPublic = (noWallet: boolean): void =>
  useEffect(() => {
    if (noWallet) setKeepPublic(false);
  }, [noWallet]);
