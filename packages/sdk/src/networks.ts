import { SETTING, readSetting, writeSetting, type SharedSql } from './db';
import type { Chain } from './engine/protocol';
import type { Store } from './ports';

/** A RAILGUN network for the balances service. It moves onto `NetworkInfo` with the public balances step. */
export type Network = {
  /** RAILGUN's `NetworkName`. */
  name: string;
  chain: Chain;
  poiNodeUrls: string[];
  /** Known tokens by lower-case address. */
  tokens: Record<string, { symbol: string; decimals: number }>;
};

export const SEPOLIA: Network = {
  name: 'Ethereum_Sepolia',
  chain: { type: 0, id: 11155111 },
  poiNodeUrls: ['https://ppoi.fdi.network'],
  tokens: {
    '0xfff9976782d46cc05630d1f6ebab18b2324d6b14': { symbol: 'WETH', decimals: 18 },
    '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238': { symbol: 'USDC', decimals: 6 },
  },
};

/** An EVM network: Ender's `NetworkInfo` (`src/lib/chains/networks.ts` in ender-wallet), without its token list. */
export type NetworkInfo = {
  key: string;
  chainId: number;
  name: string;
  shortName: string;
  /** Not an ERC-20: its balance comes from `getBalance`. */
  nativeCurrency: { symbol: string; name: string; decimals: number };
  /** In failover order. */
  rpcUrls: string[];
  /** '' means no explorer. */
  blockExplorer: string;
  /** The colour of the network's dot in lists. */
  color: string;
  isTestnet: boolean;
  /** Built in, with checked RPCs; false for a network that the user added. */
  builtIn: boolean;
};

/**
 * Ender's built-in networks: the four RAILGUN chains. Each RPC was checked by Ender's
 * `scripts/check-networks.ts`. A host can replace a network's RPCs (`rpcOverrides`): the free ones
 * cannot serve the RAILGUN scan's 499-block `eth_getLogs`.
 */
export const BUILT_IN_NETWORKS: readonly NetworkInfo[] = [
  {
    key: 'ethereum',
    chainId: 1,
    name: 'Ethereum Mainnet',
    shortName: 'Ethereum',
    nativeCurrency: { symbol: 'ETH', name: 'Ether', decimals: 18 },
    rpcUrls: ['https://eth.drpc.org', 'https://1rpc.io/eth'],
    blockExplorer: 'https://etherscan.io',
    color: '#627EEA',
    isTestnet: false,
    builtIn: true,
  },
  {
    key: 'arbitrum',
    chainId: 42161,
    name: 'Arbitrum One',
    shortName: 'Arbitrum',
    nativeCurrency: { symbol: 'ETH', name: 'Ether', decimals: 18 },
    // Not arbitrum.drpc.org: it fails eth_call with HTTP 500 and so reads every token balance as 0.
    rpcUrls: ['https://arb1.arbitrum.io/rpc', 'https://arbitrum-one-rpc.publicnode.com'],
    blockExplorer: 'https://arbiscan.io',
    color: '#28A0F0',
    isTestnet: false,
    builtIn: true,
  },
  {
    key: 'polygon',
    chainId: 137,
    name: 'Polygon',
    shortName: 'Polygon',
    nativeCurrency: { symbol: 'POL', name: 'Polygon Ecosystem Token', decimals: 18 },
    // One endpoint, on purpose: the only free one that serves the scan's eth_getLogs on Polygon, and
    // an endpoint that always fails can still meet the fallback quorum.
    rpcUrls: ['https://polygon.gateway.tenderly.co'],
    blockExplorer: 'https://polygonscan.com',
    color: '#8247E5',
    isTestnet: false,
    builtIn: true,
  },
  {
    key: 'sepolia',
    chainId: 11155111,
    name: 'Sepolia Testnet',
    shortName: 'Sepolia',
    nativeCurrency: { symbol: 'ETH', name: 'Sepolia Ether', decimals: 18 },
    // Not sepolia.drpc.org: its free plan answers every request with an error.
    rpcUrls: ['https://ethereum-sepolia-rpc.publicnode.com'],
    blockExplorer: 'https://sepolia.etherscan.io',
    color: '#F59E0B',
    isTestnet: true,
    builtIn: true,
  },
];

