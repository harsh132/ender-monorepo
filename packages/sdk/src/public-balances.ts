import { Interface, type AbstractProvider } from 'ethers';

import type { AccountsService } from './accounts';
import type { SharedSql } from './db';
import { nativeAsset, shownNetworks, type NetworkInfo, type NetworksState } from './networks';
import type { Store } from './ports';
import { providerFor } from './rpc';
import type { WalletService } from './session';
import type { ListedToken, TokensState } from './tokens';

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
 * addresses); `refresh` reads every one.
 *
 * ponytail: each live read tells each network's RPC that the addresses are in use, at unlock and at
 * each refresh; an RPC that hides the user (Tor, a private relay) is the fix.
 */
export const createPublicBalances = ({
  networks,
  accounts,
  tokens,
}: {
  networks: Store<NetworksState>;
  accounts: AccountsService;
  tokens: Store<TokensState>;
}): PublicBalancesService => {
  let state: PublicBalancesState = { phase: 'locked', balances: [] };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<PublicBalancesState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };

  /** A network's read: what it depends on, its rows, and whether its live read has ended. */
  type Read = { key: string; rows: AssetBalance[]; done: boolean };
  /** `reads`: by network key, the networks that show. */
  type Session = { db: SharedSql; offs: Array<() => void>; reads: Map<string, Read> };
  let session: Session | null = null;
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
    set({ phase: [...s.reads.values()].every((r) => r.done) ? 'ready' : 'loading', balances: nets.flatMap((n) => s.reads.get(n.key)!.rows) });
  };

  /** One network: its cache first, then its live read. A newer read of the network, or a lock, drops it. */
  const readNetwork = async (s: Session, n: NetworkInfo, key: string, addresses: string[], assets: Asset[]): Promise<void> => {
    // The earlier rows stay until the cache gives new ones.
    const r: Read = { key, rows: s.reads.get(n.key)?.rows ?? [], done: false };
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
    r.rows = rows((ad, a) => fromCache(ad, a, null));
    show(s);

    const provider = providerFor(n);
    try {
      const results = await Promise.all(addresses.map((ad) => Promise.allSettled(assets.map((a) => read(provider, a.token, ad)))));
      if (!current()) return;
      const at = Date.now();
      const good: AssetBalance[] = [];
      r.rows = rows((ad, a, i, j) => {
        const result = results[i]![j]!;
        if (result.status === 'rejected') return fromCache(ad, a, describe(result.reason));
        const live: AssetBalance = { network: n.key, chainId: n.chainId, address: ad, ...a, raw: result.value.toString(), readAt: at, error: null };
        good.push(live);
        return live;
      });
      r.done = true;
      show(s);
      // A cache: a failed write loses nothing that the next read does not give again.
      if (good.length) writes = writes.then(() => writeCache(s.db, n, good)).catch(() => {});
    } finally {
      provider.destroy();
    }
  };

  /**
   * Reads each network whose RPCs, tokens or addresses changed, or each one (`all`: a refresh). A
   * change on one network reads no other: each read tells a network's RPC that the addresses are in
   * use. Ends when the reads that it started end.
   */
  const load = (s: Session, all = false): Promise<void> => {
    if (networks.getState().phase !== 'ready' || tokens.getState().phase !== 'ready') {
      s.reads.clear();
      set({ phase: 'loading', balances: [] });
      return Promise.resolve();
    }
    const nets = shownNetworks(networks.getState());
    const listed = tokens.getState().tokens;
    const addresses = addressesOf();
    let changed = false;
    for (const k of [...s.reads.keys()]) {
      if (!nets.some((n) => n.key === k)) changed = s.reads.delete(k);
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

  return {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open: (db) => {
      session?.offs.forEach((off) => off());
      const s: Session = { db, offs: [], reads: new Map() };
      session = s;
      s.offs = [networks.subscribe(follow(s)), accounts.subscribe(follow(s)), tokens.subscribe(follow(s))];
      return load(s);
    },
    close: () => {
      session?.offs.forEach((off) => off());
      session = null;
      set({ phase: 'locked', balances: [] });
      return writes.then(() => {});
    },
    refresh: () => (session ? load(session, true) : Promise.reject(new Error('Unlock the wallet first.'))),
  };
};
