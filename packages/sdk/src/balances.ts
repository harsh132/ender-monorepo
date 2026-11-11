import { formatUnits } from 'ethers';

import { getMeta, setMeta, type SharedSql } from './db';
import type { BalancesEvent, WalletInfo } from './engine/protocol';
import { engineKey, engineStoreKey, normaliseMnemonic } from './keys';
import type { Network } from './networks';
import type { Engine, Store } from './ports';
import type { WalletService } from './session';

/** One token in one RAILGUN bucket. Plain JSON, so that it can cross a Chrome port. */
export type Balance = { token: string; symbol: string; bucket: string; raw: string; amount: string };

export type BalancesState = {
  phase: 'locked' | 'opening' | 'syncing' | 'ready' | 'error';
  railgunAddress: string | null;
  balances: Balance[];
  /** Where `balances` came from: the database before the engine reports, then the engine. */
  source: 'database' | 'engine' | null;
  scan: { status: string; progress: number } | null;
  error: string | null;
  /** From the engine host's ready report. About 0.2 with WebAssembly. */
  msPerHash: number | null;
};

export type BalancesService = Store<BalancesState> &
  WalletService & {
    /** Shows the balances in the wallet database, then starts the engine and scans. Again after an error: a retry. */
    open(db: SharedSql, phrase: string): Promise<void>;
    /** At a reset: the engine deletes its store. */
    reset(): Promise<void>;
  };

export type BalancesOptions = {
  engine: Engine;
  network: Network;
  rpcUrl: string;
  log?: (level: 'log' | 'error', message: string) => void;
};

/**
 * The private balances of one wallet on one network.
 *
 * The proof-of-concept service: it shows the SDK pattern (state, actions, `subscribe`, and
 * platform code only through ports) on the smallest real flow.
 */