/** An ERC-20 that the public balances read and that a send can move. */
export type TokenInfo = {
  /** Lower case. */
  address: string;
  symbol: string;
  name: string;
  decimals: number;
};

/**
 * The tokens of each chain, by chain ID. Ender names a chain's tokens through its backend, which
 * the SDK does not have yet; until then, only these. A network that is not here has its native
 * currency only.
 */
export const BUILT_IN_TOKENS: Readonly<Record<number, readonly TokenInfo[]>> = {
  11155111: [
    { address: '0xfff9976782d46cc05630d1f6ebab18b2324d6b14', symbol: 'WETH', name: 'Wrapped Ether', decimals: 18 },
    { address: '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238', symbol: 'USDC', name: 'USD Coin', decimals: 6 },
  ],
};

/** The alpha runs on Sepolia: it must not hold real funds. */
export const DEFAULT_NETWORK_KEY = 'sepolia';

/** What the user gives for a new network. */
export type NetworkDraft = {
  chainId: number;
  name: string;
  shortName?: string;
  nativeCurrency: { symbol: string; name: string; decimals: number };
  rpcUrls: string[];
  blockExplorer?: string;
  isTestnet?: boolean;
};

export type NetworksState = {
  /** `closed`: the built-ins only, until `open` reads the app database. */
  phase: 'closed' | 'opening' | 'ready' | 'error';
  /** The built-ins, then the user's networks in the order they were added. */
  networks: NetworkInfo[];
  active: NetworkInfo;
  error: string | null;
};

export type NetworksService = Store<NetworksState> & {
  /** Reads the user's networks and the active network from the app database. */
  open(db: SharedSql): Promise<void>;
  /** Back to the built-ins. The promise ends after the change that runs now. */
  close(): Promise<void>;
  select(key: string): Promise<void>;
  add(draft: NetworkDraft): Promise<NetworkInfo>;
  /** Only a network that the user added. The active one: the default network becomes active. */
  remove(key: string): Promise<void>;
};

/** A key that cannot be a built-in's. */
const customKey = (chainId: number): string => `custom-${chainId}`;

/** The same colour for a chain on every device. The golden angle keeps near chain IDs apart. */
export const colorForChainId = (chainId: number): string => `hsl(${((chainId * 137.508) % 360).toFixed(0)}, 62%, 52%)`;

/**
 * HTTPS only, except a node on this machine (`localHttp`). An RPC learns every address that the
 * wallet reads, and over plain HTTP anyone on the way can read and change its answers. The host is
 * a DNS name or an IPv4 address with an optional port: no user, no password, no IPv6, no escapes.
 * No `URL`: Hermes has no full one.
 */
const webUrl = (u: string, localHttp: boolean): boolean => {
  const m = /^(https?):\/\/([^/?#]*)([/?#]\S*)?$/i.exec(u);
  const hostPort = m && /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)(?::(\d{1,5}))?$/i.exec(m[2]!);
  if (!m || !hostPort || hostPort[1]!.length > 253) return false;
  // A host whose last part is a number, decimal or hex, is an IPv4 address (as `URL` reads it):
  // four decimal numbers from 0 to 255, with no leading zero, which `URL` reads as octal.
  const parts = hostPort[1]!.split('.');
  if (/^(?:\d+|0x[0-9a-f]*)$/i.test(parts.at(-1)!) && !(parts.length === 4 && parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255))) return false;
  const port = hostPort[2] === undefined ? 443 : Number(hostPort[2]);
  if (port < 1 || port > 65535) return false;
  return m[1]!.toLowerCase() === 'https' || (localHttp && /^(localhost|127\.0\.0\.1)$/i.test(hostPort[1]!));
};

