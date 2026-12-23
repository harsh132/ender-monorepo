import { Interface, isError, type AbstractProvider } from 'ethers';

import type { AccountsService } from './accounts';
import type { SharedSql } from './db';
import { nativeAsset, shownNetworks, type NetworkInfo, type NetworksState } from './networks';
import type { Store } from './ports';
import { providerFor } from './rpc';
import type { WalletService } from './session';
import type { ListedToken, TokensState } from './tokens';
import type { TransportState } from './transport';

/**
 * One asset of one address on one network. Plain JSON, so that it can cross a Chrome port.
 *
 * A read that failed is never 0: "0" tells the user that the funds are gone. `raw` is the last read
 * that worked, and `error` says that the last live read did not.
 */
export type AssetBalance = {
  /** The network's key. A row carries its network: ETH on two networks is two assets. */
  network: string;
  chainId: number;
  /** Lower case. */
  address: string;
  /** Lower case; null for the network's native currency. */
  token: string | null;
  symbol: string;
  name: string;
  decimals: number;
  /**
   * False for custom native units or an added token. For a contract, show its address
   * alongside its claimed symbol since another token can use the same symbol.
   */
  builtIn: boolean;
  /** Base units, from the last read that worked. Null: no read has worked, which is not 0. */
  raw: string | null;
  /** When `raw` was read, in ms. */
  readAt: number | null;
  /** The last live read failed, in words for the user: `raw` is older. */
  error: string | null;
};

export type PublicBalancesState = {
  /** `loading`: the cache shows, and a live read runs. */
  phase: 'locked' | 'loading' | 'ready';
  /**
   * The networks whose last live read gave nothing: no answer in time, or only errors. `error` is in
   * words for the user. The service reads each one again by itself. Such a network does not hold
   * the phase at `loading`, and its rows are not 0: they keep the last read that worked, or null.
   * `mixnet`: the requests go through a mixnet that was not connected, so the network is not the cause.
   */
  failed: Array<{ network: string; error: string; mixnet: boolean }>;
  /** The networks whose live read still runs, for as long as the phase is `loading`. */
  reading: string[];
  /**
   * Every address on every network that the wallet shows, in the list's order: by network, then
   * by address, the native currency first. A filter by network or token is the UI's.
   */
  balances: AssetBalance[];
};

export type PublicBalancesService = Store<PublicBalancesState> &
  WalletService & {
    /** A live read of every network now: after a send, or when the user asks. */
    refresh(): Promise<void>;
  };

const ERC20 = new Interface(['function balanceOf(address) view returns (uint256)']);

/** Multicall3: the same address on every built-in network (each mainnet RPC of the list checked on 2026-12-23). */
const MULTICALL = '0xca11bde05977b3631167028862be2a173976ca11';
const MULTICALL3 = new Interface([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] results)',
  'function getEthBalance(address addr) view returns (uint256 balance)',
]);
/** The most balances in one call: an RPC limits the gas of an `eth_call`. */
const PER_CALL = 100;

/** `tokens.address` for the native currency: half of a primary key, and SQLite NULLs are not equal. */
const NATIVE = 'native';

/** RPC errors are for a developer. A failed read is a failed read: the funds did not move. */
const describe = (e: unknown): string => {
  const m = e instanceof Error ? e.message : String(e);
  if (/rate limit|too many requests|-32005|429/i.test(m)) return 'The network refuses too many requests. The balance can be old.';
  if (/failed to fetch|network request failed|econnrefused|enotfound|offline/i.test(m)) return 'The network did not answer. This is the last balance read.';
  if (/timed? ?out|timeout|socket/i.test(m)) return 'The network was too slow. The balance can be old.';
  return 'The balance did not refresh. It can be old.';
};

type Asset = Pick<AssetBalance, 'token' | 'symbol' | 'name' | 'decimals' | 'builtIn'>;

const assetsOf = (n: NetworkInfo, tokens: ListedToken[]): Asset[] => [
  { token: null, ...nativeAsset(n) },
  ...tokens
    .filter((t) => t.chainId === n.chainId)
    .map((t) => ({ token: t.address, symbol: t.symbol, name: t.name, decimals: t.decimals, builtIn: t.builtIn })),
];

/** One balance of one address, in base units. */
export const read = async (provider: AbstractProvider, token: string | null, address: string): Promise<bigint> => {
  if (!token) return provider.getBalance(address);
  const data = await provider.call({ to: token, data: ERC20.encodeFunctionData('balanceOf', [address]) });
  return ERC20.decodeFunctionResult('balanceOf', data)[0] as bigint;
};

