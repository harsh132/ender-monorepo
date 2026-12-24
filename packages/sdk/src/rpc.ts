import { FallbackProvider, FetchRequest, JsonRpcProvider, isError, type AbstractProvider } from 'ethers';

import type { NetworkInfo } from './networks';

/**
 * A provider for one network, for one read, one preview or one send: the caller destroys it. None
 * is kept, so a change to a network's RPCs needs nothing more.
 *
 * `staticNetwork`: no `eth_chainId` before the calls, and a transaction is signed for the chain ID
 * in the list, so an RPC of another chain cannot get it replayed there. Batches of 3 at most: the
 * free endpoints refuse a larger batch (Ender's `rpcBatchLimit`).
 */
export const providerFor = (n: Pick<NetworkInfo, 'chainId' | 'rpcUrls'>): AbstractProvider => {
  const options = { staticNetwork: true, batchMaxCount: 3 };
  const list = n.rpcUrls.map((u) => new JsonRpcProvider(u, n.chainId, options));
  if (list.length === 1) return list[0]!;
  // The first answer, in the order of the list: a balance needs no quorum, and a quorum doubles the time.
  return new FallbackProvider(
    list.map((provider, i) => ({ provider, priority: i + 1, stallTimeout: 3_000 })),
    n.chainId,
    { quorum: 1 },
  );
};

/** What a balance read needs of a provider. */
export type Reader = Pick<AbstractProvider, 'call' | 'getBalance'>;

/**
 * The reads of one address on one network. The first RPC of the list is asked; the next one only when
 * it fails, or is silent for `stallTimeout`. The first answer counts. ethers' `FallbackProvider` asks
 * each RPC for its block first and waits for all of them, so one silent RPC holds back the others.
 *
 * One reader for each address: ethers puts the calls of one provider in one HTTP request, which would
 * tell the RPC that the addresses are one wallet's.
 */
export const readerFor = (n: Pick<NetworkInfo, 'chainId' | 'rpcUrls'>, stallTimeout: number): Reader & { destroy(): void } => {
  const list = n.rpcUrls.map((u) => {
    const request = new FetchRequest(u);
    // On a 429, ethers sends the request again by itself, also after `destroy`. Here the next RPC is asked, and the caller reads again later.
    request.retryFunc = async () => false;
    return new JsonRpcProvider(request, n.chainId, { staticNetwork: true, batchMaxCount: 3 });
  });
  let destroyed = false;
  const first = <T>(ask: (p: AbstractProvider) => Promise<T>): Promise<T> =>
    new Promise((resolve, reject) => {
      let next = 0;
      let waiting = 0;
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const end = (settle: () => void): void => {
        done = true;
        clearTimeout(timer);
        settle();
      };
      const askNext = (): void => {
        clearTimeout(timer);
        if (done || destroyed || next >= list.length) return;
        const p = list[next++]!;
        waiting++;
        if (next < list.length) timer = setTimeout(askNext, stallTimeout);
        ask(p).then(
          (value) => end(() => resolve(value)),
          (e) => {
            waiting--;
            // A revert is the contract's answer: another RPC gives the same.
            if (isError(e, 'CALL_EXCEPTION')) return end(() => reject(e));
            askNext();
            if (!waiting) end(() => reject(e));
          },
        );
      };
      if (destroyed || !list.length) return reject(new Error('No RPC to ask.'));
      askNext();
    });
  return {
    call: (tx) => first((p) => p.call(tx)),
    getBalance: (address) => first((p) => p.getBalance(address)),
    destroy: () => {
      destroyed = true;
      for (const p of list) p.destroy();
    },
  };
};