/** The checks for a new network, and for a network read from the database. */
const checked = (d: NetworkDraft): NetworkInfo => {
  if (!Number.isSafeInteger(d.chainId) || d.chainId <= 0) throw new Error('The chain ID must be a whole number above 0.');
  const name = d.name.trim();
  const symbol = d.nativeCurrency.symbol.trim();
  if (!name || name.length > 64) throw new Error('The name must have 1 to 64 characters.');
  if (!symbol || symbol.length > 12) throw new Error('The currency symbol must have 1 to 12 characters.');
  const decimals = d.nativeCurrency.decimals;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw new Error('The currency decimals must be a whole number from 0 to 36.');
  const rpcUrls = d.rpcUrls.map((u) => u.trim()).filter(Boolean);
  if (rpcUrls.length === 0) throw new Error('Give at least one RPC URL.');
  for (const u of rpcUrls) if (!webUrl(u, true)) throw new Error(`Not an HTTPS URL: ${u}`);
  const blockExplorer = (d.blockExplorer ?? '').trim().replace(/\/+$/, '');
  if (blockExplorer && !webUrl(blockExplorer, false)) throw new Error(`Not an HTTPS URL: ${blockExplorer}`);
  return {
    key: customKey(d.chainId),
    chainId: d.chainId,
    name,
    shortName: d.shortName?.trim() || name,
    nativeCurrency: { symbol, name: d.nativeCurrency.name.trim() || symbol, decimals },
    rpcUrls,
    blockExplorer,
    color: colorForChainId(d.chainId),
    isTestnet: d.isTestnet ?? false,
    builtIn: false,
  };
};

type Row = {
  key: string;
  chain_id: number;
  name: string;
  short_name: string | null;
  native_symbol: string;
  native_name: string;
  native_decimals: number;
  rpc_urls: string;
  block_explorer: string;
  color: string;
  is_testnet: number;
};

/**
 * A row gets the checks of a new network, and its colour again; a row that fails them is left out.
 * The file is encrypted, but an older build or a damaged row must not put a bad RPC in the list. Its
 * key must be the one `add` gives, or a remove would miss the row.
 */
const toNetwork = (r: Row): NetworkInfo | null => {
  try {
    const rpcUrls: unknown = JSON.parse(r.rpc_urls);
    if (!Array.isArray(rpcUrls) || !rpcUrls.every((u) => typeof u === 'string')) return null;
    const n = checked({
      chainId: r.chain_id,
      name: r.name,
      shortName: r.short_name ?? undefined,
      nativeCurrency: { symbol: r.native_symbol, name: r.native_name, decimals: r.native_decimals },
      rpcUrls,
      blockExplorer: r.block_explorer,
      isTestnet: r.is_testnet === 1,
    });
    return n.key === r.key && n.rpcUrls.length === rpcUrls.length ? n : null;
  } catch {
    return null;
  }
};

/**
 * The networks, and the one that the user picked. Ender's registry (`src/lib/chains/`), without the
 * backend's network list and the public chain directory.
 *
 * The user's networks and the active key are in the app database, which a host opens before an
 * unlock (mobile) or at the unlock (the extension). Built-ins are not stored: a copy on disk would
 * be a second source of truth.
 */