/** The call itself did not run (no Multicall3 there, out of gas), so each balance alone can still work. Not an RPC that is down, slow or refuses more requests. */
const notRun = (e: unknown): boolean =>
  isError(e, 'BAD_DATA') || isError(e, 'CALL_EXCEPTION') || (isError(e, 'UNKNOWN_ERROR') && !/rate limit|too many requests|-32005|429/i.test(e.message));

/**
 * The balances of one address, in the order of `tokens`: one request (Multicall3), where a network
 * needed one for each three tokens. What that call cannot read is read alone: on a network with no
 * Multicall3, everything; else a token that fails, or the ones after a token that used all the gas.
 * `multicall`: what is known of the network. A missing contract is noted there, so that the next read does not ask.
 */
export const readAll = async (provider: AbstractProvider, tokens: Array<string | null>, address: string, multicall = { missing: false }): Promise<Array<PromiseSettledResult<bigint>>> => {
  if (tokens.length > PER_CALL) {
    const parts = [];
    for (let i = 0; i < tokens.length; i += PER_CALL) parts.push(readAll(provider, tokens.slice(i, i + PER_CALL), address, multicall));
    return (await Promise.all(parts)).flat();
  }
  let together: Array<bigint | null> = tokens.map(() => null);
  if (!multicall.missing) try {
    const calls = tokens.map((t) => ({
      target: t ?? MULTICALL,
      allowFailure: true,
      callData: t ? ERC20.encodeFunctionData('balanceOf', [address]) : MULTICALL3.encodeFunctionData('getEthBalance', [address]),
    }));
    const data = await provider.call({ to: MULTICALL, data: MULTICALL3.encodeFunctionData('aggregate3', [calls]) });
    if (data === '0x') multicall.missing = true;
    const results = multicall.missing ? [] : MULTICALL3.decodeFunctionResult('aggregate3', data)[0] as Array<{ success: boolean; returnData: string }>;
    together = tokens.map((_, i) => {
      const r = results[i];
      // No data, or not a number: not a balance, and never 0.
      return r?.success && r.returnData.length >= 66 ? (ERC20.decodeFunctionResult('balanceOf', r.returnData)[0] as bigint) : null;
    });
  } catch (reason) {
    if (!notRun(reason)) return tokens.map(() => ({ status: 'rejected', reason }));
  }
  return Promise.allSettled(together.map((value, i) => value ?? read(provider, tokens[i]!, address)));
};

/** How long a network's read can take, by where the requests go: a mixnet is slower. In ms. */
export type ReadLimits = {
  /** After this time with no answer, the next RPC of the network is asked too. */
  stall: number;
  /** After this time, the network's read failed. An answer that comes later still counts. */
  read: number;
};
const DIRECT: ReadLimits = { stall: 3_000, read: 15_000 };
const MIXNET: ReadLimits = { stall: 10_000, read: 30_000 };
/** The time for a mixnet to connect does not count in `read`, up to this limit. */
const CONNECT_MS = 120_000;
/** A network that failed is read again after this time, which doubles at each failure in a row. */
const RETRY_MS = 15_000;
const RETRY_MAX_MS = 300_000;

type Cached = Map<string, { raw: string; readAt: number }>;
const cacheKey = (address: string, token: string | null) => `${address}:${token ?? NATIVE}`;

/**
 * The public balances of the wallet's addresses on every network that it shows: Ender's balance
 * reads and cache (`src/lib/balances/` in ender-wallet), on all networks at once. Each network has
 * its own read: its cache shows first, then its live read replaces its rows when it ends, so a slow
 * or dead network holds back no other.
 *
 * The addresses are the book's live ones, and index 0 when the book does not list it: the vault
 * names index 0, and it can hold funds before the book has a row. Nothing is read before the network
 * list and the token list are open: the reads would give the addresses to RPCs that the user may not
 * use. A change reads again only the networks that it changes (their RPCs, their tokens, or the
 * addresses); `refresh` reads every one. A change of the RPC mode reads again the networks that have
 * not answered: a request that waits in a mixnet does not end when the user chooses direct RPC.
 *
 * A network has a time limit (`ReadLimits`): at its end the network is in `failed`, and is read again
 * later. One read is one request for each address, not one for all of them: the RPC is not told that
 * the addresses are one wallet's.
 *
 * ponytail: each live read tells each network's RPC that the addresses are in use, at unlock and at
 * each refresh; an RPC that hides the user (Tor, a private relay) is the fix.
 */
