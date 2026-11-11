import { Interface, type AbstractProvider } from 'ethers';

import type { AccountsService } from './accounts';
import type { SharedSql } from './db';
import { BUILT_IN_TOKENS, type NetworkInfo, type NetworksState } from './networks';
import type { Store } from './ports';
import { providerFor } from './rpc';
import type { WalletService } from './session';

/**
 * One asset of one address. Plain JSON, so that it can cross a Chrome port.
 *
 * A read that failed is never 0: "0" tells the user that the funds are gone. `raw` is the last read
 * that worked, and `error` says that the last live read did not.
 */
export type AssetBalance = {
  /** Lower case; null for the network's native currency. */
  token: string | null;
  symbol: string;
  name: string;
  decimals: number;
  /** Base units, from the last read that worked. Null: no read has worked. */
  raw: string | null;
  /** When `raw` was read, in ms. */
  readAt: number | null;
  /** The last live read failed, in words for the user: `raw` is older. */
  error: string | null;
};

export type PublicBalancesState = {
  /** `loading`: the cache shows, and the live read runs. */
  phase: 'locked' | 'loading' | 'ready';
  /** The key of the network that `addresses` are for. */
  network: string | null;
  /** By lower-case address: the native currency first, then the chain's tokens. */
  addresses: Record<string, AssetBalance[]>;
};

