/**
 * The search of the wallet: what it can find, and how it ranks. It reads the wallet's own data only.
 * It asks the network nothing, also for a name.
 */
import { addressKind, addressKindText, short } from '@ender/design';
import type { IconName } from '@ender/design';
import type { NetworkInfo } from '@ender/sdk';

import type { Target } from './nav';
import type { Activity, Holding, TokenInfo } from './wallet';
import type { PublicAddress } from './wallet/addresses';
import { groupOf } from './registry';
import { amountOf, assetKey, assetsIn, holdingsOf, networksUsed, tokenAt } from './wallet/holdings';

/** A site that the search offers. It opens in a tab of its own. */
export type SiteLink = { name: string; host: string; color: string };

const SITES: SiteLink[] = [
  { name: 'Uniswap', host: 'app.uniswap.org', color: '#ff007a' },
  { name: 'Aave', host: 'app.aave.com', color: '#8f8cf5' },
  { name: 'ENS', host: 'app.ens.domains', color: '#4b93f7' },
];

/** The picture of a result: an icon, a token's mark, the sigil of an address, a network's colour, or a site's mark. */
export type Lead = { icon: IconName } | { token: TokenInfo } | { sigil: string } | { chainId: number; name: string } | { site: SiteLink };

export type Hit = {
  title: string;
  /** The name below a small picture, where the title is too long for it. */
  short?: string;
  /** The line below the title. */
  sub?: string;
  networkNames?: string;
  /** `sub` is an address. */
  mono?: boolean;
  /** `sub` is an amount of this token, as exact decimal text: the screen rounds it, the eye hides it, and the unit stays. */
  unit?: string;
  kind: 'Action' | 'Token' | 'Public address' | 'Setting' | 'Network' | 'Site';
  /** More words that find it. */
  keys?: string;
  lead: Lead;
  open: Target;
};

const action = (title: string, icon: IconName, open: Target, keys: string): Hit => ({ title, kind: 'Action', keys, lead: { icon }, open });
const setting = (title: string, icon: IconName, open: Target, keys: string): Hit => ({ title, kind: 'Setting', keys: `settings ${keys}`, lead: { icon }, open });

const SEND = action('Send', 'send', { screen: { name: 'send' } }, 'transfer pay');
const RECEIVE = action('Receive', 'receive', { screen: { name: 'receive' } }, 'deposit qr address');
const SWAP = action('Swap', 'swap', { screen: { name: 'swap' } }, 'trade exchange');
const MAKE_PRIVATE = action('Make private', 'shield', { screen: { name: 'move', to: 'private' } }, 'shield hide');
const MAKE_PUBLIC = action('Make public', 'globe', { screen: { name: 'move', to: 'public' } }, 'unshield show');
const LOCK = action('Lock the wallet', 'lock', { lock: true }, '');
const NETWORKS = setting('Networks', 'nodes', { screen: { name: 'networks' } }, 'chain rpc');
const TOKENS = setting('Tokens', 'portfolio', { screen: { name: 'tokens' } }, 'custom contract erc20');
const ADD_TOKEN = action('Add a token', 'plus', { screen: { name: 'add-token' } }, 'custom contract import erc20');
const ADD_NFT = action('Add an NFT', 'plus', { screen: { name: 'add-nft' } }, 'nft erc721 erc1155 collectible contract id');
const ADD_NETWORK = action('Add a network', 'plus', { screen: { name: 'add-network' } }, 'chain rpc custom');
const CONNECTED = setting('Connected sites', 'link', { screen: { name: 'sites' } }, 'dapp');
const SECURITY = setting('Security', 'lock', { screen: { name: 'security' } }, 'passkey password');
const PHRASE = setting('Recovery phrase', 'lock', { screen: { name: 'security' } }, 'seed words backup');
const THEME = setting('Theme', 'show', { view: 'settings' }, 'light dark look');
const WALLET_NAME = setting('Wallet name', 'home', { view: 'settings' }, 'rename');
const site = (s: SiteLink): Hit => ({ title: s.name, sub: s.host, kind: 'Site', keys: 'dapp', lead: { site: s }, open: { url: `https://${s.host}` } });

/** What the search shows before the user types: a grid, 3 wide. */
// The web build connects to no site: "Tokens" in place of "Connected sites".
export const TILES: Hit[] = [MAKE_PRIVATE, MAKE_PUBLIC, RECEIVE, __WEB__ ? TOKENS : CONNECTED, NETWORKS, SECURITY, ...SITES.map(site)];

/** A payment to this receiver: an address, or a name. */
const sendTo = (to: string, sub?: string): Hit => ({ title: `Send to ${short(to)}`, short: short(to, true), sub, kind: 'Action', lead: { sigil: to }, open: { screen: { name: 'send', to } } });