export const createPublicBalances = ({
  networks,
  accounts,
  tokens,
  rpc,
  limits = {},
  retryMs = RETRY_MS,
}: {
  networks: Store<NetworksState>;
  accounts: AccountsService;
  tokens: Store<TokensState>;
  /** Where the requests go (`createTransport`); none: direct. */
  rpc?: Store<Pick<TransportState, 'mode' | 'nox'>>;
  limits?: { direct?: ReadLimits; mixnet?: ReadLimits };
  retryMs?: number;
}): PublicBalancesService => {
  let state: PublicBalancesState = { phase: 'locked', balances: [], failed: [], reading: [] };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<PublicBalancesState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };

  const mixed = (): boolean => (rpc?.getState().mode ?? 'direct') !== 'direct';
  const limit = (): ReadLimits => (mixed() ? (limits.mixnet ?? MIXNET) : (limits.direct ?? DIRECT));
  const connecting = (): boolean => mixed() && ['off', 'booting'].includes(rpc!.getState().nox);

  /** A network's read: what it depends on, its rows, and whether its live read has ended. */
  type Read = {
    key: string;
    rows: AssetBalance[];
    /** It ended, well or not. */
    done: boolean;
    /** It failed: why, in words for the user. */
    error: string | null;
    /** It failed with the mixnet not connected. */
    mixnet: boolean;
    /** How many failed in a row before this one, since the last read that the user can see. */
    failures: number;
    /** Reads the network again now. `quiet`: the state stays as it is until the answer. */
    again(quiet: boolean): Promise<void>;
    /** Another read replaces it, or none is needed: no timer and no request of it stays. */
    stop(): void;
  };
  /** `reads`: by network key, the networks that show. */
  type Session = { db: SharedSql; offs: Array<() => void>; reads: Map<string, Read> };
  let session: Session | null = null;
  /** By RPCs: the networks that the user added and that have no Multicall3. A built-in network has it: an answer that says no is an RPC's mistake. */
  const multicalls = new Map<string, { missing: boolean }>();
  /** The cache writes, which a lock waits for. */
  let writes: Promise<unknown> = Promise.resolve();

  const addressesOf = (): string[] => {
    const book = accounts.getState().accounts;
    const live = book.filter((a) => !a.archived).map((a) => a.address);
    if (book.some((a) => a.index === 0)) return live;
    try {
      return [accounts.signer(0).address.toLowerCase(), ...live];
    } catch {
      // The book is not open yet: its change reads again.
      return live;
    }
  };

  const readCache = async (db: SharedSql, chainId: number, addresses: string[]): Promise<Cached> => {
    const cached: Cached = new Map();
    if (!addresses.length) return cached;
    const rows = await db.all<{ wallet_address: string; token_address: string; raw: string; fetched_at: number }>(
      `SELECT wallet_address, token_address, raw, fetched_at FROM balances
        WHERE chain_id = ? AND wallet_address IN (${addresses.map(() => '?').join(', ')})`,
      [chainId, ...addresses],
    );
    for (const r of rows) cached.set(`${r.wallet_address}:${r.token_address}`, { raw: r.raw, readAt: r.fetched_at });
    return cached;
  };

  /**
   * Only the reads that worked. A balance row refers to its token row: this writes the rows of the
   * native currency and the built-in tokens; a token that the user added has the row that `tokens`
   * wrote. A balance is written only while its token row is there, so a read that ends during a
   * remove does not bring the token back.
   */
  const writeCache = (db: SharedSql, n: NetworkInfo, reads: AssetBalance[]) =>
    db.transaction(async (tx) => {
      for (const r of reads) {
        const token = r.token ?? NATIVE;
        // Custom native currencies also need their own row to cache balances.
        if (r.token === null || r.builtIn) {
          await tx.run(
            `INSERT INTO tokens (chain_id, address, symbol, name, decimals, logo_uri, metadata, updated_at)
             VALUES (?, ?, ?, ?, ?, NULL, '{}', ?)
             ON CONFLICT (chain_id, address) DO UPDATE SET
               symbol = excluded.symbol, name = excluded.name,
               decimals = CASE WHEN tokens.metadata = '{}' THEN excluded.decimals ELSE tokens.decimals END, updated_at = excluded.updated_at`,
            [n.chainId, token, r.symbol, r.name, r.decimals, r.readAt],
          );
        }
        await tx.run(
          `INSERT INTO balances (wallet_address, chain_id, token_address, raw, fetched_at)
           SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM tokens WHERE chain_id = ? AND address = ?)
           ON CONFLICT (wallet_address, chain_id, token_address) DO UPDATE SET raw = excluded.raw, fetched_at = excluded.fetched_at`,
          [r.address, n.chainId, token, r.raw, r.readAt, n.chainId, token],
        );
      }
    });

  /** The rows of the networks that show, in the list's order. Loading while a live read runs. */
  const show = (s: Session): void => {
    if (session !== s) return;
    const nets = shownNetworks(networks.getState()).filter((n) => s.reads.has(n.key));
    set({
      phase: [...s.reads.values()].every((r) => r.done) ? 'ready' : 'loading',
      balances: nets.flatMap((n) => s.reads.get(n.key)!.rows),
      failed: nets.flatMap((n) => {
        const { error, mixnet } = s.reads.get(n.key)!;
        return error === null ? [] : [{ network: n.key, error, mixnet }];
      }),
      reading: nets.filter((n) => !s.reads.get(n.key)!.done).map((n) => n.key),
    });
  };

  /** One network: its cache first, then its live read. A newer read of the network, or a lock, drops it. */
  const readNetwork = async (s: Session, n: NetworkInfo, key: string, addresses: string[], assets: Asset[], quiet = false): Promise<void> => {
    const before = s.reads.get(n.key);
    before?.stop();
    let ended = (): void => {};
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let provider: AbstractProvider | null = null;
    const r: Read = {
      key,
      // The earlier rows stay until the cache gives new ones.
      rows: before?.rows ?? [],
      done: quiet,
      error: quiet ? (before?.error ?? null) : null,
      mixnet: quiet && !!before?.mixnet,
      failures: quiet && before?.error ? before.failures + 1 : 0,
      again: (q) => readNetwork(s, n, key, addresses, assets, q),
      stop: () => {
        if (stopped) return;
        stopped = true;
        clearTimeout(timer);
        provider?.destroy();
        ended();
      },
    };
    s.reads.set(n.key, r);
    const current = () => session === s && s.reads.get(n.key) === r;
    // The writes of an earlier read first, so that the cache has them.
    await writes;
    const cached = await readCache(s.db, n.chainId, addresses).catch((): Cached => new Map());
    if (!current()) return;
    /** A row for each address and asset: `i` is the address's index, `j` the asset's. */
    const rows = (value: (address: string, a: Asset, i: number, j: number) => AssetBalance) =>
      addresses.flatMap((ad, i) => assets.map((a, j) => value(ad, a, i, j)));
    const fromCache = (address: string, a: Asset, error: string | null): AssetBalance => {
      const c = cached.get(cacheKey(address, a.token));
      return { network: n.key, chainId: n.chainId, address, ...a, raw: c?.raw ?? null, readAt: c?.readAt ?? null, error };
    };
    if (!quiet) r.rows = rows((ad, a) => fromCache(ad, a, null));
    show(s);

    /** The read gave nothing. The rows say it too, and the network is read again later. */
    const fail = (error: string): void => {
      r.done = true;
      r.error = error;
      r.mixnet = mixed() && rpc!.getState().nox !== 'ready';
      r.rows = r.rows.map((b) => ({ ...b, error }));
      clearTimeout(timer);
      timer = setTimeout(() => void r.again(true).catch(() => {}), Math.min(RETRY_MAX_MS, retryMs * 2 ** r.failures));
      show(s);
      ended();
    };
    provider = providerFor(n, limit().stall);
    // The limit is asked at each step: the user can change the mode, and the mixnet can still connect.
    const watch = (last: number, waited: number, connected: number): void => {
      const step = Math.max(10, Math.min(500, limit().read / 10));
      timer = setTimeout(() => {
        const now = Date.now();
        if (connecting()) waited += now - last;
        else connected += now - last;
        if (connected >= limit().read) fail('The network was too slow. The balance can be old.');
        else if (waited >= CONNECT_MS) fail('The mixnet did not connect yet. The balance can be old.');
        else watch(now, waited, connected);
      }, step);
    };
    watch(Date.now(), 0, 0);

    const live = async (p: AbstractProvider): Promise<void> => {
      const where = `${n.chainId} ${n.rpcUrls.join(' ')}`;
      const multicall = multicalls.get(where) ?? { missing: false };
      if (!n.builtIn) multicalls.set(where, multicall);
      const results = await Promise.all(addresses.map((ad) => readAll(p, assets.map((a) => a.token), ad, multicall)));
      if (stopped || !current()) return;
      const at = Date.now();
      const good: AssetBalance[] = [];
      const answer = rows((ad, a, i, j) => {
        const result = results[i]![j]!;
        if (result.status === 'rejected') return fromCache(ad, a, describe(result.reason));
        const row: AssetBalance = { network: n.key, chainId: n.chainId, address: ad, ...a, raw: result.value.toString(), readAt: at, error: null };
        good.push(row);
        return row;
      });
      // Only errors: nothing answered. One token that fails says it in its own row.
      if (answer.length && !good.length) return fail(answer[0]!.error!);
      clearTimeout(timer);
      r.rows = answer;
      r.done = true;
      r.error = null;
      r.failures = 0;
      show(s);
      // A cache: a failed write loses nothing that the next read does not give again.
      writes = writes.then(() => writeCache(s.db, n, good)).catch(() => {});
      ended();
    };
    await new Promise<void>((resolve) => {
      ended = resolve;
      // It can answer after its limit: `fail` ended the wait, and the answer still shows.
      void live(provider!).finally(() => provider!.destroy());
    });
  };

  const stopAll = (s: Session): void => {
    for (const r of s.reads.values()) r.stop();
    s.reads.clear();
  };

  /**
   * Reads each network whose RPCs, tokens or addresses changed, or each one (`all`: a refresh). A
   * change on one network reads no other: each read tells a network's RPC that the addresses are in
   * use. Ends when the reads that it started end.
   */
  const load = (s: Session, all = false): Promise<void> => {
    if (networks.getState().phase !== 'ready' || tokens.getState().phase !== 'ready') {
      stopAll(s);
      set({ phase: 'loading', balances: [], failed: [], reading: [] });
      return Promise.resolve();
    }
    const nets = shownNetworks(networks.getState());
    const listed = tokens.getState().tokens;
    const addresses = addressesOf();
    let changed = false;
    for (const k of [...s.reads.keys()]) {
      if (nets.some((n) => n.key === k)) continue;
      s.reads.get(k)!.stop();
      changed = s.reads.delete(k);
    }
    const started = nets.flatMap((n) => {
      const assets = assetsOf(n, listed);
      const key = JSON.stringify([n.rpcUrls, n.nativeCurrency, assets.map((a) => [a.token, a.decimals]), addresses]);
      if (!all && s.reads.get(n.key)?.key === key) return [];
      return [readNetwork(s, n, key, addresses, assets)];
    });
    // Nothing changed (a rename): the state stays the same object.
    if (changed || started.length) show(s);
    return Promise.all(started).then(() => {});
  };

  const follow = (s: Session) => (): void => {
    if (session === s) void load(s);
  };

  /** The networks with no answer are read again when the way to them changes: another mode, or a mixnet that connected. */
  const followRpc = (s: Session): (() => void) => {
    if (!rpc) return () => {};
    let last = rpc.getState();
    return rpc.subscribe(() => {
      const now = rpc.getState();
      const { mode, nox } = last;
      last = now;
      if (session !== s) return;
      const connected = now.nox === 'ready' && nox !== 'ready';
      if (now.mode === mode && !connected) return;
      for (const r of [...s.reads.values()]) {
        // A read that waits for the mixnet goes on when it connects.
        if (r.error !== null || (!r.done && now.mode !== mode)) void r.again(r.done).catch(() => {});
      }
    });
  };

  return {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open: (db) => {
      session?.offs.forEach((off) => off());
      if (session) stopAll(session);
      const s: Session = { db, offs: [], reads: new Map() };
      session = s;
      s.offs = [networks.subscribe(follow(s)), accounts.subscribe(follow(s)), tokens.subscribe(follow(s)), followRpc(s)];
      return load(s);
    },
    close: () => {
      const s = session;
      session = null;
      s?.offs.forEach((off) => off());
      if (s) stopAll(s);
      set({ phase: 'locked', balances: [], failed: [], reading: [] });
      return writes.then(() => {});
    },
    refresh: () => (session ? load(session, true) : Promise.reject(new Error('Unlock the wallet first.'))),
  };
};
