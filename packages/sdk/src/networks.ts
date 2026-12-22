import { FetchRequest } from 'ethers';

import { SETTING, readSetting, writeSetting, type SharedSql } from './db';
import type { Store } from './ports';

/**
 * RAILGUN's `NetworkName` for each built-in network that RAILGUN runs on, by network key. The
 * private balances scan these. A network that the user adds has no RAILGUN contracts.
 */
export const RAILGUN_NETWORKS: Readonly<Record<string, string>> = {
  ethereum: 'Ethereum',
  arbitrum: 'Arbitrum',
  polygon: 'Polygon',
  bsc: 'BNB_Chain',
  sepolia: 'Ethereum_Sepolia',
};

/**
 * The wrapped native token of each RAILGUN network, by network key: the private balance holds the
 * native currency as this token (RAILGUN's `baseToken.wrappedAddress`).
 */
export const RAILGUN_WRAPPED: Readonly<Record<string, string>> = {
  ethereum: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  arbitrum: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1',
  polygon: '0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270',
  bsc: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c',
  sepolia: '0xfff9976782d46cc05630d1f6ebab18b2324d6b14',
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
  /** The RPCs of RAILGUN's engine, when `rpcUrls` cannot serve its scan (a built-in's only). */
  scanRpcUrls?: string[];
  /** The most blocks in one `eth_getLogs` of the token and NFT discovery, when its RPCs take fewer than the default (a built-in's only). */
  logBlocks?: number;
  /** '' means no explorer. */
  blockExplorer: string;
  /** The colour of the network's dot in lists. */
  color: string;
  isTestnet: boolean;
  /** Saved by the user, including edits to a pre-added network. */
  userConfigured?: boolean;
  /** Identifies a supported chain by ID, independently of user edits. */
  builtIn: boolean;
};

/**
 * Ender's built-in networks: the five RAILGUN chains. Each RPC was checked by Ender's
 * `scripts/check-networks.ts`. The RAILGUN scan asks for 500 blocks in one `eth_getLogs`, which many
 * free RPCs refuse. A host can replace a network's RPCs, the scan's too (`rpcOverrides`).
 */
