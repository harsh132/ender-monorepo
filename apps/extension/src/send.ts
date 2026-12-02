/**
 * The parts of a payment that come from the wallet's data: what can pay, what it has, and whom the
 * wallet paid before.
 */
import { addressKind } from '@ender/design';

import { PRIVATE } from './wallet';
import type { Activity, Holding, TokenInfo } from './wallet';
import type { PublicAddress } from './wallet/addresses';
import { holdingsOf, worthOf } from './wallet/holdings';

/** One thing that a source has: a token on a network. */
export type Asset = { token: string; network: string; amount: number; worth: number };

/** What can pay: the private balance (`PRIVATE`), or one public address. */
export type Source = { owner: string; label: string; worth: number; assets: Asset[] };

/** What one owner has, the largest value first. */
export const assetsOf = (holdings: Holding[], tokens: TokenInfo[], owner: string): Asset[] =>
  holdingsOf(holdings, { owner })
    .map((h) => ({ token: h.token, network: h.network, amount: h.amount, worth: worthOf([h], tokens) }))
    .sort((a, b) => b.worth - a.worth);

/** The private balance first, then each public address of the list. */
export const sourcesOf = (holdings: Holding[], tokens: TokenInfo[], addresses: PublicAddress[]): Source[] =>
  [{ owner: PRIVATE, label: 'Private balance' }, ...addresses.map((a) => ({ owner: a.address, label: a.label }))].map((s) => ({
    ...s,
    worth: worthOf(holdings, tokens, { owner: s.owner }),
    assets: assetsOf(holdings, tokens, s.owner),
  }));

/**
 * The asset of a source for a wanted token: on the wanted network first, then on another one. A
 * source that does not have the token gives its largest asset.
 */
export const assetOf = (assets: Asset[], want?: { token?: string; network?: string } | null): Asset | undefined =>
  assets.find((a) => a.token === want?.token && a.network === want?.network) ?? assets.find((a) => a.token === want?.token) ?? assets[0];

/**
 * The source that the form starts with. A given owner pays. For a token, the private balance pays
 * if it has the token, or else the public address with the most of it. With no wish, the private
 * balance pays, or the first source that has something.
 */
export const sourceFor = (sources: Source[], want: { owner?: string; token?: string }): Source | undefined => {
  const has = (s: Source): number => s.assets.filter((a) => a.token === want.token).reduce((sum, a) => sum + a.amount, 0);
  const holders = want.token ? sources.filter((s) => has(s) > 0) : [];
  return (
    sources.find((s) => s.owner === want.owner) ??
    holders.find((s) => s.owner === PRIVATE) ??
    [...holders].sort((a, b) => has(b) - has(a))[0] ??
    sources.find((s) => s.assets.length > 0) ??
    sources[0]
  );
};

/** Two addresses or names are the same receiver. */
export const sameReceiver = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

const paid = (a: Activity): a is Activity & { counterparty: string } => a.kind === 'send' && !!a.counterparty;

/**
 * How many times the wallet paid this receiver, and when it paid last. The wallet says this before
 * a payment: an address that was never paid can be a mistake, or one that only looks like a known one.
 */
export const paidTo = (activity: Activity[], to: string): { times: number; last: number | null } => {
  const payments = activity.filter((a) => paid(a) && sameReceiver(a.counterparty, to));
  return { times: payments.length, last: payments.reduce<number | null>((last, a) => Math.max(last ?? 0, a.at), null) };
};

export const paidText = (times: number): string => (times === 0 ? 'Never paid' : times === 1 ? 'Paid one time' : `Paid ${times} times`);

/** The receivers that the wallet paid, the last one first, each one time. Only those that a payment can go to again: a whole address, or a name. */
export const receiversOf = (activity: Activity[]): string[] => {
  const found = new Map<string, string>();
  for (const a of activity) if (paid(a) && addressKind(a.counterparty) && !found.has(a.counterparty.toLowerCase())) found.set(a.counterparty.toLowerCase(), a.counterparty);
  return [...found.values()];
};

/**
 * The tokens for an amount of dollars: to 8 decimals, and never worth more than the dollars. The
 * user confirms the amount with all its digits, so it must be a number that a person can read.
 */
export const tokensFor = (dollars: number, price: number): number => Math.floor((dollars / price) * 1e8 + 1e-6) / 1e8;
