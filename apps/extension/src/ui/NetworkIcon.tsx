// Static web3icons artwork, keyed only by chain ID. Never load an image supplied by a directory.
const marks: Record<number, string> = {
  1: 'ethereum',
  10: 'optimism',
  25: 'cronos',
  56: 'binance-smart-chain',
  61: 'ethereum-classic',
  100: 'gnosis',
  130: 'unichain',
  137: 'polygon',
  143: 'monad',
  146: 'sonic',
  250: 'fantom',
  324: 'zksync',
  369: 'pulsechain',
  480: 'world',
  999: 'hyper-evm',
  1088: 'metis-andromeda',
  1101: 'polygon-zkevm',
  1329: 'sei-network',
  1868: 'soneium',
  2741: 'abstract',
  5000: 'mantle',
  8453: 'base',
  33139: 'apechain',
  42161: 'arbitrum-one',
  42170: 'arbitrum-nova',
  42220: 'celo',
  43114: 'avalanche',
  57073: 'ink',
  59144: 'linea',
  80094: 'berachain',
  81457: 'blast',
  534352: 'scroll',
  7777777: 'zora',
  11155111: 'sepolia',
};

type Chain = { chainId: number; name: string };
// Give light marks enough contrast in both colour schemes.
const darkDisc = new Set([56, 42220, 5000, 81457, 999, 1088, 11155111]);

export const NetworkIcon = ({ network, size = 36 }: { network: Chain; size?: number }) => {
  const { name, chainId } = network;
  const mark = marks[chainId];
  const initial = Array.from(name.trim())[0]?.toUpperCase() ?? '?';
  return (
    <span className="network-icon" aria-hidden="true" style={{
      width: size, height: size, fontSize: Math.round(size * .44),
      background: !mark ? `hsl(${(chainId * 137.508) % 360} 38% 34%)` : darkDisc.has(chainId) ? '#30363e' : undefined,
    }} data-initial={mark ? undefined : initial}>
      {mark && <img src={`art/networks/${mark}.svg`} alt="" />}
    </span>
  );
};
