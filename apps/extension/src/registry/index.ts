/**
 * What Ender's registry (https://github.com/ender-money/registry) says of the tokens: who is behind
 * each one, and which ones are versions of one asset. `registry.json` is a copy of one version, and
 * `scripts/registry.mjs` writes it: the wallet asks no server what the user's tokens are.
 */
import type { TokenInfo } from '../wallet';
import data from './registry.json';

export type Group = {
  id: string;
  name: string;
  symbol: string;
  /** What the asset is. */
  description: string;
  /** How its versions differ, and who each one depends on. */
  about: string;
  /** A file of the build. */
  icon: string;
};

export type Listing = {
  symbol: string;
  name: string;
  decimals: number;
  /**
   * `native`: the network's own currency. `wrapped`: that currency as a token. `issued`: made on this
   * network by its issuer. `bridged`: stands for a token of another network.
   */
  kind: 'native' | 'wrapped' | 'issued' | 'bridged';
  /** The issuer, or who runs the bridge. */
  by?: string;
  group?: string;
  description?: string;
  icon: string;
};

const GROUPS = new Map(Object.entries(data.groups).map(([id, g]): [string, Group] => [id, { id, ...g }]));
const TOKENS = new Map(Object.entries(data.tokens).flatMap(([chainId, list]) => Object.entries(list).map(([address, t]): [string, Listing] => [`${chainId}:${address}`, t as Listing])));

/** Only the chain ID and the contract name a token. Any contract can call itself "USDC". */
export const listingOf = (chainId: number, address: string | null): Listing | undefined => TOKENS.get(`${chainId}:${address?.toLowerCase() ?? 'native'}`);

/**
 * The token with what the registry says of it. A token that is not built in also gets the registry's
 * symbol and name: the bridged USDC calls itself "USDC", and here it is "USDC.e". The user gives a
 * network's currency its symbol, so another symbol than the registry's is another currency.
 */
export const withListing = (chainId: number, token: TokenInfo): TokenInfo => {
  const listed = listingOf(chainId, token.address);
  if (!listed || (token.address === null && listed.symbol !== token.symbol)) return token;
  return { ...token, ...(!token.builtIn && { symbol: listed.symbol, name: listed.name }), listed };
};

/**
 * The group of a token, or none. Test funds have none. Neither has a token whose decimals the user
 * changed: its amount counts another unit than the rest of the group.
 */
export const groupOf = (token: TokenInfo): Group | undefined =>
  token.listed?.group && !token.isTestnet && token.decimals === token.listed.decimals ? GROUPS.get(token.listed.group) : undefined;

export const groupAt = (id: string): Group | undefined => GROUPS.get(id);

/** Who a token depends on, in a few words. */
export const standing = ({ kind, by }: Listing): string =>
  kind === 'native' ? "The network's own currency" : kind === 'wrapped' ? 'Wrapped by its contract, one for one' : kind === 'issued' ? `Issued by ${by}` : `Bridged through ${by}`;
