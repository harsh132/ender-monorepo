/**
 * The parts of a payment that come from the wallet's data: what can pay, what it has, and whom the
 * wallet paid before. The rules that read no wallet data are in `@ender/design`.
 */
import { addressKind, parseAmount, toUnits, tokensFor } from '@ender/design';

import type { NetworkInfo } from '@ender/sdk';

import { PRIVATE, hasPrivate } from './wallet';
import type { Activity, Holding, TokenInfo } from './wallet';
import type { PublicAddress } from './wallet/addresses';
import { assetKey, holdingsOf, tokenAt, worthOf, worthText } from './wallet/holdings';

/** One thing that a source has: a token on a network. `amount` is the holding's exact text; `worth` is 0 for a token with no price. */
export type Asset = { token: TokenInfo; amount: string; worth: number };

/** What can pay: the private balance (`PRIVATE`), or one public address. `worth`: null when each of its assets has no price. */
export type Source = { owner: string; label: string; worth: string | null; assets: Asset[] };

/** What one owner has, the largest value first. */
export const assetsOf = (holdings: Holding[], tokens: TokenInfo[], owner: string): Asset[] =>
  holdingsOf(holdings, tokens, { owner })
    .map((h) => ({ token: tokenAt(tokens, h.network, h.token), amount: h.amount, worth: worthOf([h], tokens) }))
    .sort((a, b) => b.worth - a.worth);

/** The private balance first, then each public address of the list. */
export const sourcesOf = (holdings: Holding[], tokens: TokenInfo[], addresses: PublicAddress[]): Source[] =>
  [{ owner: PRIVATE, label: 'Private balance' }, ...addresses.map((a) => ({ owner: a.address, label: a.label }))].map((s) => ({
    ...s,
    worth: worthText(holdings, tokens, { owner: s.owner }),
    assets: assetsOf(holdings, tokens, s.owner),
  }));

/**
 * The sources with only their assets on a network that has the private balance and the swap: what a
 * make private and a swap can offer. A network that the user added has neither (`hasPrivate`).
 */
export const onPrivateNetworks = (sources: Source[], networks: NetworkInfo[]): Source[] => sources.map((s) => ({ ...s, assets: s.assets.filter((a) => hasPrivate(networks, a.token.network)) }));

/** What a form keeps of its chosen asset, so that another source can give the same one: its `assetKey` and its network. */
export type Want = { asset: string; network: string };
export const wantOf = (asset?: Asset): Want | undefined => asset && { asset: assetKey(asset.token), network: asset.token.network };

/** The same asset (`assetKey`), on any network: a typed amount stays for it. */
export const sameAsset = (a?: Asset, b?: Asset): boolean => !!a && !!b && assetKey(a.token) === assetKey(b.token);

/** The same token: the same network and contract. */
export const sameToken = (a?: TokenInfo, b?: TokenInfo): boolean => !!a && !!b && a.network === b.network && a.address === b.address;

/**
 * The asset of a source for a wanted asset (`assetKey`): on the wanted network first, then on
 * another one. A source that does not have it gives its largest asset. `only`: the wanted one on the
 * wanted network, or nothing.
 */
export const assetOf = (assets: Asset[], want?: { asset?: string; network?: string; only?: boolean } | null): Asset | undefined =>
  assets.find((a) => assetKey(a.token) === want?.asset && a.token.network === want?.network) ?? (want?.only ? undefined : (assets.find((a) => assetKey(a.token) === want?.asset) ?? assets[0]));

/**
 * The source that the form starts with. A given owner pays. For an asset (`assetKey`), the private
 * balance pays if it has it, or else the public address with the most of it. With no wish, the
 * private balance pays, or the first source that has something.
 */
export const sourceFor = (sources: Source[], want: { owner?: string; asset?: string }): Source | undefined => {
  // Only to compare: a number is enough.
  const has = (s: Source): number => s.assets.filter((a) => assetKey(a.token) === want.asset).reduce((sum, a) => sum + Number(a.amount), 0);
  const holders = want.asset ? sources.filter((s) => has(s) > 0) : [];
  return (
    sources.find((s) => s.owner === want.owner) ??
    holders.find((s) => s.owner === PRIVATE) ??
    [...holders].sort((a, b) => has(b) - has(a))[0] ??
    sources.find((s) => s.assets.length > 0) ??
    sources[0]
  );
};

/**
 * What the amount of a form gives to the wallet: decimal text in whole tokens, or null for no amount.
 * Typed in the token, it is the typed text, normalised. "Max" is the holding's own text, so that all
 * of it goes. Typed in dollars, it is the tokens that the dollars buy, rounded down (`tokensFor`).
 * `over` (more than the source has) compares base units, with no tolerance. `fine`: the text has
 * more decimals than the token has.
 */
export const countOf = (asset: Asset | undefined, text: string, inUsd: boolean, max: boolean): { count: string | null; wrong: boolean; fine: boolean; over: boolean } => {
  if (!asset) return { count: null, wrong: false, fine: false, over: false };
  const { token } = asset;
  const typed = parseAmount(text);
  const asked = max ? asset.amount : typed === null ? null : inUsd && token.price ? tokensFor(typed, token.price, token.decimals) : typed;
  const units = asked === null ? null : toUnits(asked, token.decimals);
  const fine = asked !== null && units === null;
  return {
    // No base unit is no amount: dollars that buy less than one unit, for example.
    count: units ? asked : null,
    wrong: (!max && text.trim() !== '' && typed === null) || fine,
    fine,
    over: units !== null && units > (toUnits(asset.amount, token.decimals) ?? 0n),
  };
};

/** Two addresses or names are the same receiver. */
export const sameReceiver = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** A payment that failed did not pay the receiver. */
const paid = (a: Activity): a is Activity & { counterparty: string } => a.kind === 'send' && a.status !== 'failed' && !!a.counterparty;

/**
 * How many times the wallet paid this receiver, and when it paid last. The wallet says this before
 * a payment: an address that was never paid can be a mistake, or one that only looks like a known one.
 * `last` is null also when no payment has a known time.
 */
export const paidTo = (activity: Activity[], to: string): { times: number; last: number | null } => {
  const payments = activity.filter((a) => paid(a) && sameReceiver(a.counterparty, to));
  return { times: payments.length, last: payments.reduce<number | null>((last, a) => (a.at === null ? last : Math.max(last ?? 0, a.at)), null) };
};

/** The receivers that the wallet paid, the last one first, each one time. Only those that a payment can go to again: a whole address, or a name. */
export const receiversOf = (activity: Activity[]): string[] => {
  const found = new Map<string, string>();
  for (const a of activity) if (paid(a) && addressKind(a.counterparty) && !found.has(a.counterparty.toLowerCase())) found.set(a.counterparty.toLowerCase(), a.counterparty);
  return [...found.values()];
};
