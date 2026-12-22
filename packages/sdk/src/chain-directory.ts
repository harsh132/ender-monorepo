import { FetchRequest } from 'ethers';

import { probeRpc } from './networks';
import { HIDDEN } from './tokens';

/**
 * The public EVM chain directory, for "Add network": Ender's `src/lib/chains/chain-directory.ts`.
 * Two community lists from the ethereum-lists/chains repository: chainid.network's `chains.json`
 * (names, chain IDs, native currencies, explorers, `status`, `redFlags`), and chainlist.org's
 * `rpcs.json` (more RPCs, each with a `tracking` label: which RPC the user picks decides who sees
 * the wallet's addresses). Either source can supply chain metadata on its own.
 *
 * The requests are ethers' `FetchRequest`, so they go through the transport (Nox in `nox` mode).
 * Nothing in the lists is trusted: a name is text without hidden characters, and a network is added
 * only with RPCs that answer for its chain ID (`verifyRpcs`, and `networks.add` checks again).
 */

const CHAINS_URL = 'https://chainid.network/chains.json';
const RPCS_URL = 'https://chainlist.org/rpcs.json';

/** How an RPC says that it treats what it is sent, by chainlist.org. */
export type RpcTracking = 'none' | 'limited' | 'yes' | 'unspecified';

export type DirectoryRpc = { url: string; tracking: RpcTracking };

export type DirectoryChain = {
  chainId: number;
  name: string;
  shortName: string;
  chainSlug?: string;
  nativeCurrency: { symbol: string; name: string; decimals: number };
  rpcs: DirectoryRpc[];
  blockExplorer: string | null;
  isTestnet: boolean;
  /** The list's warnings, as `reusedChainId`: show them to the user as they are. */
  redFlags: string[];
};

type RawExplorer = { url?: unknown; standard?: unknown };
type RawChain = {
  name?: unknown;
  title?: unknown;
  shortName?: unknown;
  chainSlug?: unknown;
  chainId?: unknown;
  status?: unknown;
  redFlags?: unknown;
  faucets?: unknown;
  nativeCurrency?: { name?: unknown; symbol?: unknown; decimals?: unknown };
  explorers?: RawExplorer[];
  rpc?: unknown[];
  isTestnet?: unknown;
};

/** List text: a string without hidden characters, at most `max` characters, or null. */
const text = (v: unknown, max = 64): string | null => {
  if (typeof v !== 'string') return null;
  const t = v.replace(HIDDEN, '').trim().slice(0, max);
  return t || null;
};

/** An RPC that the wallet can call: https, and not a template that needs a key (`${INFURA_API_KEY}`). */
const usable = (url: string): boolean => url.startsWith('https://') && !url.includes('${') && !url.includes('API_KEY') && url.length <= 512;

const tracking = (v: unknown): RpcTracking => (v === 'none' || v === 'limited' || v === 'yes' ? v : 'unspecified');

const rpcsFrom = (raw: unknown[]): DirectoryRpc[] => {
  const out: DirectoryRpc[] = [];
  const seen = new Set<string>();
  for (const e of raw) {
    const url = typeof e === 'string' ? e : (e as { url?: unknown } | null)?.url;
    if (typeof url !== 'string' || !usable(url) || seen.has(url)) continue;
    seen.add(url);
    out.push({ url, tracking: typeof e === 'string' ? 'unspecified' : tracking((e as { tracking?: unknown }).tracking) });
  }
  return out;
};

/** chains.json has no testnet flag: chainlist's `isTestnet`, else faucets (a mainnet gives no free currency), else the name. */
const looksLikeTestnet = (c: RawChain): boolean =>
  (Array.isArray(c.faucets) && c.faucets.length > 0) || /\b(testnet|devnet|sepolia|holesky|goerli|hoodi|ropsten|rinkeby|kovan)\b/i.test(`${typeof c.name === 'string' ? c.name : ''} ${typeof c.title === 'string' ? c.title : ''}`);

/** An EIP-3091 explorer first: it has the `/tx/<hash>` path. */
const explorerFrom = (explorers: RawExplorer[] | undefined): string | null => {
  const list = (Array.isArray(explorers) ? explorers : []).filter((e): e is { url: string; standard?: unknown } => typeof e?.url === 'string' && e.url.startsWith('https://'));
  const pick = list.find((e) => e.standard === 'EIP3091') ?? list[0];
  return pick ? pick.url.replace(/\/+$/, '') : null;
};

const getJson = async (url: string): Promise<unknown> => {
  const req = new FetchRequest(url);
  req.timeout = 30_000;
  const res = await req.send();
  if (res.statusCode < 200 || res.statusCode > 299) throw new Error(`${url} answered HTTP ${res.statusCode}.`);
  return res.bodyJson as unknown;
};