export type PublicBalancesService = Store<PublicBalancesState> &
  WalletService & {
    /** A live read now: after a send, or when the user asks. */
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

type Asset = Pick<AssetBalance, 'token' | 'symbol' | 'name' | 'decimals'>;

const assetsOf = (n: NetworkInfo): Asset[] => [
  { token: null, ...n.nativeCurrency },
  ...(BUILT_IN_TOKENS[n.chainId] ?? []).map((t) => ({ token: t.address, symbol: t.symbol, name: t.name, decimals: t.decimals })),
];

const read = async (provider: AbstractProvider, token: string | null, address: string): Promise<bigint> => {
  if (!token) return provider.getBalance(address);
  const data = await provider.call({ to: token, data: ERC20.encodeFunctionData('balanceOf', [address]) });
  return ERC20.decodeFunctionResult('balanceOf', data)[0] as bigint;
};

/**
 * The public balances of the wallet's addresses on the active network: Ender's balance reads and
 * cache (`src/lib/balances/` in ender-wallet). The cache shows first, then a live read replaces it.
 *
 * The addresses are the book's live ones, and index 0 when the book does not list it: the vault
 * names index 0, and it can hold funds before the book has a row. Nothing is read before the
 * network list is ready. A new network, a new address or `refresh` reads again.
 */
export const createPublicBalances = ({ networks, accounts }: { networks: Store<NetworksState>; accounts: AccountsService }): PublicBalancesService => {
  let state: PublicBalancesState = { phase: 'locked', network: null, addresses: {} };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<PublicBalancesState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };

  type Session = { db: SharedSql; offs: Array<() => void>; seen: string };
  let session: Session | null = null;
  /** Moves at each read: only the newest read shows. */
  let run = 0;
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

  const readCache = async (db: SharedSql, chainId: number, addresses: string[]) => {
    const cached = new Map<string, { raw: string; readAt: number }>();
    if (!addresses.length) return cached;
    const rows = await db.all<{ wallet_address: string; token_address: string; raw: string; fetched_at: number }>(
      `SELECT wallet_address, token_address, raw, fetched_at FROM balances
        WHERE chain_id = ? AND wallet_address IN (${addresses.map(() => '?').join(', ')})`,
      [chainId, ...addresses],
    );
    for (const r of rows) cached.set(`${r.wallet_address}:${r.token_address}`, { raw: r.raw, readAt: r.fetched_at });
    return cached;
  };

  /** Only the reads that worked. Tokens first: a balance row refers to its token row. */
  const writeCache = (db: SharedSql, n: NetworkInfo, reads: Array<{ address: string; asset: Asset; raw: string; at: number }>) =>
    db.transaction(async (tx) => {
      for (const { address, asset, raw, at } of reads) {
        const token = asset.token ?? NATIVE;
        await tx.run(
          `INSERT INTO tokens (chain_id, address, symbol, name, decimals, logo_uri, metadata, updated_at)
           VALUES (?, ?, ?, ?, ?, NULL, '{}', ?)
           ON CONFLICT (chain_id, address) DO UPDATE SET
             symbol = excluded.symbol, name = excluded.name, decimals = excluded.decimals, updated_at = excluded.updated_at`,
          [n.chainId, token, asset.symbol, asset.name, asset.decimals, at],
        );
        await tx.run(
          `INSERT INTO balances (wallet_address, chain_id, token_address, raw, fetched_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (wallet_address, chain_id, token_address) DO UPDATE SET raw = excluded.raw, fetched_at = excluded.fetched_at`,
          [address, n.chainId, token, raw, at],
        );
      }
    });

  const load = async (s: Session): Promise<void> => {
    const mine = ++run;
    const current = () => session === s && run === mine;
    const n = networks.getState().active;
    const addresses = addressesOf();
    s.seen = keyOf(n, addresses);
    // Not before the list is read: until then the active network is the default, and the reads
    // would give the addresses to an RPC that the user may not use.
    if (networks.getState().phase !== 'ready') return set({ phase: 'loading', network: null, addresses: {} });
    const assets = assetsOf(n);

    // The writes of an earlier read first, so that the cache has them.
    await writes;
    const cached = await readCache(s.db, n.chainId, addresses).catch(() => new Map<string, { raw: string; readAt: number }>());
    if (!current()) return;
    const shown = (address: string, a: Asset, error: string | null = null): AssetBalance => {
      const c = cached.get(`${address}:${a.token ?? NATIVE}`);
      return { ...a, raw: c?.raw ?? null, readAt: c?.readAt ?? null, error };
    };
    set({ phase: 'loading', network: n.key, addresses: Object.fromEntries(addresses.map((ad) => [ad, assets.map((a) => shown(ad, a))])) });

    const provider = providerFor(n);
    try {
      const results = await Promise.all(addresses.map((ad) => Promise.allSettled(assets.map((a) => read(provider, a.token, ad)))));
      if (!current()) return;
      const at = Date.now();
      const good: Array<{ address: string; asset: Asset; raw: string; at: number }> = [];
      const next: Record<string, AssetBalance[]> = {};
      addresses.forEach((ad, i) => {
        next[ad] = assets.map((a, j) => {
          const r = results[i]![j]!;
          if (r.status === 'rejected') return shown(ad, a, describe(r.reason));
          good.push({ address: ad, asset: a, raw: r.value.toString(), at });
          return { ...a, raw: r.value.toString(), readAt: at, error: null };
        });
      });
      set({ phase: 'ready', addresses: next });
      // A cache: a failed write loses nothing that the next read does not give again.
      if (good.length) writes = writes.then(() => writeCache(s.db, n, good)).catch(() => {});
    } finally {
      provider.destroy();
    }
  };

  /** What a read depends on: the list's phase, the network, its RPCs and the addresses. */
  const keyOf = (n: NetworkInfo, addresses: string[]): string =>
    `${networks.getState().phase} ${n.key} ${n.rpcUrls.join(' ')} ${addresses.join(' ')}`;

  const follow = (s: Session) => (): void => {
    if (session === s && keyOf(networks.getState().active, addressesOf()) !== s.seen) void load(s);
  };

  return {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open: (db) => {
      session?.offs.forEach((off) => off());
      const s: Session = { db, offs: [], seen: '' };
      session = s;
      s.offs = [networks.subscribe(follow(s)), accounts.subscribe(follow(s))];
      return load(s);
    },
    close: () => {
      session?.offs.forEach((off) => off());
      session = null;
      run += 1;
      set({ phase: 'locked', network: null, addresses: {} });
      return writes.then(() => {});
    },
    refresh: () => (session ? load(session) : Promise.reject(new Error('Unlock the wallet first.'))),
  };
};
