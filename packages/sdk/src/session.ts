import { openWalletDb, type SharedSql } from './db';
import type { OpenSql, Store } from './ports';
import type { VaultService } from './vault';

/** A service that needs the unlocked wallet. */
export type WalletService = {
  /** Gets the wallet database and the phrase at each unlock. It reports its own errors in its state. */
  open(db: SharedSql, phrase: string): Promise<void>;
  /**
   * Forgets what it read at each lock, at once. A call to `open` that still runs must not show
   * anything after it. The promise ends when the writes that the service accepted before the lock
   * are done: the session closes the database after that. It must end, or no later unlock opens.
   */
  close(): void | Promise<void>;
};

export type SessionState = { status: 'locked' | 'opening' | 'open' | 'error'; error: string | null };

/**
 * Follows the vault: at each unlock it opens the wallet database once and gives it to each
 * service; at each lock it closes the services, then the database. The services share the one
 * connection (`SharedSql`).
 */
export const createSession = ({ vault, openSql, services }: { vault: VaultService; openSql: OpenSql; services: WalletService[] }): Store<SessionState> => {
  let state: SessionState = { status: 'locked', error: null };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<SessionState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };

  let unlocked = false;
  // Moves at each unlock and lock: an open from before a lock does not open, or closes what it opened.
  let generation = 0;
  let db: SharedSql | null = null;
  // The opens and closes of the database, one at a time: two connections must not migrate at once.
  let queue: Promise<void> = Promise.resolve();

  const close = (): void => {
    generation += 1;
    // Each service closes, and its writes end, whatever another one does.
    const drained = Promise.allSettled(
      services.map((s) => {
        try {
          return s.close();
        } catch (e) {
          return Promise.reject(e);
        }
      }),
    );
    const open = db;
    db = null;
    if (open) queue = queue.then(() => drained).then(() => open.close().catch(() => {}));
    set({ status: 'locked', error: null });
  };

  const open = (phrase: string): void => {
    const mine = ++generation;
    set({ status: 'opening', error: null });
    queue = queue.then(async () => {
      if (mine !== generation) return;
      let opened: SharedSql;
      try {
        opened = await openWalletDb(openSql, phrase);
      } catch (e) {
        // A database key is no secret to show, but it is no message either.
        const message = (e instanceof Error ? e.message : String(e)).replace(/[0-9a-f]{64}/gi, '…');
        if (mine === generation) set({ status: 'error', error: `The wallet database did not open: ${message}` });
        return;
      }
      if (mine !== generation) return opened.close().catch(() => {});
      db = opened;
      set({ status: 'open' });
      // Not awaited: the balances' open waits for the whole scan, and a lock must not wait for it.
      // A listener can lock during each step, so the check is before each service.
      for (const s of services) {
        if (mine !== generation) return;
        s.open(opened, phrase).catch(() => {});
      }
    });
  };

  const follow = (): void => {
    const now = vault.getState().status === 'unlocked';
    if (now === unlocked) return;
    unlocked = now;
    if (now) open(vault.phrase());
    else close();
  };
  vault.subscribe(follow);
  follow();

  return {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
};
