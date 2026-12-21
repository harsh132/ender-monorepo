import { formatUnits } from 'ethers';

import { getMeta, setMeta, type SharedSql } from './db';
import type { BalancesEvent, PendingNote, TxidStatus, WalletInfo } from './engine/protocol';
import { engineKey, engineStoreKey, normaliseMnemonic } from './keys';
import { RAILGUN_NETWORKS, shownNetworks, type NetworkInfo, type NetworksState } from './networks';
import type { Engine, Store } from './ports';
import type { WalletService } from './session';
import type { TokensService } from './tokens';

/** One token in one RAILGUN bucket on one network. Plain JSON, so that it can cross a Chrome port. */
export type Balance = {
  /** The network's key. */
  network: string;
  chainId: number;
  token: string;
  symbol: string;
  /** False for a token that the wallet found or the user added: such a token can call itself "USDC". */
  builtIn: boolean;
  bucket: string;
  raw: string;
  amount: string;
};

/** The scans of one network in this unlock. */
export type NetworkScan = {
  /** The network's key. */
  network: string;
  status: 'waiting' | 'scanning' | 'done' | 'error';
  progress: number;
  /** When the last scan of this network that ended well started: the balances have all of the chain up to then. Null: not checked yet, and its balances are the ones that the database kept. */
  checkedAt: number | null;
  /** When the engine last gave this network's balances in this unlock (a scan, or its poller). */
  updatedAt: number | null;
  error: string | null;
  /**
   * How many scans of this network failed in a row, in this unlock. After a failure the service scans
   * the network again by itself, after a wait that doubles each time (`retryMs`). A scan that ends sets it to 0.
   */
  failures: number;
  /**
   * When the newest note that waits on proof of innocence could become spendable, in ms (`etaText`).
   * 0: only proof of innocence is left, with no time to give. Null: no note waits, or no time is
   * known (a shield on a network whose hold was not measured, or a failed read).
   */
  readyAt: number | null;
  /**
   * RAILGUN's TXID queue stopped on this network: the transaction data does not verify, and the
   * proofs of innocence of the wallet's spends wait for it (Canon's Sepolia).
   */
  txidPaused: boolean;
};

/** A scan entry as the service keeps it: `show` adds the rest. */
type ScanEntry = Omit<NetworkScan, 'updatedAt' | 'readyAt' | 'txidPaused'>;

export type BalancesState = {
  /**
   * `syncing`: a network waits for its scan, or scans. `ready`: each scan ended; the error of one
   * network is in its `scans` entry. `error`: the wallet itself failed (the engine, the database).
   */
  phase: 'locked' | 'opening' | 'syncing' | 'ready' | 'error';
  railgunAddress: string | null;
  /** In the order of `scans`. */
  balances: Balance[];
  /** The RAILGUN networks that show, in the order of the network list. */
  scans: NetworkScan[];
  error: string | null;
  /** From the engine host's ready report. About 0.2 with WebAssembly. */
  msPerHash: number | null;
};

export type BalancesService = Store<BalancesState> &
  WalletService & {
    /** Shows the balances in the wallet database, then starts the engine and scans. Again after an error: a retry. */
    open(db: SharedSql, phrase: string, isNew?: boolean): Promise<void>;
    /** Scans each network again, one at a time. Also the user's retry after the error of one network: the waits of the retries start again at the first one. */
    refresh(): Promise<void>;
    /**
     * Loads the network's provider in the engine, as its first scan does, for an engine command that
     * needs the network (a shield). It starts no scan. The wallet must be open.
     */
    loadNetwork(key: string): Promise<void>;
    /** RAILGUN's ID of the open wallet in the engine, once it is loaded. */
    walletId(): string | null;
    /** At a reset: the engine deletes its store. */
    reset(): Promise<void>;
  };

export type BalancesOptions = {
  engine: Engine;
  /** The RAILGUN networks that show are the ones that the service scans, with their RPCs. */
  networks: Store<NetworksState>;
  /** Read only while the vault is unlocked. Never retain the phrase between scans. */
  unlockPhrase?: () => string;
  beforeRestart?: () => Promise<void>;
  /** For the symbols. A token that the list does not have is learned. */
  tokens: Pick<TokensService, 'getState' | 'subscribe' | 'learn'>;
  log?: (level: 'log' | 'error', message: string) => void;
  /** After RAILGUN stops its TXID queue, the trees are compared with the node's at most this often (default 60 s): each check asks the node. */
  sweepMs?: number;
  /** The wait before the first retry of a network's failed scan (default 5 s). It doubles at each failure in a row, to 5 minutes. */
  retryMs?: number;
};