export const BUILT_IN_NETWORKS: readonly NetworkInfo[] = [
  {
    key: 'ethereum',
    chainId: 1,
    name: 'Ethereum Mainnet',
    shortName: 'Ethereum',
    nativeCurrency: { symbol: 'ETH', name: 'Ether', decimals: 18 },
    rpcUrls: ['https://eth.drpc.org', 'https://ethereum-rpc.publicnode.com'],
    // Those two refuse the scan's `eth_getLogs` (100 blocks at most, and no old blocks). Tenderly's serves it, but
    // refuses `eth_simulateV1`, which the preview of a site's transaction needs: so it is the scan's only.
    scanRpcUrls: ['https://mainnet.gateway.tenderly.co'],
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
    // PublicNode refuses the scan's old blocks, and an endpoint that fails can still meet the fallback quorum.
    scanRpcUrls: ['https://arb1.arbitrum.io/rpc'],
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
    // As Ethereum: dRPC serves `eth_simulateV1` and not the scan's `eth_getLogs`, Tenderly's the other
    // way round. Tenderly's is in this list too, for the logs of the token discovery. The scan has it
    // alone, on purpose: an endpoint that always fails can still meet the fallback quorum.
    rpcUrls: ['https://polygon.drpc.org', 'https://polygon.gateway.tenderly.co'],
    scanRpcUrls: ['https://polygon.gateway.tenderly.co'],
    blockExplorer: 'https://polygonscan.com',
    color: '#8247E5',
    isTestnet: false,
    builtIn: true,
  },
  {
    key: 'bsc',
    chainId: 56,
    name: 'BNB Smart Chain',
    shortName: 'BSC',
    nativeCurrency: { symbol: 'BNB', name: 'BNB', decimals: 18 },
    // Checked on 2026-12-22. PublicNode keeps the logs of about the last 75 minutes. That is enough for the
    // scan, which starts after the QuickSync copy (some minutes old). thirdweb's serves old logs and a
    // log query with no contract, 1,000 blocks at most: it is last here, for the logs of the discovery.
    // It is not in the scan, because it refuses more than about one request in 2 s (HTTP 429).
    rpcUrls: ['https://bsc-rpc.publicnode.com', 'https://bsc-dataseed.bnbchain.org', 'https://56.rpc.thirdweb.com'],
    scanRpcUrls: ['https://bsc-rpc.publicnode.com'],
    logBlocks: 1_000,
    blockExplorer: 'https://bscscan.com',
    color: '#F0B90B',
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

// The network keeps its identity after an edit. Its configured currency can
// only share a price with the original symbol on that same chain.
const matchingCurrency = (n: NetworkInfo) => {
  const original = BUILT_IN_NETWORKS.find((d) => d.chainId === n.chainId)?.nativeCurrency;
  return n.builtIn && original?.symbol === n.nativeCurrency.symbol ? original : undefined;
};

/** Only identical units can be grouped. Display names and provider edits are independent. */
export const nativeAsset = (n: NetworkInfo) => {
  const original = matchingCurrency(n);
  return {
    ...n.nativeCurrency,
    builtIn: !!original,
    ...(original && original.decimals !== n.nativeCurrency.decimals && { separateUnits: true }),
  };
};

/** A decimal override changes the price per displayed unit, preserving the value of the balance. */
export const nativeUnitPrice = (n: NetworkInfo, price: number | null): number | null => {
  const original = matchingCurrency(n);
  return original && price !== null ? price * 10 ** (n.nativeCurrency.decimals - original.decimals) : null;
};

/** An ERC-20 that the public balances read and that a send can move. */
export type TokenInfo = {
  /** Lower case. */
  address: string;
  symbol: string;
  name: string;
  decimals: number;
};

/**
 * The tokens of each chain that every wallet reads, by chain ID; the user adds others (`tokens.ts`).
 * Ender learned a chain's tokens through its backend, which must then know every address of the
 * user: the SDK does not. Each address, symbol, name and decimals was read on chain on 2026-11-13.
 * The bridged USDC also calls itself "USDC" on chain: here it is "USDC.e", so that the two differ.
 */
export const BUILT_IN_TOKENS: Readonly<Record<number, readonly TokenInfo[]>> = {
  1: [
    { address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', symbol: 'USDC', name: 'USD Coin', decimals: 6 },
    { address: '0xdac17f958d2ee523a2206206994597c13d831ec7', symbol: 'USDT', name: 'Tether USD', decimals: 6 },
    { address: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', symbol: 'WETH', name: 'Wrapped Ether', decimals: 18 },
    { address: '0x6b175474e89094c44da98b954eedeac495271d0f', symbol: 'DAI', name: 'Dai Stablecoin', decimals: 18 },
    { address: '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599', symbol: 'WBTC', name: 'Wrapped BTC', decimals: 8 },
  ],
  42161: [
    { address: '0xaf88d065e77c8cc2239327c5edb3a432268e5831', symbol: 'USDC', name: 'USD Coin', decimals: 6 },
    { address: '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8', symbol: 'USDC.e', name: 'USD Coin (bridged)', decimals: 6 },
    { address: '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9', symbol: 'USDT0', name: 'USDT0', decimals: 6 },
    { address: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', symbol: 'WETH', name: 'Wrapped Ether', decimals: 18 },
    { address: '0xda10009cbd5d07dd0cecc66161fc93d7c9000da1', symbol: 'DAI', name: 'Dai Stablecoin', decimals: 18 },
    { address: '0x2f2a2543b76a4166549f7aab2e75bef0aefc5b0f', symbol: 'WBTC', name: 'Wrapped BTC', decimals: 8 },
    { address: '0x912ce59144191c1204e64559fe8253a0e49e6548', symbol: 'ARB', name: 'Arbitrum', decimals: 18 },
  ],
  137: [
    { address: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359', symbol: 'USDC', name: 'USD Coin', decimals: 6 },
    { address: '0x2791bca1f2de4661ed88a30c99a7a9449aa84174', symbol: 'USDC.e', name: 'USD Coin (bridged)', decimals: 6 },
    { address: '0xc2132d05d31c914a87c6611c10748aeb04b58e8f', symbol: 'USDT0', name: 'USDT0', decimals: 6 },
    { address: '0x7ceb23fd6bc0add59e62ac25578270cff1b9f619', symbol: 'WETH', name: 'Wrapped Ether', decimals: 18 },
    { address: '0x8f3cf7ad23cd3cadbd9735aff958023239c6a063', symbol: 'DAI', name: 'Dai Stablecoin', decimals: 18 },
    { address: '0x1bfd67037b42cf73acf2047067bd4f2c47d9bfd6', symbol: 'WBTC', name: 'Wrapped BTC', decimals: 8 },
    { address: '0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270', symbol: 'WPOL', name: 'Wrapped POL', decimals: 18 },
  ],
  // Read on chain on 2026-12-22. Binance's own bridged tokens: USDC and USDT have 18 decimals here, not 6.
  56: [
    { address: '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', symbol: 'USDC', name: 'USD Coin', decimals: 18 },
    { address: '0x55d398326f99059ff775485246999027b3197955', symbol: 'USDT', name: 'Tether USD', decimals: 18 },
    { address: '0x2170ed0880ac9a755fd29b2688956bd959f933f8', symbol: 'ETH', name: 'Ethereum Token', decimals: 18 },
    { address: '0x1af3f329e8be154074d8769d1ffa4ee058b1dbc3', symbol: 'DAI', name: 'Dai Token', decimals: 18 },
    { address: '0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c', symbol: 'BTCB', name: 'BTCB Token', decimals: 18 },
    { address: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c', symbol: 'WBNB', name: 'Wrapped BNB', decimals: 18 },
  ],
  11155111: [
    { address: '0xfff9976782d46cc05630d1f6ebab18b2324d6b14', symbol: 'WETH', name: 'Wrapped Ether', decimals: 18 },
    { address: '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238', symbol: 'USDC', name: 'USD Coin', decimals: 6 },
  ],
};

/**
 * One asset on each network, by chain ID: what a bridge carries from one to another, and gives back
 * when it cannot arrive. Tokens of `BUILT_IN_TOKENS`; the native currency as its wrapped token.
 * On BNB Smart Chain, no DAI and no BTCB: no bridge carries them with no other swap there.
 */
export const SAME_ASSETS: readonly Readonly<Record<number, string>>[] = [
  { 1: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', 137: '0x7ceb23fd6bc0add59e62ac25578270cff1b9f619', 42161: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', 56: '0x2170ed0880ac9a755fd29b2688956bd959f933f8' }, // ETH
  { 1: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', 137: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359', 42161: '0xaf88d065e77c8cc2239327c5edb3a432268e5831', 56: '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d' }, // USDC
  { 1: '0xdac17f958d2ee523a2206206994597c13d831ec7', 137: '0xc2132d05d31c914a87c6611c10748aeb04b58e8f', 42161: '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9', 56: '0x55d398326f99059ff775485246999027b3197955' }, // USDT
  { 1: '0x6b175474e89094c44da98b954eedeac495271d0f', 137: '0x8f3cf7ad23cd3cadbd9735aff958023239c6a063', 42161: '0xda10009cbd5d07dd0cecc66161fc93d7c9000da1' }, // DAI
  { 1: '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599', 137: '0x1bfd67037b42cf73acf2047067bd4f2c47d9bfd6', 42161: '0x2f2a2543b76a4166549f7aab2e75bef0aefc5b0f' }, // WBTC
];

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
  active: NetworkInfo | null;
  /**
   * The user's setting. Off: the wallet reads no testnet, and lists none. Sepolia ETH has no value
   * and looks the same as Ethereum's ETH in one list.
   */
  showTestnets: boolean;
  error: string | null;
};

/** The networks that the wallet reads and lists: the testnets only when the setting is on. */
export const shownNetworks = (s: Pick<NetworksState, 'networks' | 'showTestnets'>): NetworkInfo[] =>
  s.networks.filter((n) => s.showTestnets || !n.isTestnet);

export type NetworksService = Store<NetworksState> & {
  /** Reads the user's networks, the active network and the testnet setting from the app database. */
  open(db: SharedSql): Promise<void>;
  /** Back to the built-ins. The promise ends after the change that runs now. */
  close(): Promise<void>;
  select(key: string): Promise<void>;
  setShowTestnets(on: boolean): Promise<void>;
  add(draft: NetworkDraft): Promise<NetworkInfo>;
  /** An empty RPC list keeps the existing endpoints for the same chain. */
  update(key: string, draft: NetworkDraft): Promise<NetworkInfo>;
  restore(key: string): Promise<void>;
  remove(key: string): Promise<void>;
};

/** The most of a probe's answer that is read: an `eth_chainId` answer is under 100 bytes. */
const PROBE_MAX_BYTES = 4_096;

/**
 * `eth_chainId` on an RPC: it must be `chainId`. An RPC of another chain would show that chain's
 * balances, with no error. Throws a message for the user. One try (no ethers retry), and one
 * deadline for all of it: the transport's request has none of its own.
 */
const probeRequest = async (url: string, method: string, params: unknown[], timeoutMs: number): Promise<unknown> => {
  const req = new FetchRequest(url);
  req.timeout = timeoutMs;
  req.setThrottleParams({ maxAttempts: 1 });
  req.setHeader('content-type', 'application/json');
  req.body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let res: Awaited<ReturnType<FetchRequest['send']>>;
  try {
    const sent = req.send();
    sent.catch(() => {});
    res = await Promise.race([
      sent,
      new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer in ${timeoutMs / 1000} s`)), timeoutMs))),
    ]);
  } catch (e) {
    throw new Error(`${url} did not answer: ${(e instanceof Error ? e.message : String(e)).slice(0, 120)}`);
  } finally {
    clearTimeout(timer);
  }
  // 599: ethers' own status for a request that it gave up (a 429 with no try left).
  if (res.statusCode === 599) throw new Error(`${url} did not answer: ${res.statusMessage.slice(0, 80)}`);
  if (res.statusCode < 200 || res.statusCode > 299) throw new Error(`${url} answered HTTP ${res.statusCode}.`);
  if ((res.body?.length ?? 0) > PROBE_MAX_BYTES) throw new Error(`${url} did not answer with JSON-RPC.`);
  let body: { result?: unknown; error?: { message?: unknown } };
  try {
    body = res.bodyJson as typeof body;
  } catch {
    throw new Error(`${url} did not answer with JSON-RPC.`);
  }
  if (body?.error) throw new Error(`${url}: ${typeof body.error.message === 'string' ? body.error.message.slice(0, 120) : 'an RPC error'}`);
  return body?.result;
};

export const probeRpc = async (url: string, chainId: number, timeoutMs = 8_000): Promise<void> => {
  const result = await probeRequest(url, 'eth_chainId', [], timeoutMs);
  if (typeof result !== 'string' || !/^0x[0-9a-f]{1,16}$/i.test(result)) throw new Error(`${url} gave no chain ID.`);
  const actual = BigInt(result);
  if (actual !== BigInt(chainId)) throw new Error(`${url} is an RPC of chain ID ${actual}, not ${chainId}.`);
};

/** Check the scanner's log range without sending any wallet data or reading a busy contract. */
export const supportsScanRpc = async (url: string, timeoutMs = 8_000): Promise<boolean> => {
  if (!webUrl(url, true)) return false;
  try {
    const head = await probeRequest(url, 'eth_blockNumber', [], timeoutMs);
    if (typeof head !== 'string' || !/^0x[0-9a-f]{1,16}$/i.test(head)) return false;
    const start = BigInt(head) > 499n ? BigInt(head) - 499n : 0n;
    const filter = { fromBlock: '0x' + start.toString(16), toBlock: head, topics: ['0x' + '0'.repeat(64)] };
    return Array.isArray(await probeRequest(url, 'eth_getLogs', [filter], timeoutMs));
  } catch {
    // A provider's error can contain an API key. Only the capability result leaves the core.
    return false;
  }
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
  const shortName = d.shortName?.trim() || name;
  if (shortName.length > 64) throw new Error('The short name must have at most 64 characters.');
  if (!symbol || symbol.length > 12) throw new Error('The currency symbol must have 1 to 12 characters.');
  const decimals = d.nativeCurrency.decimals;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw new Error('The currency decimals must be a whole number from 0 to 36.');
  const rpcUrls = d.rpcUrls.map((u) => u.trim()).filter(Boolean);
  if (rpcUrls.length === 0) throw new Error('Give at least one RPC URL.');
  for (const u of rpcUrls) if (!webUrl(u, true)) throw new Error(`Not an HTTPS URL: ${u}`);
  const blockExplorer = (d.blockExplorer ?? '').trim().replace(/\/+$/, '');
  if (blockExplorer && !webUrl(blockExplorer, false)) throw new Error(`Not an HTTPS URL: ${blockExplorer}`);
  const known = BUILT_IN_NETWORKS.find((n) => n.chainId === d.chainId);
  return {
    key: known?.key ?? customKey(d.chainId),
    chainId: d.chainId,
    name,
    shortName,
    nativeCurrency: { symbol, name: d.nativeCurrency.name.trim() || symbol, decimals },
    rpcUrls,
    blockExplorer,
    color: known?.color ?? colorForChainId(d.chainId),
    isTestnet: d.isTestnet ?? false,
    builtIn: !!known,
    userConfigured: true,
    ...(known?.logBlocks && { logBlocks: known.logBlocks }),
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
const toNetwork = (r: Row, defaults: NetworkInfo[]): NetworkInfo | null => {
  try {
    const rpcUrls: unknown = JSON.parse(r.rpc_urls);
    if (!Array.isArray(rpcUrls) || !rpcUrls.every((u) => typeof u === 'string')) return null;
    const inherited = !rpcUrls.length && defaults.find((n) => n.key === r.key && n.chainId === r.chain_id);
    const n = checked({
      chainId: r.chain_id,
      name: r.name,
      shortName: r.short_name ?? undefined,
      nativeCurrency: { symbol: r.native_symbol, name: r.native_name, decimals: r.native_decimals },
      rpcUrls: inherited ? inherited.rpcUrls : rpcUrls,
      blockExplorer: r.block_explorer,
      isTestnet: r.is_testnet === 1,
    });
    if (n.key !== r.key) return null;
    if (inherited) return { ...n, rpcUrls: inherited.rpcUrls, scanRpcUrls: inherited.scanRpcUrls };
    return n.rpcUrls.length === rpcUrls.length ? n : null;
  } catch {
    return null;
  }
};

/**
 * The networks, and the one that the user picked. Ender's registry (`src/lib/chains/`), without the
 * backend's network list and the public chain directory.
 *
 * The user's networks and the active key are in the app database, which a host opens before an
 * unlock (mobile) or at the unlock (the extension). Defaults are stored only when edited.
 */
export const createNetworks = ({
  rpcOverrides = {},
  showTestnets = false,
  probe = probeRpc,
}: {
  rpcOverrides?: Record<string, string[]>;
  /** The testnet setting until the user sets it: off for users, on for a test host. */
  showTestnets?: boolean;
  /** The check of a new network's RPC (default `probeRpc`: `eth_chainId`, through the transport). */
  probe?: (url: string, chainId: number) => Promise<void>;
} = {}): NetworksService => {
  const builtIns = BUILT_IN_NETWORKS.map((n) => (rpcOverrides[n.key]?.length ? { ...n, rpcUrls: [...rpcOverrides[n.key]!], scanRpcUrls: undefined } : n));
  /**
   * The active network: the user's pick when it shows, else the default when it shows, else the first
   * that shows. A hidden testnet is never active: a site would see it, and the wallet does not read it.
   */
  const activeOf = (networks: NetworkInfo[], key: string, testnets: boolean): NetworkInfo | null => {
    const shown = shownNetworks({ networks, showTestnets: testnets });
    return shown.find((n) => n.key === key) ?? shown.find((n) => n.key === DEFAULT_NETWORK_KEY) ?? shown[0] ?? null;
  };
  const closed = (): NetworksState => ({ phase: 'closed', networks: builtIns, active: activeOf(builtIns, DEFAULT_NETWORK_KEY, showTestnets), showTestnets, error: null });
  /** The user's pick, as stored: it comes back when its network shows again. */
  let picked = DEFAULT_NETWORK_KEY;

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
  /** One change at a time, on the session `at` (by default the one open now); none if it closed. */
  const change = <T>(job: (s: Session) => Promise<T>, at: Session | null = session): Promise<T> => {
    const s = at;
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
    if (session !== s) return;
    picked = activeKey;
    set({ networks, active: activeOf(networks, activeKey, state.showTestnets) });
  };

  // Replace one row and its active selection together. Never copy a host's
  // keyed RPCs to disk just because the user renamed a default.
  const persist = async (s: Session, before: NetworkInfo | undefined, next: NetworkInfo | undefined) => {
    const networks = state.networks.filter((n) => n !== before);
    if (next) {
      networks.push(next);
      // The same order as a fresh open, including the fallback active network.
      const order = (n: NetworkInfo) => n.builtIn ? builtIns.findIndex((d) => d.key === n.key) : builtIns.length;
      networks.sort((a, b) => order(a) - order(b));
    }
    const missing = builtIns.filter((d) => !networks.some((n) => n.key === d.key)).map((d) => d.key);
    const activeKey = picked === before?.key ? next?.key ?? DEFAULT_NETWORK_KEY : picked;
    await s.db.transaction(async (tx) => {
      if (before) await tx.run('DELETE FROM networks WHERE key = ?', [before.key]);
      if (next && !builtIns.includes(next)) {
        const n = next;
        const inherited = builtIns.some((d) => d.rpcUrls === n.rpcUrls);
        await tx.run(
          `INSERT INTO networks (key, chain_id, name, short_name, native_symbol, native_name, native_decimals,
                                 rpc_urls, block_explorer, color, is_testnet, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [n.key, n.chainId, n.name, n.shortName, n.nativeCurrency.symbol, n.nativeCurrency.name, n.nativeCurrency.decimals,
            JSON.stringify(inherited ? [] : n.rpcUrls), n.blockExplorer, n.color, n.isTestnet ? 1 : 0, Date.now()],
        );
      }
      await writeSetting(tx, SETTING.removedNetworks, missing.join(','));
      if (activeKey !== picked) await writeSetting(tx, SETTING.activeNetwork, activeKey);
    });
    show(s, networks, activeKey);
  };

  const save = async (draft: NetworkDraft, key?: string): Promise<NetworkInfo> => {
    const at = session;
    if (!at) throw new Error('The network list is not open.');
    const previous = state.networks.find((n) => n.key === key);
    if (key !== undefined && !previous) throw new Error('That network is not in the list.');
    const keep = previous && previous.chainId === draft.chainId && draft.rpcUrls.length === 0;
    const n = checked(keep ? { ...draft, rpcUrls: previous.rpcUrls } : draft);
    if (keep) {
      n.rpcUrls = previous.rpcUrls;
      n.scanRpcUrls = previous.scanRpcUrls;
    }
    const checkList = () => {
      if (previous && !state.networks.includes(previous)) throw new Error('The network changed. Open it again.');
      const taken = state.networks.find((m) => m !== previous && m.chainId === n.chainId);
      if (taken) throw new Error(`Chain ID ${n.chainId} is already in the list: ${taken.name}.`);
    };
    checkList();
    if (!keep) for (const url of n.rpcUrls) await probe(url, n.chainId);
    return change(async (s) => {
      checkList();
      await persist(s, previous, n);
      return n;
    }, at);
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
          // A network that the user added before it was built in: it stays as the user's edit of the built-in one.
          for (const { key, chainId } of builtIns) {
            const old = customKey(chainId);
            await db.run('UPDATE networks SET key = ? WHERE key = ?', [key, old]);
            if ((await readSetting(db, SETTING.activeNetwork)) === old) await writeSetting(db, SETTING.activeNetwork, key);
          }
          const rows = await db.all<Row>(
            `SELECT key, chain_id, name, short_name, native_symbol, native_name, native_decimals,
                    rpc_urls, block_explorer, color, is_testnet
               FROM networks ORDER BY created_at ASC`,
          );
          const stored = await readSetting(db, SETTING.activeNetwork);
          const testnets = await readSetting(db, SETTING.showTestnets);
          const removed = new Set((await readSetting(db, SETTING.removedNetworks))?.split(','));
          if (session !== s) return;
          const testnetsOn = testnets === null ? showTestnets : testnets === '1';
          // A key from an older build that is no longer in the list: the default.
          picked = stored ?? DEFAULT_NETWORK_KEY;
          const networks = builtIns.filter((n) => !removed.has(n.key));
          for (const row of rows) {
            const n = toNetwork(row, builtIns);
            if (!n || removed.has(n.key)) continue;
            const i = networks.findIndex((m) => m.key === n.key);
            if (i < 0) networks.push(n);
            else networks[i] = n;
          }
          set({
            phase: 'ready',
            error: null,
            networks,
            active: activeOf(networks, picked, testnetsOn),
            showTestnets: testnetsOn,
          });
        } catch (e) {
          if (session === s) set({ phase: 'error', error: `The network list did not open: ${e instanceof Error ? e.message : String(e)}` });
        }
      });
      queue = done;
      return done;
    },
    close: () => {
      session = null;
      picked = DEFAULT_NETWORK_KEY;
      state = closed();
      for (const l of listeners) l();
      return queue.then(() => {});
    },
    select: (key) =>
      change(async (s) => {
        if (!shownNetworks(state).some((n) => n.key === key)) throw new Error('That network is not in the list.');
        await writeSetting(s.db, SETTING.activeNetwork, key);
        show(s, state.networks, key);
      }),
    setShowTestnets: (on) =>
      change(async (s) => {
        await writeSetting(s.db, SETTING.showTestnets, on ? '1' : '0');
        if (session === s) set({ showTestnets: on, active: activeOf(state.networks, picked, on) });
      }),
    add: (draft) => save(draft),
    update: (key, draft) => save(draft, key),
    restore: (key) =>
      change(async (s) => {
        const original = builtIns.find((n) => n.key === key);
        if (!original) throw new Error('That network has no default settings.');
        await persist(s, state.networks.find((n) => n.key === key), original);
      }),
    remove: (key) =>
      change(async (s) => {
        const n = state.networks.find((m) => m.key === key);
        if (!n) throw new Error('That network is not in the list.');
        await persist(s, n, undefined);
      }),
  };
};
