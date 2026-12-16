import { APP_DB, WALLET_DB, openAppDb, openWalletDb, type SharedSql } from './db';
import { unclosedOf, type Closable, type DeleteSql, type OpenSql, type Store } from './ports';
import type { VaultService } from './vault';

/** A service that needs the unlocked wallet. */
export type WalletService = {
  /**
   * Gets the wallet database and the phrase at each unlock. It reports its own errors in its state.
   * `isNew`: the phrase was made just before this open (`VaultService.create`).
   */
  open(db: SharedSql, phrase: string, isNew?: boolean): Promise<void>;
  /**
   * Forgets what it read at each lock, at once. A call to `open` that still runs must not show
   * anything after it. The promise ends when the writes that the service accepted before the lock
   * are done: the session closes the database after that. It must end, or no later unlock opens.
   */
  close(): void | Promise<void>;
  /** At a reset, after `close`: deletes what the service keeps outside the databases (the engine's store). */
  reset?(): Promise<void>;
};

/** A service on the app database. The same rules as a `WalletService`. */
export type AppService = { open(db: SharedSql): Promise<void>; close(): void | Promise<void> };

export type SessionOptions = {
  vault: VaultService;
  openSql: OpenSql;
  deleteSql: DeleteSql;
  services: WalletService[];
  /**
   * For a host with no secure store that opens before an unlock (the extension): the session also
   * opens the app database at each unlock, with a key from the phrase (`appDbKeyFromPhrase`), and
   * closes it at each lock. A host with such a store opens the app database itself, at start.
   */
  app?: { key: (phrase: string) => string; services: AppService[] };
};

export type SessionState = { status: 'locked' | 'opening' | 'open' | 'error'; error: string | null };

export type SessionService = Store<SessionState> & {
  /**
   * Deletes the wallet from this device: locks, closes the services and the databases, deletes
   * what each service keeps (the engine's store), the wallet database and an app database that the
   * session opens, and then the vault. It works while locked too, for a lost password. The files go
   * first: a failure leaves the vault, and the reset can run again. The balances' reset gives the
   * engine a new document, which RAILGUN needs for another wallet.
   *
   * A host that opens the app database itself keeps it: it holds preferences, under a key that no
   * phrase gives.
   */
  reset(): Promise<void>;
};

/**
 * Follows the vault: at each unlock it opens the wallet database once and gives it to each
 * service; at each lock it closes the services, then the database. The services share the one
 * connection (`SharedSql`).
 */
export const createSession = ({ vault, openSql, deleteSql, services, app }: SessionOptions): SessionService => {
  let state: SessionState = { status: 'locked', error: null };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<SessionState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };

  const all: Array<WalletService | AppService> = [...services, ...(app?.services ?? [])];
  let unlocked = false;
  // Moves at each unlock and lock: an open from before a lock does not open, or closes what it opened.
  let generation = 0;
  let dbs: SharedSql[] = [];
  // The opens and closes of the databases, one at a time: two connections must not migrate at once.
  let queue: Promise<void> = Promise.resolve();

  // Connections whose close failed. They may still be open, and a host can refuse to delete an open
  // file (expo-sqlite does), so a reset closes them again first.
  let unclosed: Closable[] = [];
  const shut = (open: Closable[]) => Promise.all(open.map((d) => d.close().catch(() => void unclosed.push(d))));

  const close = (): void => {
    generation += 1;
    // Each service closes, and its writes end, whatever another one does.
    const drained = Promise.allSettled(
      all.map((s) => {
        try {
          return s.close();
        } catch (e) {
          return Promise.reject(e);
        }
      }),
    );
    const open = dbs;
    dbs = [];
    if (open.length) queue = queue.then(() => drained).then(() => shut(open).then(() => {}));
    set({ status: 'locked', error: null });
  };

  const open = (phrase: string, isNew: boolean): void => {
    const mine = ++generation;
    set({ status: 'opening', error: null });
    queue = queue.then(async () => {
      if (mine !== generation) return;
      const opened: SharedSql[] = [];
      try {
        opened.push(await openWalletDb(openSql, phrase));
        if (app) opened.push(await openAppDb(openSql, app.key(phrase)));
      } catch (e) {
        // An open that failed part way, and whose connection did not close.
        const left = unclosedOf(e);
        if (left) unclosed.push(left);
        await shut(opened);
        // A database key is no secret to show, but it is no message either.
        const message = (e instanceof Error ? e.message : String(e)).replace(/[0-9a-f]{64}/gi, '…');
        if (mine === generation) set({ status: 'error', error: `The ${opened.length ? 'app' : 'wallet'} database did not open: ${message}` });
        return;
      }
      if (mine !== generation) return void (await shut(opened));
      dbs = opened;
      const [wallet, appDb] = opened as [SharedSql, SharedSql | undefined];
      set({ status: 'open' });
      // Not awaited: the balances' open waits for the whole scan, and a lock must not wait for it.
      // A listener can lock during each step, so the check is before each service.
      for (const s of services) {
        if (mine !== generation) return;
        s.open(wallet, phrase, isNew).catch(() => {});
      }
      for (const s of app?.services ?? []) {
        if (mine !== generation) return;
        s.open(appDb!).catch(() => {});
      }
    });
  };

  const follow = (): void => {
    const now = vault.getState().status === 'unlocked';
    if (now === unlocked) return;
    unlocked = now;
    if (now) open(vault.phrase(), vault.takeNew());
    else close();
  };
  vault.subscribe(follow);
  follow();

  const reset = (): Promise<void> => {
    // The lock closes the services at once and queues the close of the databases.
    vault.lock();
    const job = queue.then(async () => {
      // A connection that refuses again stays on the list; if it is still open, the delete fails,
      // and the next reset tries both again.
      const left = unclosed;
      unclosed = [];
      await shut(left);
      for (const s of services) await s.reset?.();
      await deleteSql(WALLET_DB);
      if (app) await deleteSql(APP_DB);
      await vault.destroy();
    });
    queue = job.catch(() => {});
    return job;
  };

  return {
    reset,
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
};