/**
 * How long a new shield waits before proof of innocence can clear it, by chain ID. RAILGUN's config
 * has no such value, so it is measured: Sepolia about 12 minutes (Canon, 2026-11-06). No entry, no time.
 */
// ponytail: Sepolia only. RAILGUN's docs give new shields a 1-hour standby "to begin with", with no
// value for each chain: measure a mainnet before it gets an entry.
const SHIELD_HOLD_MS: Record<number, number> = { 11155111: 12 * 60_000 };

/** The buckets of notes that wait on proof of innocence. */
const PENDING = new Set(['ShieldPending', 'ProofSubmitted', 'MissingInternalPOI', 'MissingExternalPOI']);

/**
 * When the last pending note could clear: a shield at its block time and the hold, any other note
 * at once (it waits on proof of innocence alone). The latest, not the soonest: a note that waits on
 * proof of innocence alone must not hide a new shield's hold. Null when no note has the data. From
 * Canon's `shared/eta.ts`.
 */
const pendingEta = (notes: PendingNote[], holdMs: number | undefined): number | null => {
  let readyAt: number | null = null;
  for (const n of notes) {
    const t = !n.shield ? 0 : holdMs != null && n.at > 0 ? n.at * 1000 + holdMs : null;
    if (t != null && (readyAt == null || t > readyAt)) readyAt = t;
  }
  return readyAt;
};

/** The text for a network's `readyAt`. Null when there is nothing to say. Whole minutes, rounded up. */
export const etaText = (readyAt: number | null, now: number): string | null =>
  readyAt == null ? null : readyAt <= now ? 'Clearing proof of innocence' : `Spendable in about ${Math.ceil((readyAt - now) / 60_000)} min`;

/** The proof-of-innocence aggregator for every network. It is community run, and it sees the queries. */
const POI_NODE_URLS = ['https://ppoi.fdi.network'];

/**
 * How often a loaded network asks its RPC for new RAILGUN events. The poller brings them to the
 * private balance (a shield, a payment) beside a running scan; a refresh waits in the queue behind a
 * first scan, which takes minutes. 30 s: wallet2's value, inside the free RPCs' limits.
 */
const POLL_MS = 30_000;

/**
 * How long a scan waits, after its command ends, for RAILGUN's `Complete`. RAILGUN gives the scan's
 * balances after the command, then reports `Complete`; it does that in 5 to 10 s, it says.
 */
const COMPLETE_MS = 60_000;

/** The longest wait between two tries of a network whose scan fails. */
const RETRY_MAX_MS = 5 * 60_000;


/**
 * RAILGUN's fallback provider config. The ethers quorum is half the total weight: with one or two
 * RPCs, one answer is enough; with three or more, most of them must agree. The next RPC is asked
 * only when one stalls for 2.5 s: ethers counts an error as an answer, so an RPC that refuses a
 * call (many free ones refuse the scan's 500-block `eth_getLogs`) fails it: such a network has RPCs
 * for the scan alone (`scanRpcUrls`).
 */
// ponytail: no failover on an error. RAILGUN builds the provider from this config; a keyed RPC for
// each network is the fix, or a provider of our own if free RPCs must work.
const providerConfig = (n: NetworkInfo) => ({
  chainId: n.chainId,
  providers: (n.scanRpcUrls ?? n.rpcUrls).map((provider, i, all) => ({
    provider,
    priority: i + 1,
    weight: all.length === 1 ? 2 : 1,
    maxLogsPerBatch: 1,
    stallTimeout: 2500,
  })),
});

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

type Row = { chain_id: number; bucket: string; token_address: string; raw: string };

/** The scan queue of an open whose wallet is loaded. */
type Run = { mine: number; id: string; queued: string[]; pumping: Promise<void> | null };

/**
 * The private balances of one wallet on each RAILGUN network that shows.
 *
 * One engine document holds every network. The scans run one at a time (`enqueue` gives the order):
 * the first scan of a network reads its whole RAILGUN history, and in Ender two of them at once ran
 * past RAILGUN's page timeouts and gave wrong balances (wallet2's `sync-queue.ts`). A network that
 * shows later (the testnet setting) joins the queue.
 */