export type SearchData = {
  tokens: TokenInfo[];
  holdings: Holding[];
  /** The public addresses that their view lists. */
  addresses: PublicAddress[];
  networks: NetworkInfo[];
  activity: Activity[];
};

/** Everything that the search can find. Results of the same rank keep this order. */
export const searchIndex = ({ tokens, holdings, addresses, networks, activity }: SearchData): Hit[] => {
  const used = networksUsed(holdings, activity);
  return [
    SEND,
    RECEIVE,
    SWAP,
    MAKE_PRIVATE,
    MAKE_PUBLIC,
    ADD_TOKEN,
    ADD_NFT,
    ADD_NETWORK,
    LOCK,
    // One result for each asset, also where home shows a group of them as one row: a search names the
    // exact token. The name of the group finds each of them. A token that the wallet has nothing of has an
    // empty sheet: the search does not find it. A token that is not built in is found by its contract too.
    ...assetsIn(holdings, tokens)
      .map(({ key, token: t }): Hit => {
        const has = amountOf(holdings, tokens, { asset: key });
        const group = groupOf(t);
        const held = new Set(holdingsOf(holdings, tokens, { asset: key }).map((h) => h.network));
        const networkNames = networks.filter((n) => held.has(n.key)).map((n) => n.shortName).join(', ');
        return {
          title: t.name, short: t.symbol, sub: has, unit: t.symbol, networkNames, kind: 'Token',
          keys: `${t.symbol} ${group ? `${group.name} ${group.symbol}` : ''} ${t.builtIn ? '' : (t.address ?? '')}`,
          lead: { token: t }, open: { token: key },
        };
      }),
    ...addresses.map((a): Hit => ({ title: a.label, sub: short(a.address), mono: true, kind: 'Public address', keys: a.site ? `${a.address} ${new URL(a.site.origin).host}` : a.address, lead: { sigil: a.address }, open: { address: a.address } })),
    NETWORKS,
    TOKENS,
    ...(__WEB__ ? [] : [CONNECTED]),
    SECURITY,
    PHRASE,
    THEME,
    WALLET_NAME,
    // As in home's selector: the networks that the wallet has something on.
    ...networks.filter((n) => used.has(n.key)).map((n): Hit => ({ title: n.name, sub: 'Show this network only', kind: 'Network', keys: `${n.shortName} chain`, lead: { chainId: n.chainId, name: n.name }, open: { network: n.key } })),
    ...SITES.map(site),
  ];
};

/** The most results that the search shows. */
const MOST = 6;

/**
 * The results for a typed text, the best one first. A result has each typed word in its title, its
 * kind or its other words. A whole address or a name is a receiver: a payment to it comes first.
 */
export const find = (index: Hit[], text: string): Hit[] => {
  const typed = text.trim();
  const terms = typed.toLowerCase().split(/\s+/).filter(Boolean);
  const [first] = terms;
  if (first === undefined) return [];
  const words = (h: Hit): string => `${h.title} ${h.keys ?? ''} ${h.kind}`.toLowerCase();
  // A title that starts with the text comes before one that has it in another place.
  const starts = (h: Hit): number => Number(h.title.toLowerCase().startsWith(first));
  const found = index.filter((h) => terms.every((term) => words(h).includes(term))).sort((a, b) => starts(b) - starts(a));
  const receiver = addressKind(typed);
  return [...(receiver ? [sendTo(typed, addressKindText[receiver])] : []), ...found].slice(0, MOST);
};

/**
 * What the search shows first, before the user types: the receivers that the wallet paid last, and
 * the tokens that it used last. The newest first, five at most. It comes from the activity, so the
 * search stores nothing.
 */
export const recentOf = (index: Hit[], activity: Activity[], tokens: TokenInfo[]): Hit[] => {
  const assets = new Map(index.flatMap((h): [string, Hit][] => ('token' in h.open ? [[h.open.token, h]] : [])));
  const found = new Map<string, Hit>();
  const add = (key: string, hit: Hit | undefined): void => {
    if (hit && !found.has(key)) found.set(key, hit);
  };
  for (const a of activity) {
    // Only a receiver that the form of a payment can take: a whole address, or a name.
    if (a.kind === 'send' && a.counterparty && addressKind(a.counterparty)) add(a.counterparty, sendTo(a.counterparty));
    for (const address of a.toAmount === undefined ? [a.token] : [a.token, a.toToken ?? null]) {
      const key = assetKey(tokenAt(tokens, a.network, address));
      add(key, assets.get(key));
    }
  }
  return [...found.values()].slice(0, 5);
};
