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
};

export type SwapRouter = {
  /** The services of a network, each with the one contract that its swaps call and approve. None: no service runs there. */
  services(chainId: number): readonly { name: string; contract: string }[];
  /** The best route of the asked services. Throws when none has one. */
  route(ask: SwapAsk): Promise<SwapRoute>;
};

/** The best route of `ask.services`, after the SDK's own checks: the port is outside the SDK. Throws a `SendError`. */
export const checkedRoute = async (router: SwapRouter, ask: SwapAsk): Promise<SwapRoute> => {
  let route: SwapRoute;
  try {
    route = await router.route(ask);
  } catch (e) {
    throw Object.assign(new SendError('No swap service has a route for this swap now. Try again, or change the amount.', 'network'), { cause: e });
  }
  const known = router.services(ask.chainId).some((s) => s.name === route.service && ask.services.includes(s.name) && s.contract.toLowerCase() === route.to.toLowerCase());
  const least = (route.quote * (10_000n - ask.slippageBps)) / 10_000n;
  // 0.1% of room: a service takes its fee and rounds in its own way.
  if (!known || route.quote <= 0n || route.least < (least * 999n) / 1000n || route.value !== (ask.sell.token === null ? ask.amount : 0n)) {
    throw new SendError('A swap service gave a route that the wallet does not accept. Nothing was sent.', 'invalid');
  }
  return route;
};