export const createBalances = ({ engine, networks, tokens, unlockPhrase, beforeRestart, log, sweepMs = 60_000, retryMs = 5000 }: BalancesOptions): BalancesService => {
  let state: BalancesState = {
    phase: 'locked',
    railgunAddress: null,
    balances: [],
    scans: [],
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
  // The first failed write since the open began. The service is in error from then on.
  let writeFailure: string | null = null;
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
  /** By network key: the provider load of the engine document. A new document has none. */
  const providers = new Map<string, { urls: string[]; load: Promise<void> }>();
  // RAILGUN reports a failed scan as an `Incomplete` status and can still resolve the refresh.
  const incomplete = new Set<number>();
  /** By chain: the scan that waits for RAILGUN's `Complete`. True at the event; false after `COMPLETE_MS`, or at a lock. */
  const completes = new Map<number, (ok: boolean) => void>();
  /**
   * A wait for the chain's next `Complete`, registered before the scan's command: the event can come
   * before the answer. `result` has no time limit; `arm` starts one once the command ends, as a first
   * scan runs for minutes, and gives the same result.
   */
  const completion = (chainId: number): { result: Promise<boolean>; arm(): Promise<boolean> } => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    let finish!: (ok: boolean) => void;
    const result = new Promise<boolean>((resolve) => {
      finish = (ok) => {
        settled = true;
        clearTimeout(timer);
        if (completes.get(chainId) === finish) completes.delete(chainId);
        resolve(ok);
      };
    });
    completes.get(chainId)?.(false);
    completes.set(chainId, finish);
    return {
      result,
      arm: () => {
        if (!settled) timer = setTimeout(() => finish(false), COMPLETE_MS);
        return result;
      },
    };
  };
  /** The open wallet's rows on every chain, also the ones of networks that do not show. */
  let rows: Row[] = [];
  /** This unlock's scans by network key. A network with no entry has not joined the queue. */
  let scans = new Map<string, ScanEntry>();
  /** By chain ID: when the engine last gave the chain's balances in this open. */
  let updated = new Map<number, number>();
  /** By chain ID: the `readyAt` of the chain's pending notes. */
  let etas = new Map<number, number | null>();
  /** The chain IDs whose TXID queue stopped. */
  let paused = new Set<number>();
  /** The chain IDs with a read of the pending notes that runs. A balance change during it reads again after it. */
  let etaRunning = new Set<number>();
  let etaDirty = new Set<number>();
  /** Counts the engine's `txidStall` events in this unlock (its engine document). */
  let stalls = 0;
  /** The chain IDs whose scan command, with its TXID sync, ended in this unlock: their trees can be compared with the node's. */
  let synced = new Set<number>();
  /** The chain whose scan command runs now: its TXID sync is not over, and its scan checks it at the end. */
  let inFlight: number | null = null;
  /** By chain ID: the newest TXID check. An older answer that comes later is dropped. */
  let txidTurns = new Map<number, number>();
  /** By chain ID: the count of stops when its newest TXID check started. A stop after it needs another check. */
  let txidChecks = new Map<number, number>();
  /** When the last sweep of the trees ran, and the sweep that waits. */
  let sweepAt = 0;
  let sweepTimer: ReturnType<typeof setTimeout> | null = null;
  /** By network key: the retry of a failed scan that waits for its time. */
  const retries = new Map<string, ReturnType<typeof setTimeout>>();
  /** By network key: the failures since the waits last started again (an open, a refresh, a scan that ended). The wait doubles with each. */
  const waits = new Map<string, number>();
  /** At an open, a lock and a refresh: no retry waits, and the waits start again at the first one. */
  const dropRetries = (): void => {
    for (const t of retries.values()) clearTimeout(t);
    retries.clear();
    waits.clear();
  };
  /** The tokens that this unlock tried to learn, as `chainId:address`. */
  let tried = new Set<string>();
  let run: Run | null = null;
  /**
   * The newest pump that has not ended, of this run or of an earlier one. An open waits for it: a
   * scan cannot stop, and a retry after an error has no lock that restarts the engine.
   */
  let pumping: Promise<void> | null = null;

  /** The RAILGUN networks that show, in list order. Null until the network list is open. */
  const wanted = (): NetworkInfo[] | null => {
    const s = networks.getState();
    return s.phase === 'ready' ? shownNetworks(s).filter((n) => n.builtIn && RAILGUN_NETWORKS[n.key]) : null;
  };

  /**
   * Shows the rows and the scans of the networks that show. A token that the list does not have
   * shows its address, and the token list learns it: the symbol shows when the list has it.
   */
  const show = (patch: Partial<BalancesState> = {}): void => {
    const list = wanted() ?? [];
    const t = tokens.getState();
    const balances: Balance[] = [];
    const learn: Array<[NetworkInfo, string]> = [];
    for (const n of list) {
      for (const r of rows) {
        if (r.chain_id !== n.chainId) continue;
        const token = t.tokens.find((k) => k.chainId === n.chainId && k.address === r.token_address);
        balances.push({
          network: n.key,
          chainId: n.chainId,
          token: r.token_address,
          symbol: token?.symbol ?? `${r.token_address.slice(0, 6)}…`,
          builtIn: token?.builtIn ?? false,
          bucket: r.bucket,
          raw: r.raw,
          amount: token ? formatUnits(BigInt(r.raw), token.decimals) : r.raw,
        });
        const id = `${n.chainId}:${r.token_address}`;
        if (!token && t.phase === 'ready' && !tried.has(id)) {
          tried.add(id);
          learn.push([n, r.token_address]);
        }
      }
    }
    const shown = list.map((n) => ({
      ...(scans.get(n.key) ?? { network: n.key, status: 'waiting' as const, progress: 0, checkedAt: null, error: null, failures: 0 }),
      updatedAt: updated.get(n.chainId) ?? null,
      readyAt: etas.get(n.chainId) ?? null,
      txidPaused: paused.has(n.chainId),
    }));
    set({ ...patch, balances, scans: shown });
    // After the set: a learn shows its token through a later one.
    for (const [n, address] of learn) {
      tokens.learn(n.chainId, address).catch((e: unknown) => log?.('error', `The token ${address} on ${n.key} was not learned: ${message(e)}`));
    }
  };

  const setScan = (key: string, patch: Partial<ScanEntry>): void => {
    const now = scans.get(key) ?? { network: key, status: 'waiting' as const, progress: 0, checkedAt: null, error: null, failures: 0 };
    scans.set(key, { ...now, ...patch });
    show();
  };

  const read = (d: SharedSql, id: string): Promise<Row[]> =>
    d.all<Row>('SELECT chain_id, bucket, token_address, raw FROM private_balances WHERE wallet_id = ? ORDER BY bucket, token_address', [id]);

  const save = async (d: SharedSql, id: string, b: BalancesEvent, mine: number): Promise<void> => {
    const now = Date.now();
    await d.transaction(async (tx) => {
      await tx.run('DELETE FROM private_balances WHERE wallet_id = ? AND chain_id = ? AND bucket = ?', [id, b.chain.id, b.balanceBucket]);
      for (const a of b.erc20Amounts) {
        if (a.amount === 0n) continue;
        await tx.run('INSERT INTO private_balances VALUES (?, ?, ?, ?, ?, ?)', [
          id,
          b.chain.id,
          b.balanceBucket,
          a.tokenAddress.toLowerCase(),
          a.amount.toString(),
          now,
        ]);
      }
    });
    const fresh = await read(d, id);
    if (mine !== attempt) return;
    rows = fresh;
    updated.set(b.chain.id, Date.now());
    show();
    readEta(b.chain.id, mine);
  };

  /**
   * The chain's `readyAt`, after a change of its balances: from the engine's pending notes, when the
   * chain has pending rows. A failed read gives no time, never a wrong one.
   */
  const readEta = (chainId: number, mine: number): void => {
    const running = etaRunning;
    const dirty = etaDirty;
    dirty.add(chainId);
    if (running.has(chainId)) return;
    running.add(chainId);
    void (async () => {
      // The loop's last check of `dirty` and the delete from `running` are one step: a change
      // after the last read either finds the read running, or starts a new one.
      try {
        while (dirty.delete(chainId)) {
          const id = run?.id;
          const n = wanted()?.find((m) => m.chainId === chainId);
          const pending = rows.some((r) => r.chain_id === chainId && PENDING.has(r.bucket));
          const notes =
            id && n && pending
              ? await engine.send<PendingNote[]>({ type: 'pendingNotes', networkName: RAILGUN_NETWORKS[n.key]!, walletId: id }).catch(() => null)
              : null;
          if (mine !== attempt) return;
          etas.set(chainId, notes ? pendingEta(notes, SHIELD_HOLD_MS[chainId]) : null);
          show();
        }
      } finally {
        running.delete(chainId);
      }
    })();
  };

  /**
   * After RAILGUN stopped its TXID queue, or at the end of a paused network's scan: the network is
   * paused while its local TXID tree is behind the proof-of-innocence node's. A failed read changes
   * nothing, and only the newest check of a network counts.
   */
  // ponytail: "behind" is compared only after the network's own TXID sync ended in this unlock, so a
  // healthy tree is level with the node or ahead of it (the node validates what the squid gave);
  // a margin is the upgrade if a healthy network shows paused.
  const checkTxid = async (n: NetworkInfo, mine: number): Promise<void> => {
    const turn = (txidTurns.get(n.chainId) ?? 0) + 1;
    txidTurns.set(n.chainId, turn);
    txidChecks.set(n.chainId, stalls);
    const s = await engine.send<TxidStatus>({ type: 'txidStatus', networkName: RAILGUN_NETWORKS[n.key]! }).catch(() => null);
    if (mine !== attempt || txidTurns.get(n.chainId) !== turn || s?.local == null || s.validated == null) return;
    if (s.local < s.validated) paused.add(n.chainId);
    else paused.delete(n.chainId);
    show();
  };

  /**
   * RAILGUN's stop names no network, and a network's poller can stop beside another's scan, or with
   * none. A sweep, at most once in `sweepMs`, checks each network whose TXID sync ended in this
   * unlock and whose last check started before the newest stop. The network that scans at the sweep
   * is checked at the end of its scan.
   */
  const onStall = (): void => {
    stalls += 1;
    if (state.phase === 'locked' || sweepTimer) return;
    const mine = attempt;
    sweepTimer = setTimeout(
      () => {
        sweepTimer = null;
        if (mine !== attempt) return;
        sweepAt = Date.now();
        for (const n of wanted() ?? []) {
          if (synced.has(n.chainId) && n.chainId !== inFlight && (txidChecks.get(n.chainId) ?? 0) < stalls) void checkTxid(n, mine);
        }
      },
      Math.max(0, sweepAt + sweepMs - Date.now()),
    );
  };

  engine.onEvent((e) => {
    if (e.event === 'ready') set({ msPerHash: e.report.msPerHash });
    else if (e.event === 'log') log?.(e.level, e.message);
    else if (e.event === 'txidStall') onStall();
    else if (e.event === 'fatal') {
      fatal = `${e.message} Lock the wallet and unlock it to try again.`;
      // While locked, the next open shows it.
      if (state.phase !== 'locked') set({ phase: 'error', error: fatal });
    } else if (e.event === 'merkletreeScan') {
      // A scan goes on after a lock; a locked service shows none of it.
      if (state.phase === 'locked') return;
      if (e.status === 'Incomplete') incomplete.add(e.chain.id);
      if (e.status === 'Complete') completes.get(e.chain.id)?.(true);
      const n = wanted()?.find((m) => m.chainId === e.chain.id);
      const now = n && scans.get(n.key);
      // `Complete` and `Incomplete` carry no progress (RAILGUN gives 0). RAILGUN repeats a progress
      // many times: a new state only for a change.
      const moved = e.status !== 'Complete' && e.status !== 'Incomplete' && now?.progress !== e.progress;
      if (n && now?.status === 'scanning' && moved) setScan(n.key, { progress: e.progress });
    } else if (e.event === 'balances') {
      // Every loaded network, also one that no longer shows: its rows stay in the database.
      const b = e.balances;
      const d = db;
      const id = walletId;
      if (!d || !id || b.railgunWalletID !== id) return;
      const mine = attempt;
      writes = writes
        .then(() => save(d, id, b, mine))
        .catch((err: unknown) => {
          const text = `The balances could not be saved: ${message(err)}`;
          log?.('error', text);
          if (mine !== attempt) return;
          writeFailure ??= text;
          // The shown balances are stale from now on. A scan that runs stops at its next check.
          set({ phase: 'error', error: writeFailure });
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
    providers.clear();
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
      providers.clear();
      engine.restart();
      fatal = null;
    });
    restarting = done.catch(() => {});
    return done;
  };

  /** Thrown inside an open that a close or a newer open replaced: it stops with no change. */
  const STALE = new Error('stale');
  /** Stops the work of an open after a close or a newer open. */
  const current = (mine: number): void => {
    if (mine !== attempt) throw STALE;
  };
  /**
   * `current`, and stops at a wallet error. Only after the wait for a restart: the restart that a
   * lock started clears a fatal error, and an unlock that comes during it must not fail on it.
   */
  const alive = (mine: number): void => {
    current(mine);
    if (fatal) throw new Error(fatal);
    if (writeFailure) throw new Error(writeFailure);
  };

  /** One load of the network's provider in this engine document, for a scan and for other commands. A failed load can run again. */
  const provider = (n: NetworkInfo): Promise<void> => {
    let p = providers.get(n.key);
    if (!p) {
      const load = engine.send({ type: 'loadProvider', networkName: RAILGUN_NETWORKS[n.key]!, providerConfig: providerConfig(n), pollingInterval: POLL_MS }).then(() => {});
      p = { urls: n.scanRpcUrls ?? n.rpcUrls, load };
      providers.set(n.key, p);
      load.catch(() => {
        if (providers.get(n.key)?.load === load) providers.delete(n.key);
      });
    }
    return p.load;
  };

  /**
   * After a network's own failure: its scan again, after 5 s, 10 s, 20 s and so on to 5 minutes, for
   * as long as the wallet is open. It joins the queue, so no scan runs beside another. Not after the
   * wallet's own failure (the engine, the database): that one needs a lock.
   */
  const retryLater = (r: Run, key: string): void => {
    clearTimeout(retries.get(key));
    const tries = waits.get(key) ?? 0;
    waits.set(key, tries + 1);
    retries.set(
      key,
      setTimeout(() => {
        retries.delete(key);
        const now = scans.get(key);
        // A lock or a newer open, the wallet's own failure, or a refresh that took the network.
        if (run !== r || r.mine !== attempt || state.phase === 'error' || now?.status !== 'error') return;
        const n = wanted()?.find((m) => m.key === key);
        // A network that no longer shows waits, as one whose turn came while it did not show: `onLists` scans it when it shows again.
        if (!n) return void scans.set(key, { ...now, status: 'waiting', error: null });
        enqueue(r, [n]);
        void pump(r);
      }, Math.min(RETRY_MAX_MS, retryMs * 2 ** tries)),
    );
  };

  /** One network: its provider at its first scan, then the scan. Its own error stays in its entry, and the scan runs again later (`retryLater`). */
  const scan = async (r: Run, n: NetworkInfo): Promise<void> => {
    // True once this scan ends: its late `Complete` must not mark a later scan of the network.
    let ended = false;
    setScan(n.key, { status: 'scanning', progress: 0, error: null });
    try {
      await provider(n);
      alive(r.mine);
      incomplete.delete(n.chainId);
      // Before the command: the event can come before its answer.
      const complete = completion(n.chainId);
      // Not the time of its end: a scan can take minutes, and it does not read what came after its start.
      const checkedAt = Date.now();
      inFlight = n.chainId;
      const command = engine.send({ type: 'refreshBalances', chain: { type: 0, id: n.chainId }, walletIds: [r.id] }).finally(() => {
        if (inFlight === n.chainId) inFlight = null;
      });
      // After `Complete`, the command still syncs RAILGUN's transaction IDs (minutes on Ethereum),
      // which the balances do not need: the network is checked at `Complete`. The queue waits for
      // the command, so that no other scan runs beside it.
      void complete.result.then(async (ok) => {
        if (!ok) return;
        await writes;
        if (!ended && r.mine === attempt && !writeFailure && scans.get(n.key)?.status === 'scanning') {
          waits.delete(n.key);
          setScan(n.key, { status: 'done', progress: 1, checkedAt, failures: 0 });
        }
      });
      await command;
      alive(r.mine);
      synced.add(n.chainId);
      // A stop since the network's last check (during this scan, or before it, while a sweep waited
      // and then skipped the scanning network), or a pause: check its tree against the node's. The
      // event names no network: another network's poller can stop too, and the check tells them apart.
      if ((txidChecks.get(n.chainId) ?? 0) < stalls || paused.has(n.chainId)) void checkTxid(n, r.mine);
      if (incomplete.has(n.chainId)) throw new Error('The scan did not finish.');
      if (!(await complete.arm())) throw new Error('The scan ended, but its balances did not come.');
      await writes;
      alive(r.mine);
      waits.delete(n.key);
      setScan(n.key, { status: 'done', progress: 1, checkedAt, failures: 0 });
    } catch (e) {
      // A lock, a fatal error and a failed write end the queue: they are the wallet's.
      if (e === STALE || r.mine !== attempt || fatal || writeFailure) throw e;
      setScan(n.key, { status: 'error', error: message(e), failures: (scans.get(n.key)?.failures ?? 0) + 1 });
      retryLater(r, n.key);
    } finally {
      ended = true;
      // A scan that failed stops its wait.
      completes.get(n.chainId)?.(false);
    }
  };

  /**
   * Queues a scan of each network: the active one, then the ones that hold private balances, then
   * the others, each part in list order. A network that waits or scans keeps its place.
   */
  const enqueue = (r: Run, list: NetworkInfo[]): void => {
    const active = networks.getState().active?.key;
    const rank = (n: NetworkInfo): number => (n.key === active ? 0 : rows.some((x) => x.chain_id === n.chainId) ? 1 : 2);
    for (const n of [0, 1, 2].flatMap((k) => list.filter((m) => rank(m) === k))) {
      if (r.queued.includes(n.key) || scans.get(n.key)?.status === 'scanning') continue;
      r.queued.push(n.key);
      scans.set(n.key, { ...(scans.get(n.key) ?? { network: n.key, progress: 0, checkedAt: null, failures: 0 }), status: 'waiting', error: null });
    }
    show(r.queued.length && state.phase === 'ready' ? { phase: 'syncing' } : {});
  };

  /**
   * Runs the queued scans one at a time. A scan in RAILGUN cannot stop: a lock fails the command
   * that waits for it, and the new engine document starts from what the store kept.
   */
  // ponytail: no time cap per scan. A scan that never ends holds the queue until the next lock; add
  // wallet2's 15-minute cap if a real RPC does that.
  const pump = (r: Run): Promise<void> => {
    if (r.pumping) return r.pumping;
    const job = (async () => {
      // After the assignment below: the end of the job clears it.
      await null;
      try {
        while (run === r && r.queued.length) {
          const key = r.queued.shift();
          // A network that no longer shows is skipped: it waits until it shows again.
          const n = wanted()?.find((m) => m.key === key);
          if (n) await scan(r, n);
        }
      } catch (e) {
        r.pumping = null;
        if (e !== STALE && r.mine === attempt) set({ phase: 'error', error: fatal ?? message(e) });
        return;
      }
      r.pumping = null;
      settle(r);
    })();
    r.pumping = job;
    pumping = job;
    void job.then(() => {
      if (pumping === job) pumping = null;
    });
    return job;
  };

  /**
   * After the queue empties: `ready`. While the network list opens, the phase stays `syncing`; if
   * the list fails, no scan can start until the next unlock, and the phase is `error`.
   */
  const settle = (r: Run): void => {
    if (run !== r || r.pumping || state.phase !== 'syncing') return;
    const n = networks.getState();
    if (n.phase === 'ready') set({ phase: 'ready' });
    else if (n.phase === 'error') set({ phase: 'error', error: n.error ?? 'The network list did not open.' });
  };

  // A loaded provider owns a poller in the shared engine. Only a fresh engine document
  // releases it. Reuse the open database and the engine's persisted trees, as on unlock.
  const changedProvider = (list: NetworkInfo[]) => [...providers].some(([key, loaded]) => {
    const n = list.find((item) => item.key === key);
    if (!n) return true;
    const urls = n.scanRpcUrls ?? n.rpcUrls;
    return urls.length !== loaded.urls.length || urls.some((url, i) => url !== loaded.urls[i]);
  });
  let pendingRestart: number | null = null;
  const reconnect = async (mine: number) => {
    if (!unlockPhrase || pendingRestart === mine) return;
    pendingRestart = mine;
    let expected = mine;
    try {
      await beforeRestart?.();
      const list = wanted();
      if (attempt !== mine || !db || !list || !changedProvider(list)) return;
      const currentDb = db;
      // stop advances the attempt once. A subscriber may lock synchronously
      // when the updating state is published and advance it again.
      expected = mine + 1;
      const drained = stop(true);
      await Promise.all([drained, restarting]);
      if (attempt === expected) await start(currentDb, unlockPhrase(), false, true);
    } catch (e) {
      if (attempt === expected) set({ phase: 'error', error: message(e) });
    } finally {
      if (pendingRestart === mine) pendingRestart = null;
    }
  };

  /** A change of the network list or the token list: the rows again, and a scan of each network that shows and waits. */
  const onLists = (): void => {
    if (state.phase === 'locked') return;
    show();
    const list = wanted();
    if (list && unlockPhrase && changedProvider(list)) {
      void reconnect(attempt);
      return;
    }
    const r = run;
    if (!r || state.phase === 'error') return;
    if (!list) return settle(r);
    // Waiting and in no queue: a network that was not shown when its turn came, or never before.
    const fresh = list.filter((n) => !r.queued.includes(n.key) && (scans.get(n.key)?.status ?? 'waiting') === 'waiting');
    if (!fresh.length) return;
    enqueue(r, fresh);
    void pump(r);
  };
  networks.subscribe(onLists);
  tokens.subscribe(onLists);

  const start = async (d: SharedSql, phrase: string, isNew: boolean, reconnecting: boolean): Promise<void> => {
    // A new attempt number stops the earlier attempt's pending writes from touching the state.
    const mine = ++attempt;
    db = null;
    walletId = null;
    run = null;
    if (!reconnecting) rows = [];
    scans = new Map();
    updated = new Map();
    etas = new Map();
    paused = new Set();
    etaRunning = new Set();
    etaDirty = new Set();
    synced = new Set();
    txidTurns = new Map();
    txidChecks = new Map();
    stalls = 0;
    if (sweepTimer) clearTimeout(sweepTimer);
    sweepTimer = null;
    sweepAt = 0;
    dropRetries();
    tried = new Set();
    if (!reconnecting) set({ phase: 'opening', error: null, railgunAddress: null, balances: [], scans: [] });
    await writes;
    try {
      current(mine);
      writeFailure = null;
      const mnemonic = normaliseMnemonic(phrase);
      db = d;

      // The cache first: the user sees the last balances before the engine starts.
      const known = await getMeta(d, 'railgun_wallet_id');
      if (known) {
        const railgunAddress = await getMeta(d, 'railgun_address');
        const cached = await read(d, known);
        current(mine);
        walletId = known;
        rows = cached;
        show({ railgunAddress });
      }

      // The engine of an earlier lock may still restart.
      await restarting;
      alive(mine);
      // A retry after an error, with no lock: a scan of an earlier queue can still run in this
      // engine document. The retry waits for it, so that two scans never run at once.
      while (pumping) {
        await pumping;
        alive(mine);
      }
      engineUsed = true;
      // After each engine command, `alive`: a lock restarts the engine and fails the commands in
      // flight, and nothing may go on to the new document, least of all the phrase.
      await engine.send({ type: 'start', walletSource: 'ender', poiNodeUrls: POI_NODE_URLS, storeKey: engineStoreKey(mnemonic) });
      alive(mine);

      // The wallet before any network: a network loads its merkletrees into the wallets that are loaded.
      const key = engineKey(mnemonic);
      let info = known
        ? await engine.send<WalletInfo>({ type: 'loadWallet', encryptionKey: key, railgunWalletID: known }).catch(() => null)
        : null;
      // A load that failed because of a lock is no missing wallet.
      alive(mine);
      if (!info) {
        info = await engine.send<WalletInfo>({ type: 'createWallet', encryptionKey: key, mnemonic, isNew });
        alive(mine);
        await setMeta(d, 'railgun_wallet_id', info.id);
        await setMeta(d, 'railgun_address', info.railgunAddress);
      }
      alive(mine);
      walletId = info.id;
      const r: Run = { mine, id: info.id, queued: [], pumping: null };
      run = r;
      show({ railgunAddress: info.railgunAddress, phase: 'syncing' });
      // Until the network list opens, nothing: its open starts the scans.
      enqueue(r, wanted() ?? []);
      await pump(r);
    } catch (e) {
      if (e === STALE || mine !== attempt) return;
      // The fatal error wins: the engine's own failure says less about what to do.
      set({ phase: 'error', error: fatal ?? message(e) });
    }
  };

  const loadNetwork = async (key: string): Promise<void> => {
    const r = run;
    const n = wanted()?.find((m) => m.key === key);
    if (!r || state.phase === 'error') throw new Error('The private balance is not open yet.');
    if (!n) throw new Error('RAILGUN does not run on that network, or it does not show.');
    await provider(n);
    if (r.mine !== attempt) throw new Error('The wallet was locked.');
  };

  const refresh = (): Promise<void> => {
    const r = run;
    const list = wanted();
    if (!r || !list || state.phase === 'error') return Promise.resolve();
    // Each network is scanned now. A network that fails again waits as after its first failure, and
    // its count of failures goes on: who shows the error after some failures shows it at once.
    dropRetries();
    enqueue(r, list);
    return pump(r);
  };

  // A provider restart stays in the same unlocked wallet. Keep the last known
  // rows and address visible while draining writes and stopping the old engine.
  // A real lock (even mid-restart) always clears both immediately.
  const stop = (reconnecting: boolean): Promise<void> => {
    attempt += 1;
    db = null;
    walletId = null;
    run = null;
    if (!reconnecting) rows = [];
    scans = new Map();
    etas = new Map();
    paused = new Set();
    etaRunning = new Set();
    etaDirty = new Set();
    synced = new Set();
    txidTurns = new Map();
    txidChecks = new Map();
    stalls = 0;
    if (sweepTimer) clearTimeout(sweepTimer);
    sweepTimer = null;
    sweepAt = 0;
    dropRetries();
    for (const finish of [...completes.values()]) finish(false);
    restartEngine();
    if (reconnecting) show({ phase: 'opening', error: null });
    else set({ phase: 'locked', railgunAddress: null, balances: [], scans: [], error: null });
    return writes;
  };

  return {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open: async (d, phrase, isNew = false) => {
      if (state.phase === 'locked' || state.phase === 'error') await start(d, phrase, isNew, false);
    },
    refresh,
    loadNetwork,
    walletId: () => run?.id ?? null,
    close: () => stop(false),
    reset,
  };
};