export const createNetworks = ({ rpcOverrides = {} }: { rpcOverrides?: Record<string, string[]> } = {}): NetworksService => {
  const builtIns = BUILT_IN_NETWORKS.map((n) => (rpcOverrides[n.key]?.length ? { ...n, rpcUrls: [...rpcOverrides[n.key]!] } : n));
  const fallback = builtIns.find((n) => n.key === DEFAULT_NETWORK_KEY)!;
  const closed = (): NetworksState => ({ phase: 'closed', networks: builtIns, active: fallback, error: null });

  let state = closed();
  const listeners = new Set<() => void>();
  const set = (patch: Partial<NetworksState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };

  /** The open app database. A new object at each open, so that work from an earlier one can tell. */
  type Session = { db: SharedSql };
  let session: Session | null = null;
  let queue: Promise<unknown> = Promise.resolve();

  /** Runs a change on the database that is open now, after the changes before it. */
  const change = <T>(job: (s: Session) => Promise<T>): Promise<T> => {
    const s = session;
    if (!s) return Promise.reject(new Error('The network list is not open.'));
    const done = queue.then(() => {
      if (session !== s || state.phase !== 'ready') throw new Error('The network list is not open.');
      return job(s);
    });
    queue = done.catch(() => {});
    return done;
  };

  /** Writes first, then shows. */
  const show = (s: Session, networks: NetworkInfo[], activeKey: string): void => {
    if (session === s) set({ networks, active: networks.find((n) => n.key === activeKey) ?? fallback });
  };

  return {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open: (db) => {
      const s: Session = { db };
      session = s;
      // No change runs on the earlier state: the read waits for the changes before it, and the
      // changes after it wait for the read.
      set({ phase: 'opening', error: null });
      const done = queue.then(async () => {
        if (session !== s) return;
        try {
          const rows = await db.all<Row>(
            `SELECT key, chain_id, name, short_name, native_symbol, native_name, native_decimals,
                    rpc_urls, block_explorer, color, is_testnet
               FROM networks ORDER BY created_at ASC`,
          );
          const stored = await readSetting(db, SETTING.activeNetwork);
          if (session !== s) return;
          // One network for each chain, built-ins first.
          const networks = [...builtIns];
          for (const n of rows.map(toNetwork)) if (n && !networks.some((m) => m.chainId === n.chainId || m.key === n.key)) networks.push(n);
          // A key from an older build that is no longer in the list: the default.
          set({ phase: 'ready', error: null, networks, active: networks.find((n) => n.key === stored) ?? fallback });
        } catch (e) {
          if (session === s) set({ phase: 'error', error: `The network list did not open: ${e instanceof Error ? e.message : String(e)}` });
        }
      });
      queue = done;
      return done;
    },
    close: () => {
      session = null;
      state = closed();
      for (const l of listeners) l();
      return queue.then(() => {});
    },
    select: (key) =>
      change(async (s) => {
        if (!state.networks.some((n) => n.key === key)) throw new Error('That network is not in the list.');
        await writeSetting(s.db, SETTING.activeNetwork, key);
        show(s, state.networks, key);
      }),
    add: (draft) =>
      change(async (s) => {
        const n = checked(draft);
        const taken = state.networks.find((m) => m.chainId === n.chainId);
        if (taken) throw new Error(`Chain ID ${n.chainId} is already in the list: ${taken.name}.`);
        await s.db.run(
          `INSERT INTO networks (key, chain_id, name, short_name, native_symbol, native_name, native_decimals,
                                 rpc_urls, block_explorer, color, is_testnet, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            n.key,
            n.chainId,
            n.name,
            n.shortName,
            n.nativeCurrency.symbol,
            n.nativeCurrency.name,
            n.nativeCurrency.decimals,
            JSON.stringify(n.rpcUrls),
            n.blockExplorer,
            n.color,
            n.isTestnet ? 1 : 0,
            Date.now(),
          ],
        );
        show(s, [...state.networks, n], state.active.key);
        return n;
      }),
    remove: (key) =>
      change(async (s) => {
        const n = state.networks.find((m) => m.key === key);
        if (!n) throw new Error('That network is not in the list.');
        if (n.builtIn) throw new Error('A built-in network cannot be removed.');
        const wasActive = state.active.key === key;
        // One transaction: the list must not lose the active network and keep its key.
        await s.db.transaction(async (tx) => {
          await tx.run('DELETE FROM networks WHERE key = ?', [key]);
          if (wasActive) await writeSetting(tx, SETTING.activeNetwork, DEFAULT_NETWORK_KEY);
        });
        show(
          s,
          state.networks.filter((m) => m.key !== key),
          wasActive ? DEFAULT_NETWORK_KEY : state.active.key,
        );
      }),
  };
};
