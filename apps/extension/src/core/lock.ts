/**
 * The lock while a transaction runs. A lock stops a proof, and it can cut the request of a send: the
 * pages ask the user first. "Lock when it ends" lives here and not in a page, as the page can close
 * before the end. The mock wallet uses it too.
 */
import type { Store } from '@ender/sdk';

export type LockState = {
  /**
   * What a lock would interrupt. `proving`: nothing is sent yet, and a lock stops it. `sending`: it
   * is on its way, and can still go through after a lock. Null: nothing. A transaction that waits for
   * a block needs no open wallet.
   */
  running: 'proving' | 'sending' | null;
  /** The wallet locks when what runs ends. */
  waits: boolean;
};

export type Locker = Store<LockState> & {
  /** Locks when the wallet's own transaction and the sites' ones are sent, or failed: at once if nothing runs. */
  whenDone(): void;
  /** Takes `whenDone` back. */
  keepOpen(): void;
};

/** `own`: the wallet's own transaction. `sites`: how many approved transactions of sites are on their way. */
export const createLocker = ({ own, sites, vault }: { own: Store<{ phase: string }>; sites: Store<{ sending: number }>; vault: Store<{ status: string }> & { lock(): void } }): Locker => {
  const runs = (): LockState['running'] => {
    const { phase } = own.getState();
    return phase === 'proving' ? 'proving' : phase === 'sending' || sites.getState().sending > 0 ? 'sending' : null;
  };
  let state: LockState = { running: runs(), waits: false };
  const listeners = new Set<() => void>();
  const set = (next: LockState): void => {
    if (next.running === state.running && next.waits === state.waits) return;
    state = next;
    for (const l of [...listeners]) l();
  };
  const check = (): void => {
    const running = runs();
    const unlocked = vault.getState().status === 'unlocked';
    const ends = state.waits && unlocked && !running;
    // A lock of any kind ends the wait: the next unlock starts with none.
    set({ running, waits: state.waits && unlocked && !ends });
    if (ends) vault.lock();
  };
  own.subscribe(check);
  sites.subscribe(check);
  vault.subscribe(check);
  return {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    whenDone: () => {
      set({ ...state, waits: true });
      check();
    },
    keepOpen: () => set({ ...state, waits: false }),
  };
};
