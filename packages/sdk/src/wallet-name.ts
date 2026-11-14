import { SETTING, deleteSetting, readSetting, writeSetting, type SharedSql } from './db';
import type { Store } from './ports';
import type { AppService } from './session';
import { HIDDEN } from './tokens';

/**
 * The wallet's name: Ender's `src/lib/wallet/wallet-name.ts`. Only for show: no key material comes
 * near it, and it never leaves the device. It is in the app database, so that a lock screen can show
 * whose wallet it is before the unlock (on mobile the host opens that database at start).
 */

/** Long enough for "Cold storage 2024", short enough for a title bar. */
export const MAX_WALLET_NAME = 24;

/** One line, without hidden characters, at most `MAX_WALLET_NAME` characters. */
export const normalizeWalletName = (value: string): string =>
  // Whitespace first: HIDDEN takes newlines and tabs too, which would join the words. The cut
  // counts code points, so that it does not split a character outside the BMP (an emoji).
  Array.from(value.replace(/\s+/g, ' ').replace(HIDDEN, '').replace(/ +/g, ' ').trim())
    .slice(0, MAX_WALLET_NAME)
    .join('')
    .trim();

export type WalletNameState = {
  /** Null before the app database opens, and when the user gave no name (a UI shows its default). */
  name: string | null;
};

export type WalletNameService = Store<WalletNameState> &
  AppService & {
    /** A name with nothing in it (after `normalizeWalletName`) removes the name. */
    rename(next: string): Promise<void>;
    /** At a reset: the name goes with the wallet. Needs the app database open. */
    clear(): Promise<void>;
  };

export const createWalletName = (): WalletNameService => {
  let state: WalletNameState = { name: null };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<WalletNameState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };
  let db: SharedSql | null = null;
  /** Moves at each open and close: an open's read that ends after them shows nothing. */
  let generation = 0;
  /** One write at a time, in order: the last rename wins. `close` waits for the accepted ones. */
  let queue: Promise<unknown> = Promise.resolve();
  const serial = (job: () => Promise<void>): Promise<void> => {
    const done = queue.then(job, job);
    queue = done.catch(() => {});
    return done;
  };
  /** A write to the database open when it was asked for; its name shows if that database is still open. */
  const write = (next: string | null): Promise<void> => {
    const d = db;
    const mine = generation;
    if (!d) return Promise.reject(new Error('The app database is not open.'));
    return serial(async () => {
      if (next) await writeSetting(d, SETTING.walletName, next);
      else await deleteSetting(d, SETTING.walletName);
      if (mine === generation) set({ name: next });
    });
  };

  return {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open: (d) => {
      db = d;
      const mine = ++generation;
      return serial(async () => {
        // A name that cannot be read is only for show: no name, not an error.
        const stored = await readSetting(d, SETTING.walletName).catch(() => null);
        if (mine === generation) set({ name: stored === null ? null : normalizeWalletName(stored) || null });
      });
    },
    close: () => {
      db = null;
      generation++;
      set({ name: null });
      // The writes that were accepted end first (the session closes the database after this).
      return queue.then(() => {});
    },
    rename: (next) => write(normalizeWalletName(next) || null),
    clear: () => write(null),
  };
};
