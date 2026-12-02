/**
 * Sums over the holdings.
 *
 * Money is counted in cents, one holding at a time. Thus each total is the exact sum of the parts
 * that a screen shows below it: a product of a sum of amounts can be one cent more.
 */
import type { Side } from '@ender/design';

import { PRIVATE } from './index';
import type { Holding, TokenInfo } from './index';

/** The holdings to sum. Each part that is not given takes all: `{}` is the whole wallet. */
export type Where = {
  token?: string;
  network?: string;
  /** The private balance, or all the public addresses together. */
  side?: Side;
  /** One owner: `PRIVATE`, or one public address. */
  owner?: string;
};

const matches = (h: Holding, { token, network, side, owner }: Where): boolean =>
  (token === undefined || h.token === token) &&
  (network === undefined || h.network === network) &&
  (side === undefined || (h.owner === PRIVATE) === (side === 'private')) &&
  (owner === undefined || h.owner === owner);

export const holdingsOf = (holdings: Holding[], where: Where): Holding[] => holdings.filter((h) => matches(h, where));

/** The amount of one token, in whole tokens. */
export const amountOf = (holdings: Holding[], where: Where & { token: string }): number => holdingsOf(holdings, where).reduce((sum, h) => sum + h.amount, 0);

/** The keys of the networks that the wallet has something on: a holding, or an activity. */
export const networksUsed = (holdings: Holding[], activity: { network: string }[]): Set<string> => new Set([...holdings, ...activity].map((x) => x.network));

/** The value in US dollars, to the cent. A token without a price counts as nothing. */
export const worthOf = (holdings: Holding[], tokens: TokenInfo[], where: Where = {}): number => {
  const price = new Map(tokens.map((t) => [t.symbol, t.price]));
  // The small addition: a product such as 0.15 × 3412.5 is a hair below its half cent.
  return holdingsOf(holdings, where).reduce((cents, h) => cents + Math.round((h.amount * (price.get(h.token) ?? 0) + 1e-9) * 100), 0) / 100;
};
