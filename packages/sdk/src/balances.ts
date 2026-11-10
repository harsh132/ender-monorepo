import { formatUnits } from 'ethers';

import { getMeta, migrate, setMeta, transaction } from './db';
import type { BalancesEvent, WalletInfo } from './engine/protocol';
import { engineKey, engineStoreKey, normaliseMnemonic, walletDbKey } from './keys';
import type { Network } from './networks';
import type { Engine, OpenSql, Sql, Store } from './ports';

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

export type BalancesService = Store<BalancesState> & {
  /** Opens the encrypted wallet database, shows its balances, then starts the engine and scans. */
  open(phrase: string): Promise<void>;
};

export type BalancesOptions = {
  openSql: OpenSql;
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
export const createBalances = ({ openSql, engine, network, rpcUrl, log }: BalancesOptions): BalancesService => {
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

  let db: Sql | null = null;
  let walletId: string | null = null;
  // Balance events can arrive close together; one write at a time keeps the transactions apart.
  let writes = Promise.resolve();
  // The first failed write since the open began. The queue continues, but the open fails.
  let writeFailure: string | null = null;
  // RAILGUN reports a failed scan as an `Incomplete` status and can still resolve the refresh.
  let scanIncomplete = false;
  // Counts open attempts. A write from an earlier attempt may finish during a retry; it must not
  // change the state, or count as the retry's failure.
  let attempt = 0;
  // Set by the engine's `fatal` event: the engine cannot go on in this session. An open that is
  // still running must not move past it, and a new open fails at once.
  let fatal: string | null = null;

  const read = async (d: Sql, id: string): Promise<Balance[]> => {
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

  const save = async (d: Sql, id: string, b: BalancesEvent, mine: number): Promise<void> => {
    const now = Date.now();
    await transaction(d, async () => {
      await d.run('DELETE FROM private_balances WHERE wallet_id = ? AND chain_id = ? AND bucket = ?', [id, network.chain.id, b.balanceBucket]);
      for (const a of b.erc20Amounts) {
        if (a.amount === 0n) continue;
        await d.run('INSERT INTO private_balances VALUES (?, ?, ?, ?, ?, ?)', [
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
      fatal = `${e.message} Restart the app to open the wallet again.`;
      set({ phase: 'error', error: fatal });
    }
    else if (e.event === 'merkletreeScan') {
      if (e.chain.id !== network.chain.id) return;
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

  const open = async (phrase: string): Promise<void> => {
    if (state.phase !== 'locked' && state.phase !== 'error') return;
    if (fatal) {
      set({ phase: 'error', error: fatal });
      return;
    }
    /** Throws the fatal error if it came while this open waited. */
    const alive = (): void => {
      if (fatal) throw new Error(fatal);
    };
    // A retry can come with another phrase: nothing of the previous attempt may stay. A new
    // attempt number stops its pending writes from touching the state; they drain into its own
    // database, which then closes.
    attempt += 1;
    const previous = db;
    db = null;
    walletId = null;
    set({ phase: 'opening', error: null, railgunAddress: null, balances: [], source: null, scan: null });
    await writes;
    writeFailure = null;
    await previous?.close().catch(() => {});
    try {
      const mnemonic = normaliseMnemonic(phrase);
      const d = await openSql('wallet', walletDbKey(mnemonic));
      await migrate(d);
      db = d;

      // The cache first: the user sees the last balances before the engine starts.
      const known = await getMeta(d, 'railgun_wallet_id');
      if (known) {
        walletId = known;
        set({ railgunAddress: await getMeta(d, 'railgun_address'), balances: await read(d, known), source: 'database' });
      }

      await engine.send({ type: 'start', walletSource: 'ender', poiNodeUrls: network.poiNodeUrls, storeKey: engineStoreKey(mnemonic) });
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

      const key = engineKey(mnemonic);
      let info = known
        ? await engine.send<WalletInfo>({ type: 'loadWallet', encryptionKey: key, railgunWalletID: known }).catch(() => null)
        : null;
      if (!info) {
        info = await engine.send<WalletInfo>({ type: 'createWallet', encryptionKey: key, mnemonic });
        await setMeta(d, 'railgun_wallet_id', info.id);
        await setMeta(d, 'railgun_address', info.railgunAddress);
      }
      walletId = info.id;
      alive();
      set({ railgunAddress: info.railgunAddress, phase: 'syncing' });

      scanIncomplete = false;
      await engine.send({ type: 'refreshBalances', chain: network.chain, walletIds: [info.id] });
      await writes;
      if (writeFailure) throw new Error(writeFailure);
      if (scanIncomplete) throw new Error('The scan did not finish. Open the wallet again to retry.');
      alive();
      set({ phase: 'ready' });
    } catch (e) {
      // The fatal error wins: the engine's own failure says less about what to do.
      set({ phase: 'error', error: fatal ?? (e instanceof Error ? e.message : String(e)) });
    }
  };

  return {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open,
  };
};
