import type { Chain } from './engine/protocol';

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
