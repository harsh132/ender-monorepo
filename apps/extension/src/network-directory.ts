import type { Network, RpcMode } from './wallet';
import { BUILT_IN_NETWORKS, isLocalRpc, fetchChainDirectory, type DirectoryChain, type DirectoryRpc } from '@ender/sdk';

/** Public metadata only. No balances or addresses are sent to the directory. */
export type DirectoryNetwork = {
  chainId: number;
  name: string;
  symbol: string;
  decimals: number;
  explorer: string;
  isTestnet: boolean;
  rpcs: DirectoryRpc[];
  aliases: string;
  bundled?: boolean;
};

function clean(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length > max || /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/.test(value)) return '';
  return value.trim();
}

// The manual form can target a local node. A remote directory cannot suggest
// one, an API-key template, a login URL or an endpoint with a query token.
function publicUrl(value: unknown): string {
  const raw = clean(value, 512);
  if (!/^https:\/\/[a-z0-9.-]+(?::\d+)?(?:\/[^?#\\\s{}<>]*)?$/i.test(raw) || /api[_-]?key|%7[bd]|your[_-]?key/i.test(raw)) return '';
  try {
    const url = new URL(raw);
    if (!/\.[a-z]{2,}$/i.test(url.hostname) || /\.(?:localhost|local|internal|home|lan)$/i.test(url.hostname)) return '';
    return url.href;
  } catch {
    return '';
  }
}

// Small local subset of the registry. An RPC still needs an explicit selection
// and the same chain ID check as a live result. No request goes to these on open.
const featured = [
  [8453, 'Base', 'ETH', 'mainnet.base.org', 'basescan.org'],
  [56, 'BNB Smart Chain Mainnet', 'BNB', [
    'bsc-dataseed.bnbchain.org', 'bsc-dataseed1.bnbchain.org', 'bsc-dataseed2.bnbchain.org',
    'bsc-dataseed3.bnbchain.org', 'bsc-dataseed4.bnbchain.org', 'bsc-rpc.publicnode.com', 'bsc.drpc.org',
  ], 'bscscan.com'],
  [10, 'OP Mainnet', 'ETH', 'mainnet.optimism.io', 'optimistic.etherscan.io'],
  [43114, 'Avalanche C-Chain', 'AVAX', 'api.avax.network/ext/bc/C/rpc', 'snowscan.xyz'],
  [100, 'Gnosis', 'XDAI', 'rpc.gnosischain.com', 'gnosisscan.io'],
  [324, 'zkSync Mainnet', 'ETH', 'mainnet.era.zksync.io', 'explorer.zksync.io'],
  [59144, 'Linea', 'ETH', 'rpc.linea.build', 'lineascan.build'],
  [534352, 'Scroll', 'ETH', 'rpc.scroll.io', 'scrollscan.com'],
  [146, 'Sonic Mainnet', 'S', 'rpc.soniclabs.com', 'sonicscan.org'],
  [130, 'Unichain', 'ETH', 'mainnet.unichain.org', 'uniscan.xyz'],
  [143, 'Monad', 'MON', 'rpc.monad.xyz', 'monadvision.com'],
  [57073, 'Ink', 'ETH', 'rpc-gel.inkonchain.com', 'explorer.inkonchain.com'],
  [84532, 'Base Sepolia Testnet', 'ETH', 'sepolia.base.org', 'sepolia.basescan.org', true],
  [11155420, 'OP Sepolia Testnet', 'ETH', 'sepolia.optimism.io', 'sepolia-optimism.etherscan.io', true],
  [421614, 'Arbitrum Sepolia', 'ETH', 'sepolia-rollup.arbitrum.io/rpc', 'sepolia.arbiscan.io', true],
  [80002, 'Amoy', 'POL', 'rpc-amoy.polygon.technology', 'amoy.polygonscan.com', true],
] as const;

export const bundledDirectory: DirectoryNetwork[] = featured.map(([chainId, name, symbol, rpc, explorer, isTestnet]) => ({
  chainId, name, symbol, decimals: 18, isTestnet: !!isTestnet, bundled: true,
  aliases: [name, symbol, chainId === 10 ? 'optimism' : '', chainId === 56 ? 'bsc' : ''].join(' ').toLowerCase(),
  explorer: new URL('https://' + explorer).href,
  rpcs: (typeof rpc === 'string' ? [rpc] : rpc).map((host) => ({ url: new URL('https://' + host).href, tracking: 'unspecified' })),
}));

export function parseDirectory(data: DirectoryChain[]): DirectoryNetwork[] {
  const networks = new Map<number, DirectoryNetwork>();
  for (const item of data) {
    const { chainId, isTestnet, nativeCurrency, redFlags } = item;
    if (networks.has(chainId) || redFlags.length) continue;
    const name = clean(item.name, 64);
    const symbol = clean(nativeCurrency.symbol, 12);
    if (!name || !symbol) continue;
    const endpoints = new Map<string, DirectoryRpc>();
    for (const entry of item.rpcs) {
      const url = publicUrl(entry.url);
      if (url && !endpoints.has(url)) endpoints.set(url, { url, tracking: entry.tracking });
    }
    if (!endpoints.size) continue;
    const aliases = [name, symbol, item.shortName, item.chainSlug].join(' ').toLowerCase();
    networks.set(chainId, {
      chainId, name, symbol, decimals: nativeCurrency.decimals, explorer: publicUrl(item.blockExplorer),
      isTestnet, rpcs: [...endpoints.values()], aliases,
    });
  }
  if (!networks.size) throw new Error('No usable networks returned.');
  const first: DirectoryNetwork[] = [];
  for (const [id] of featured) {
    const chain = networks.get(id);
    if (chain) first.push(chain);
    networks.delete(id);
  }
  return [...first, ...networks.values()];
}

export async function fetchDirectory(refresh: boolean): Promise<DirectoryNetwork[]> {
  return parseDirectory(await fetchChainDirectory(refresh));
}

export function searchDirectory(list: DirectoryNetwork[], query: string, added: Set<number>, showTestnets: boolean) {
  const term = query.trim().toLowerCase();
  return list.filter((n) => !added.has(n.chainId) && (showTestnets || !n.isTestnet) &&
    (!term || String(n.chainId) === term || n.aliases.includes(term)))
    .sort((a, b) => Number(String(b.chainId) === term) - Number(String(a.chainId) === term) ||
      Number(b.name.toLowerCase() === term) - Number(a.name.toLowerCase() === term));
}

export function rpcPrivacy(mode: RpcMode, url = ''): string {
  if (isLocalRpc(url.trim())) return 'Requests go directly to the local node on this device.';
  if (mode === 'direct') return 'The RPC provider sees your IP address and the public addresses you query.';
  return `Requests go through ${mode === 'nox' ? 'Nox' : 'Nym'} to protect your IP address. The RPC provider sees the public addresses you query.`;
}

export function networkLabel({ chainId, isTestnet, rpcHost }: Pick<Network, 'chainId' | 'isTestnet' | 'rpcHost'>): string {
  if (isTestnet) return 'Testnet';
  const known = (n: { chainId: number; isTestnet: boolean }) => n.chainId === chainId && !n.isTestnet;
  if (BUILT_IN_NETWORKS.some(known) || bundledDirectory.some(known)) return 'Mainnet';
  if (chainId === 31337 || chainId === 1337 || (rpcHost && isLocalRpc(`http://${rpcHost}`))) return 'Local network';
  return 'Custom network';
}