/** The entries that are objects: one malformed entry does not break the list. */
const chainsOf = (v: unknown): RawChain[] => (Array.isArray(v) ? v.filter((c): c is RawChain => typeof c === 'object' && c !== null && !Array.isArray(c)) : []);

/** Both lists, merged and sorted by name. Deprecated chains, and chains with no usable RPC or currency, are left out. */
export const mergeChainDirectory = (chains: unknown, rpcs: unknown): DirectoryChain[] => {
  const extras = new Map<number, RawChain>();
  for (const c of chainsOf(rpcs)) if (Number.isSafeInteger(c.chainId)) extras.set(c.chainId as number, c);
  const out: DirectoryChain[] = [];
  for (const c of chainsOf(chains)) {
    const chainId = c.chainId;
    if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId <= 0 || c.status === 'deprecated') continue;
    const extra = extras.get(chainId);
    // chainlist's first: they have the tracking labels; the registry's fill in behind them.
    const list = rpcsFrom([...(Array.isArray(extra?.rpc) ? extra.rpc : []), ...(Array.isArray(c.rpc) ? c.rpc : [])]);
    const symbol = text(c.nativeCurrency?.symbol, 16);
    const decimals = c.nativeCurrency?.decimals;
    if (!list.length || !symbol || typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) continue;
    const name = text(c.name) ?? `Chain ${chainId}`;
    const chainSlug = text(extra?.chainSlug);
    out.push({
      chainId,
      name,
      shortName: text(c.shortName, 32) ?? name,
      ...(chainSlug && { chainSlug }),
      nativeCurrency: { symbol, name: text(c.nativeCurrency?.name) ?? symbol, decimals },
      rpcs: list,
      blockExplorer: explorerFrom(c.explorers ?? extra?.explorers),
      isTestnet: typeof extra?.isTestnet === 'boolean' ? extra.isTestnet : looksLikeTestnet(c),
      redFlags: Array.isArray(c.redFlags) ? c.redFlags.map((f) => text(f)).filter((f): f is string => !!f) : [],
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
};

// Keep one copy across page visits, with an explicit refresh from the directory.
let cache: DirectoryChain[] | null = null;
let loading: Promise<DirectoryChain[]> | null = null;

/** Prefer the registry's metadata, with Chainlist as a standalone backup. */
export const fetchChainDirectory = (refresh = false): Promise<DirectoryChain[]> => {
  if (cache && !refresh) return Promise.resolve(cache);
  loading ??= Promise.allSettled([getJson(CHAINS_URL), getJson(RPCS_URL)])
    .then(([chains, rpcs]) => {
      const providers = rpcs.status === 'fulfilled' ? rpcs.value : [];
      const registry = chains.status === 'fulfilled' ? mergeChainDirectory(chains.value, providers) : [];
      const list = registry.length ? registry : mergeChainDirectory(providers, providers);
      if (!list.length) throw new Error('The network directory is empty.');
      cache = list;
      return list;
    })
    .finally(() => { loading = null; });
  return loading;
};

/** The chains whose name, short name or chain ID match, an exact chain ID first; at most `limit`. */
export const searchChainDirectory = (chains: DirectoryChain[], query: string, limit = 40): DirectoryChain[] => {
  const term = query.trim().toLowerCase();
  if (!term) return chains.slice(0, limit);
  const id = String(Number(term)) === term ? Number(term) : null;
  return chains
    .filter((c) => c.chainId === id || c.name.toLowerCase().includes(term) || c.shortName.toLowerCase().includes(term))
    .sort((a, b) => Number(b.chainId === id) - Number(a.chainId === id) || a.name.localeCompare(b.name))
    .slice(0, limit);
};

/**
 * The first `want` RPCs that answer for the chain ID, in the list's order, one at a time (they are
 * strangers' servers: no burst at all of them), trying at most `stopAfter`.
 */
export const verifyRpcs = async (candidates: DirectoryRpc[], chainId: number, want = 2, stopAfter = 6): Promise<{ healthy: DirectoryRpc[]; failures: string[] }> => {
  const healthy: DirectoryRpc[] = [];
  const failures: string[] = [];
  for (const rpc of candidates.slice(0, stopAfter)) {
    if (healthy.length >= want) break;
    try {
      await probeRpc(rpc.url, chainId);
      healthy.push(rpc);
    } catch (e) {
      failures.push(e instanceof Error ? e.message : `${rpc.url} failed.`);
    }
  }
  return { healthy, failures };
};
