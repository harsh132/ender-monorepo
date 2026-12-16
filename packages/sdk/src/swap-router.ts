import type { NetworkInfo } from './networks';
import { providerFor } from './rpc';
import { SendError } from './send';

/**
 * What finds the route of a swap: services outside the SDK (`packages/swap`), behind this port. The
 * SDK asks it, checks what it gives, and runs it: it approves exactly the amount, for a known
 * contract only, and the least result is enforced on chain.
 */

/** An asset of a swap. `token`: lower case; null for the native currency. */
export type SwapAsset = { token: string | null; decimals: number };

export type SwapAsk = {
  chainId: number;
  sell: SwapAsset;
  buy: SwapAsset;
  /** What is sold, in base units. */
  amount: bigint;
  /** The address that swaps and that gets the result. Only a service that makes the transaction may learn it. */
  taker: string;
  /** The least result, below the quote, in parts of 10 000. */
  slippageBps: bigint;
  /** Unix seconds: the swap must not run after this, where the service has such a limit. */
  deadline: number;
  /** The services that can answer, by name. */
  services: readonly string[];
  /** A bridge: the result arrives at `receiver` on this other network, and `buy` is an asset of that one. What cannot arrive comes back to `taker`. */
  arrives?: { chainId: number; receiver: string };
};

/** A swap's transaction, from `taker` to `to`, which takes the sold token with an allowance. */
export type SwapRoute = {
  /** The service's name, as the review shows it. */
  service: string;
  to: string;
  data: string;
  value: bigint;
  /** What arrives as of now, after the service's fees, and the least that its contract accepts. Base units. */
  quote: bigint;
  least: bigint;
  /** A bridge: how long its money is on the way, in seconds, as the service expects it. */
  seconds?: number;
};

/**
 * The end of a bridge's way, as its service sees it. `refunded`: the money came back to the address
 * that sent it, on the network that it left. `hash`: the transaction that paid out; `amount`: what arrived, in base units.
 */
export type Arrival = { status: 'arrived' | 'refunded' | 'failed'; hash?: string; amount?: string };

export type SwapRouter = {
  /**
   * The services of a network, each with the one contract that its swaps call and approve. None: no
   * service runs there. `toChainId`: the ones that bridge to that network.
   */
  services(chainId: number, toChainId?: number): readonly { name: string; contract: string }[];
  /** The best route of the asked services. Throws when none has one. */
  route(ask: SwapAsk): Promise<SwapRoute>;
  /** Where the money of a bridge's transaction is. Null: still on its way. Throws when the service does not answer. */
  arrival(bridge: { chainId: number; toChainId: number; hash: string }): Promise<Arrival | null>;
};

/**
 * Before a bridge that gives the native currency at `address`: Across gives a contract the wrapped
 * token in its place, which that contract may not know. An address that only delegated (EIP-7702) gets
 * the native currency. Throws a `SendError`.
 */
export const takesNative = async (n: NetworkInfo, address: string): Promise<void> => {
  const provider = providerFor(n);
  let code: string;
  try {
    code = await provider.getCode(address);
  } catch {
    throw new SendError(`${n.shortName} did not answer. Try again.`, 'network');
  } finally {
    provider.destroy();
  }
  if (code !== '0x' && !/^0xef0100/i.test(code)) throw new SendError(`That address is a contract on ${n.shortName}. A bridge cannot give it ${n.nativeCurrency.symbol}: choose another token.`, 'invalid');
};

/** The best route of `ask.services`, after the SDK's own checks: the port is outside the SDK. Throws a `SendError`. */
export const checkedRoute = async (router: SwapRouter, ask: SwapAsk): Promise<SwapRoute> => {
  let route: SwapRoute;
  try {
    route = await router.route(ask);
  } catch (e) {
    const what = ask.arrives ? 'No bridge takes this now.' : 'No swap service has a route for this swap now.';
    throw Object.assign(new SendError(`${what} Try again, or change the amount.`, 'network'), { cause: e });
  }
  const known = router.services(ask.chainId, ask.arrives?.chainId).some((s) => s.name === route.service && ask.services.includes(s.name) && s.contract.toLowerCase() === route.to.toLowerCase());
  const least = (route.quote * (10_000n - ask.slippageBps)) / 10_000n;
  // 0.1% of room: a service takes its fee and rounds in its own way.
  if (!known || route.quote <= 0n || route.least < (least * 999n) / 1000n || route.value !== (ask.sell.token === null ? ask.amount : 0n)) {
    throw new SendError('A swap service gave a route that the wallet does not accept. Nothing was sent.', 'invalid');
  }
  return route;
};