export const createBalances = ({ engine, network, rpcUrl, log }: BalancesOptions): BalancesService => {
  let state: BalancesState = {
    phase: 'locked',
    railgunAddress: null,
    balances: [],
    source: null,
    scan: null,
    error: null,
    msPerHash: null,
  };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<BalancesState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };

  let db: SharedSql | null = null;
  let walletId: string | null = null;
  // Balance events can arrive close together; one write at a time keeps the transactions apart.
  let writes = Promise.resolve();
  // The first failed write since the open began. The queue continues, but the open fails.
  let writeFailure: string | null = null;
  // RAILGUN reports a failed scan as an `Incomplete` status and can still resolve the refresh.
  let scanIncomplete = false;
  // Counts open attempts and closes. A write from an earlier attempt may finish during a retry; it
  // must not change the state, or count as the retry's failure. An open from before a close stops.
  let attempt = 0;
  // Set by the engine's `fatal` event: the engine cannot go on in its document. An open that is
  // still running must not move past it, and a new open fails at once. The restart at a lock clears it.
  let fatal: string | null = null;
  // True from an open's first engine command until the engine's restart.
  let engineUsed = false;
  // The stop and restart that a lock started. An open waits for it: no command may reach the old
  // document.
  let restarting: Promise<void> = Promise.resolve();
  /** How long a lock waits for the engine's stop. The new document clears the memory either way. */
  const STOP_MS = 5000;

  const read = async (d: SharedSql, id: string): Promise<Balance[]> => {
    const rows = await d.all<{ bucket: string; token_address: string; raw: string }>(
      'SELECT bucket, token_address, raw FROM private_balances WHERE wallet_id = ? AND chain_id = ? ORDER BY bucket, token_address',
      [id, network.chain.id],
    );
    return rows.map((r) => {
      const t = network.tokens[r.token_address];
      return {
        token: r.token_address,
        symbol: t?.symbol ?? `${r.token_address.slice(0, 6)}…`,
        bucket: r.bucket,
        raw: r.raw,
        amount: t ? formatUnits(BigInt(r.raw), t.decimals) : r.raw,
      };
    });
  };

  const save = async (d: SharedSql, id: string, b: BalancesEvent, mine: number): Promise<void> => {
    const now = Date.now();
    await d.transaction(async (tx) => {
      await tx.run('DELETE FROM private_balances WHERE wallet_id = ? AND chain_id = ? AND bucket = ?', [id, network.chain.id, b.balanceBucket]);
      for (const a of b.erc20Amounts) {
        if (a.amount === 0n) continue;
        await tx.run('INSERT INTO private_balances VALUES (?, ?, ?, ?, ?, ?)', [
          id,
          network.chain.id,
          b.balanceBucket,
          a.tokenAddress.toLowerCase(),
          a.amount.toString(),
          now,
        ]);
      }
    });
    const balances = await read(d, id);
    if (mine === attempt) set({ balances, source: 'engine' });
  };

  engine.onEvent((e) => {
    if (e.event === 'ready') set({ msPerHash: e.report.msPerHash });
    else if (e.event === 'log') log?.(e.level, e.message);
    else if (e.event === 'fatal') {
      fatal = `${e.message} Lock the wallet and unlock it to try again.`;
      // While locked, the next open shows it.
      if (state.phase !== 'locked') set({ phase: 'error', error: fatal });
    }
    else if (e.event === 'merkletreeScan') {
      // A scan goes on after a lock; a locked service shows none of it.
      if (e.chain.id !== network.chain.id || state.phase === 'locked') return;
      if (e.status === 'Incomplete') scanIncomplete = true;
      set({ scan: { status: e.status, progress: e.progress } });
    } else if (e.event === 'balances') {
      const b = e.balances;
      const d = db;
      const id = walletId;
      if (!d || !id || b.railgunWalletID !== id || b.chain.id !== network.chain.id) return;
      const mine = attempt;
      writes = writes
        .then(() => save(d, id, b, mine))
        .catch((err: unknown) => {
          const message = `The balances could not be saved: ${err instanceof Error ? err.message : String(err)}`;
          log?.('error', message);
          if (mine !== attempt) return;
          writeFailure ??= message;
          // During an open, `open` reports it. After one, the shown balances are now stale.
          if (state.phase === 'ready') set({ phase: 'error', error: message });
        });
    }
  });

  /**
   * At a lock: the engine stops (it unloads the wallet and commits and closes its store), and then
   * a new engine document replaces it, so that its keys and decrypted notes leave memory. RAILGUN
   * cannot start again in one document.
   */
  const restartEngine = (): void => {
    if (!engineUsed) return;
    engineUsed = false;
    restarting = restarting.then(async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([engine.send({ type: 'stop' }), new Promise((r) => (timer = setTimeout(r, STOP_MS)))]).catch(() => {});
      clearTimeout(timer);
      engine.restart();
      fatal = null;
    });
  };

  /** At a reset, after the close: the engine deletes its store, and a new document replaces it. */
  const reset = (): Promise<void> => {
    const done = restarting.then(async () => {
      await engine.send({ type: 'reset' });
      engineUsed = false;
      engine.restart();
      fatal = null;
    });
    restarting = done.catch(() => {});
    return done;
  };

  /** Thrown inside an open that a close or a newer open replaced: it stops with no change. */
  const STALE = new Error('stale');

  const open = async (d: SharedSql, phrase: string): Promise<void> => {
    if (state.phase !== 'locked' && state.phase !== 'error') return;
    // A new attempt number stops the earlier attempt's pending writes from touching the state.
    const mine = ++attempt;
    /** Stops this open after a close or a newer open. */
    const current = (): void => {
      if (mine !== attempt) throw STALE;
    };
    /**
     * `current`, and stops at a fatal error. Only after the wait for a restart: the restart that a
     * lock started clears the error, and an unlock that comes during it must not fail on it.
     */
    const alive = (): void => {
      current();
      if (fatal) throw new Error(fatal);
    };
    db = null;
    walletId = null;
    set({ phase: 'opening', error: null, railgunAddress: null, balances: [], source: null, scan: null });
    await writes;
    try {
      current();
      writeFailure = null;
      const mnemonic = normaliseMnemonic(phrase);
      db = d;

      // The cache first: the user sees the last balances before the engine starts.
      const known = await getMeta(d, 'railgun_wallet_id');
      if (known) {
        const railgunAddress = await getMeta(d, 'railgun_address');
        const cached = await read(d, known);
        current();
        walletId = known;
        set({ railgunAddress, balances: cached, source: 'database' });
      }

      // The engine of an earlier lock may still restart.
      await restarting;
      alive();
      engineUsed = true;
      // After each engine command, `alive`: a lock restarts the engine and fails the commands in
      // flight, and nothing may go on to the new document, least of all the phrase.
      await engine.send({ type: 'start', walletSource: 'ender', poiNodeUrls: network.poiNodeUrls, storeKey: engineStoreKey(mnemonic) });
      alive();
      await engine.send({
        type: 'loadProvider',
        networkName: network.name,
        // One provider needs weight 2 to meet the fallback quorum.
        providerConfig: {
          chainId: network.chain.id,
          providers: [{ provider: rpcUrl, priority: 1, weight: 2, maxLogsPerBatch: 1, stallTimeout: 2500 }],
        },
        pollingInterval: 5 * 60_000,
      });
      alive();

      const key = engineKey(mnemonic);
      let info = known
        ? await engine.send<WalletInfo>({ type: 'loadWallet', encryptionKey: key, railgunWalletID: known }).catch(() => null)
        : null;
      // A load that failed because of a lock is no missing wallet.
      alive();
      if (!info) {
        info = await engine.send<WalletInfo>({ type: 'createWallet', encryptionKey: key, mnemonic });
        alive();
        await setMeta(d, 'railgun_wallet_id', info.id);
        await setMeta(d, 'railgun_address', info.railgunAddress);
      }
      alive();
      walletId = info.id;
      set({ railgunAddress: info.railgunAddress, phase: 'syncing' });

      scanIncomplete = false;
      await engine.send({ type: 'refreshBalances', chain: network.chain, walletIds: [info.id] });
      await writes;
      alive();
      if (writeFailure) throw new Error(writeFailure);
      if (scanIncomplete) throw new Error('The scan did not finish. Open the wallet again to retry.');
      set({ phase: 'ready' });
    } catch (e) {
      if (e === STALE || mine !== attempt) return;
      // The fatal error wins: the engine's own failure says less about what to do.
      set({ phase: 'error', error: fatal ?? (e instanceof Error ? e.message : String(e)) });
    }
  };

  /**
   * At a lock: nothing of this wallet stays in the state, and the engine restarts. The promise ends
   * when the balance writes that came before the lock are saved.
   */
  const close = (): Promise<void> => {
    attempt += 1;
    db = null;
    walletId = null;
    set({ phase: 'locked', railgunAddress: null, balances: [], source: null, scan: null, error: null });
    restartEngine();
    return writes;
  };

  return {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open,
    close,
    reset,
  };
};
