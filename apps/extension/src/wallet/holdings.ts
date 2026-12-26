/**
 * Sums over the holdings.
 *
 * An amount is exact decimal text, and a sum of amounts is exact too. Money is a number for show
 * only, and it is counted in cents, one holding at a time. Thus each total is the exact sum of the
 * parts that a screen shows below it: a product of a sum of amounts can be one cent more.
 */
import { short, sumAmounts, usd } from '@ender/design';
import type { Side } from '@ender/design';
import type { NetworkInfo } from '@ender/sdk';

import { groupOf } from '../registry';
import type { Group } from '../registry';
import { PRIVATE, hasPrivate } from './index';
import type { Holding, TokenInfo } from './index';

/**
 * The token at a network and an address. A token that the list does not have, which an old activity
 * can name, gets its address as its name, and no price.
 */
export const tokenAt = (tokens: TokenInfo[], network: string, address: string | null): TokenInfo =>
  tokens.find((t) => t.network === network && t.address === address) ?? {
    network,
    address,
    symbol: address ? short(address) : '?',
    name: address ? short(address) : '?',
    decimals: 18,
    builtIn: false,
    price: null,
  };

/**
 * What makes tokens on several networks one asset in the lists: the symbol of a built-in token (ETH
 * on two mainnets is one row). Test funds always stay on their own network. A token that is not built in is an asset of its own, also with a
 * built-in token's symbol: it can call itself "USDC", and it must never be in the real USDC's row.
 * The routes, the search and the token sheet name an asset with this key. A group of the registry has
 * no part in it: a form must never take WETH for ETH.
 */
export const assetKey = (token: TokenInfo): string => (token.builtIn && !token.isTestnet && !token.separateUnits ? token.symbol : `${token.network}:${token.address}`);

/** The holdings to sum. Each part that is not given takes all: `{}` is the whole wallet. */
export type Where = {
  /** An `assetKey`. */
  asset?: string;
  /** The ID of a group of the registry: each of its assets. */
  group?: string;
  network?: string;
  /** The private balance, or all the public addresses together. */
  side?: Side;
  /** One owner: `PRIVATE`, or one public address. */
  owner?: string;
};

export const holdingsOf = (holdings: Holding[], tokens: TokenInfo[], { asset, group, network, side, owner }: Where): Holding[] =>
  holdings.filter(
    (h) =>
      (asset === undefined || assetKey(tokenAt(tokens, h.network, h.token)) === asset) &&
      (group === undefined || groupOf(tokenAt(tokens, h.network, h.token))?.id === group) &&
      (network === undefined || h.network === network) &&
      (side === undefined || (h.owner === PRIVATE) === (side === 'private')) &&
      (owner === undefined || h.owner === owner),
  );

/** The amount of one asset or of one group, as exact decimal text in whole tokens. "0" for none. */
export const amountOf = (holdings: Holding[], tokens: TokenInfo[], where: Where & ({ asset: string } | { group: string })): string =>
  sumAmounts(holdingsOf(holdings, tokens, where).map((h) => h.amount));

/** An asset that the wallet holds, under its `assetKey`. `token`: its first token in the list, which gives the name. */
export type Held = { key: string; token: TokenInfo };

/** The assets among some holdings, in the order of the token list. */
export const assetsIn = (holdings: Holding[], tokens: TokenInfo[], where: Where = {}): Held[] => {
  const keys = new Set(holdingsOf(holdings, tokens, where).map((h) => assetKey(tokenAt(tokens, h.network, h.token))));
  const found = new Map<string, Held>();
  for (const token of tokens) {
    const key = assetKey(token);
    if (keys.has(key) && !found.has(key)) found.set(key, { key, token });
  }
  return [...found.values()];
};

/**
 * The rows of a list of tokens: the assets of one group of the registry are one row, where the wallet
 * holds two or more of them. One alone keeps its own name: a row that says "Bitcoin" must not hide
 * that all of it is BTCB.
 */
export const rowsOf = (holdings: Holding[], tokens: TokenInfo[], where: Where = {}): (Held | { group: Group })[] => {
  const assets = assetsIn(holdings, tokens, where).map((held) => ({ held, group: groupOf(held.token) }));
  const done = new Set<string>();
  return assets.flatMap(({ held, group }): (Held | { group: Group })[] => {
    if (!group || assets.filter((x) => x.group?.id === group.id).length < 2) return [held];
    if (done.has(group.id)) return [];
    done.add(group.id);
    return [{ group }];
  });
};

/**
 * The deposit to offer to make private: the most valuable public holding of the user's own addresses,
 * worth a dollar or more. A built-in token only: anyone can send a token of their own to an address,
 * and the wallet must not ask the user to act on it. Not an old amount, which can be gone. `null`: none.
 */
export const firstPublic = (holdings: Holding[], tokens: TokenInfo[], networks: NetworkInfo[], owners: string[]): { holding: Holding; token: TokenInfo; worth: number } | null =>
  holdings
    .filter((h) => !h.old && owners.includes(h.owner) && hasPrivate(networks, h.network))
    .map((holding) => ({ holding, token: tokenAt(tokens, holding.network, holding.token), worth: worthOf([holding], tokens) }))
    .filter((x) => x.token.builtIn && !x.token.isTestnet && x.worth >= 1)
    .sort((a, b) => b.worth - a.worth)[0] ?? null;

/** The keys of the networks that the wallet has something on: a holding, or an activity. */
export const networksUsed = (holdings: Holding[], activity: { network: string }[]): Set<string> => new Set([...holdings, ...activity].map((x) => x.network));

/**
 * The value in US dollars, to the cent, rounded down: it is what the user has. A token without a
 * price counts as nothing.
 */
export const worthOf = (holdings: Holding[], tokens: TokenInfo[], where: Where = {}): number =>
  // The small addition: a product such as 2.3 × 100 is a hair below 230.
  holdingsOf(holdings, tokens, where).reduce((cents, h) => cents + Math.floor(Number(h.amount) * (tokenAt(tokens, h.network, h.token).price ?? 0) * 100 + 1e-6), 0) / 100;

/**
 * The dollar value of some holdings as a screen writes it. Null when each of them has no price: an
 * amount with no price is not "$0.00". Where some have a price, the value counts those only, and
 * `unpriced` names the rest.
 */
export const worthText = (holdings: Holding[], tokens: TokenInfo[], where: Where = {}): string | null => {
  const some = holdingsOf(holdings, tokens, where);
  return some.length > 0 && some.every((h) => tokenAt(tokens, h.network, h.token).price === null) ? null : usd(worthOf(some, tokens), 'down');
};

/** The assets with no price among some holdings, one time each (`assetKey`): a total does not count them. */
export const unpriced = (holdings: Holding[], tokens: TokenInfo[], where: Where = {}): number =>
  new Set(holdingsOf(holdings, tokens, where).map((h) => tokenAt(tokens, h.network, h.token)).filter((t) => t.price === null).map(assetKey)).size;

/** What a total says of the tokens that it does not count. Null: it counts each one. */
export const notCounted = (count: number): string | null => (count === 0 ? null : `Not in the total: ${count} ${count === 1 ? 'token' : 'tokens'} with no price.`);
