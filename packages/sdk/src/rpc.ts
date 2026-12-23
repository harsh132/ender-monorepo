import { FallbackProvider, JsonRpcProvider, type AbstractProvider } from 'ethers';

import type { NetworkInfo } from './networks';

/**
 * A provider for one network, for one read, one preview or one send: the caller destroys it. None
 * is kept, so a change to a network's RPCs needs nothing more.
 *
 * `staticNetwork`: no `eth_chainId` before the calls, and a transaction is signed for the chain ID
 * in the list, so an RPC of another chain cannot get it replayed there. Batches of 3 at most: the
 * free endpoints refuse a larger batch (Ender's `rpcBatchLimit`).
 *
 * `stallTimeout`: how long an RPC can be silent before the next one is asked too.
 */
export const providerFor = (n: Pick<NetworkInfo, 'chainId' | 'rpcUrls'>, stallTimeout = 3_000): AbstractProvider => {
  const options = { staticNetwork: true, batchMaxCount: 3 };
  const list = n.rpcUrls.map((u) => new JsonRpcProvider(u, n.chainId, options));
  if (list.length === 1) return list[0]!;
  // The first answer, in the order of the list: a balance needs no quorum, and a quorum doubles the time.
  return new FallbackProvider(
    list.map((provider, i) => ({ provider, priority: i + 1, stallTimeout })),
    n.chainId,
    { quorum: 1 },
  );
};
