/**
 * The SDK's states as the shapes of `index.ts`: the mapping of the real wallet, as pure functions,
 * so that tests can prove it on the SDK's shapes. A state that the core has not sent is null.
 *
 * A locked wallet gives nothing: the SDK's services forget at a lock, and each function also gives
 * an empty value for a locked service, so that no screen can show what an earlier unlock had.
 */
import { fromUnits } from '@ender/design';
import { PERMIT2, RAILGUN_NETWORKS, RAILGUN_WRAPPED, SWAPS, priceKey, shownNetworks } from '@ender/sdk';
import type {
  AccountsState as SdkAccounts,
  BalancesState,
  NetworkInfo,
  NetworksState as SdkNetworks,
  PricesState,
  PublicBalancesState,
  SendDraft as SdkSendDraft,
  SendState,
  ShieldDraft,
  SpendDraft,
  SitesState as SdkSites,
  TokensState,
} from '@ender/sdk';

import type { SwapAsk } from '../core/payment';
import { NotYet, PRIVATE } from './index';
import type { AccountsState, Activity, Holding, MoveDraft, SendDraft, NetworksState, Pending, PortfolioState, Scan, SitesState, SwapDraft, TokenInfo } from './index';

/** RAILGUN's buckets of notes that wait on proof of innocence: they clear by themselves. */
// ponytail: `ShieldBlocked` (a shield that proof of innocence refused) is not shown; it does not
// clear, and it needs a screen of its own to send it back.
const WAITS = new Set(['ShieldPending', 'ProofSubmitted', 'MissingInternalPOI', 'MissingExternalPOI']);

/** The address book, oldest first as the lists show it. `active`: the first address that is not archived. */
export const accountsOf = (book: SdkAccounts | null, balances: BalancesState | null): AccountsState => {
  const accounts = book && book.phase !== 'locked' ? [...book.accounts].sort((a, b) => a.index - b.index) : [];
  return {
    accounts,
    active: accounts.find((a) => !a.archived)?.index ?? 0,
    privateAddress: (balances?.phase !== 'locked' && balances?.railgunAddress) || '',
  };
};

/** No network yet. The screens read `active` only to fill a place that a draft leaves out. */
const NO_NETWORK: NetworkInfo = {
  key: '',
  chainId: 0,
  name: '',
  shortName: '',
  nativeCurrency: { symbol: '', name: '', decimals: 18 },
  rpcUrls: [],
  blockExplorer: '',
  color: '',
  isTestnet: false,
  builtIn: true,
};

/** The networks that the wallet shows: the testnets only with their setting on. */
export const networksOf = (s: SdkNetworks | null): NetworksState => ({ networks: s ? shownNetworks(s) : [], active: s?.active ?? NO_NETWORK });

/**
 * The SDK names a site by its key, with `https://` left out (`siteKey`); the screens read a URL.
 * `siteOrigin` gives the key back for an action.
 */
const asUrl = (key: string): string => (key.includes('://') ? key : `https://${key}`);
export const siteOrigin = (url: string): string => url.replace(/^https:\/\//, '');

/** Each site with its address, connected or not. Its requests come in a later step. */
export const sitesOf = (s: SdkSites | null): SitesState => ({
  sites: s && s.phase !== 'locked' ? s.sites.map((x) => ({ origin: asUrl(x.origin), address: x.address, since: x.firstSeenAt, connected: x.connected })) : [],
  requests: [],
});

export type SdkStates = {
  networks: SdkNetworks | null;
  tokens: TokensState | null;
  prices: PricesState | null;
  publicBalances: PublicBalancesState | null;
  balances: BalancesState | null;
};

const EMPTY: PortfolioState = { tokens: [], holdings: [], pending: [], loading: false, scans: [] };

/**
 * The private balance holds the native currency as its wrapped token, and the SDK's private flows
 * name it null: the same token is one row, with the public native currency.
 */
const privateToken = (network: string, token: string): string | null => (RAILGUN_WRAPPED[network] === token ? null : token);

export const portfolioOf = ({ networks, tokens, prices, publicBalances, balances }: SdkStates): PortfolioState => {
  if (!networks || !tokens || tokens.phase === 'locked') return EMPTY;
  const shown = shownNetworks(networks);
  const usd = (chainId: number, address: string | null): number | null => prices?.prices[priceKey(chainId, address)]?.usd ?? null;
  // The native currency of each network, then the token list. A token that is not built in never has
  // a price. The native currency of a network that the user added has the name that the user gave.
  const list: TokenInfo[] = shown.flatMap((n) => [
    { network: n.key, address: null, ...n.nativeCurrency, builtIn: n.builtIn, price: n.builtIn ? usd(n.chainId, null) : null },
    ...tokens.tokens
      .filter((t) => t.chainId === n.chainId)
      .map((t) => ({ network: n.key, address: t.address, symbol: t.symbol, name: t.name, decimals: t.decimals, builtIn: t.builtIn, price: t.builtIn ? usd(t.chainId, t.address) : null })),
  ]);
  const decimalsOf = (network: string, token: string | null): number | undefined => list.find((t) => t.network === network && t.address === token)?.decimals;

  const holdings: Holding[] = [];
  for (const b of publicBalances?.phase === 'locked' ? [] : (publicBalances?.balances ?? [])) {
    // A read that never worked is not zero: no row.
    if (b.raw === null || BigInt(b.raw) <= 0n) continue;
    holdings.push({ network: b.network, token: b.token, owner: b.address, amount: fromUnits(BigInt(b.raw), b.decimals), ...(b.error && { old: b.error }) });
  }

  const open = balances && balances.phase !== 'locked' ? balances : null;
  // The buckets of one token on one network add up: base units by network, token and kind.
  const sums = new Map<string, { network: string; token: string | null; spendable: boolean; units: bigint }>();
  for (const b of open?.balances ?? []) {
    const spendable = b.bucket === 'Spendable';
    if (!spendable && !WAITS.has(b.bucket)) continue;
    const token = privateToken(b.network, b.token);
    const key = `${b.network} ${token} ${spendable}`;
    const sum = sums.get(key) ?? { network: b.network, token, spendable, units: 0n };
    sums.set(key, { ...sum, units: sum.units + BigInt(b.raw) });
  }
  const pending: Pending[] = [];
  for (const s of sums.values()) {
    const decimals = decimalsOf(s.network, s.token);
    // A token that the list does not have yet: the SDK learns it, and the next state has it.
    if (decimals === undefined || s.units <= 0n) continue;
    const amount = fromUnits(s.units, decimals);
    if (s.spendable) holdings.push({ network: s.network, token: s.token, owner: PRIVATE, amount });
    else pending.push({ network: s.network, token: s.token, amount, readyAt: open?.scans.find((x) => x.network === s.network)?.readyAt ?? null });
  }

  const railgun = shown.filter((n) => n.builtIn && RAILGUN_NETWORKS[n.key]);
  const scans: Scan[] = !open
    ? []
    : open.phase === 'error'
      ? // The wallet's own failure (the engine, the database): each network that is not read says it.
        railgun.map((n) => {
          const s = open.scans.find((x) => x.network === n.key);
          return s?.status === 'done' ? { network: n.key, status: 'done', progress: 1, error: null } : { network: n.key, status: 'failed', progress: 0, error: open.error };
        })
      : open.scans.map((s) => ({ network: s.network, status: s.status === 'error' ? 'failed' : s.status, progress: s.progress, error: s.error }));

  return {
    tokens: list,
    holdings,
    pending,
    loading: publicBalances?.phase === 'loading' || open?.phase === 'opening',
    scans,
  };
};

/** The SDK pays from an account only: a site's address has no HD index that the book gives. */
export const SITE_PAYMENT = 'Payments from the address of a site are not available yet.';
/** The SDK's public send pays a 0x address only. */
export const PRIVATE_RECEIVER = 'Payments from a public address to a private address are not available yet.';
/** `sdkDraftOf` is for a public payment: a payment from the private balance is a spend (`spendAskOf`). */
export const PRIVATE_PAYMENT = 'A payment from the private balance is a spend of the private balance.';
/** The SDK shields from an account only, as it pays. */
export const SITE_SHIELD = 'Making funds private from the address of a site is not available yet.';

/**
 * A form's payment as the SDK's draft: the address that pays becomes its HD index in the address
 * book, and `to` is the 0x address that the receiver gave. The token and the amount stay as they are.
 */
export const sdkDraftOf = (draft: SendDraft & { network: string }, to: string, book: SdkAccounts | null): SdkSendDraft => {
  if (draft.from === 'private') throw new Error(PRIVATE_PAYMENT);
  const from = book?.accounts.find((a) => a.address === draft.address?.toLowerCase());
  if (!from) throw new NotYet(SITE_PAYMENT);
  return { network: draft.network, from: from.index, to, token: draft.token, amount: draft.amount };
};

/**
 * A spend of the private balance as the core takes it: make public to `to`, the chosen public address,
 * or a payment to `to`, the 0x or 0zk address that the receiver gave. A 0x receiver gets an unshield,
 * a 0zk one a private send. The core chooses who pays the network fee.
 */
export const spendAskOf = (draft: (SendDraft | MoveDraft) & { network: string }, to: string): Omit<SpendDraft, 'from'> => ({
  kind: to.startsWith('0zk') ? 'transfer' : 'unshield',
  network: draft.network,
  token: draft.token,
  amount: draft.amount,
  to,
});

/** A form's make private as the SDK's draft: the address that pays becomes its HD index, as for a payment. */
export const shieldDraftOf = (draft: MoveDraft & { network: string }, book: SdkAccounts | null): ShieldDraft => {
  if (draft.to === 'public') throw new Error('Make public is a spend of the private balance.');
  const from = book?.accounts.find((a) => a.address === draft.address?.toLowerCase());
  if (!from) throw new NotYet(SITE_SHIELD);
  return { network: draft.network, from: from.index, token: draft.token, amount: draft.amount };
};

/** The SDK swaps from an account only, as it pays. */
export const SITE_SWAP = 'Swaps from the address of a site are not available yet.';

/**
 * A form's swap as the core takes it. The SDK swaps one pair: the native currency and USDC of a
 * network that has Uniswap v4 (`SWAPS`). Another pair, another network, or the address of a site
 * is `NotYet`: the form offers them, and the review says so. A public swap pays from the HD index of
 * its address.
 */
export const swapAskOf = (draft: SwapDraft & { network: string }, book: SdkAccounts | null, network: NetworkInfo | undefined): SwapAsk => {
  const venue = network?.builtIn ? SWAPS[network.key] : undefined;
  if (!network || !venue) throw new NotYet(`Swaps on ${network?.shortName ?? 'this network'} are not available yet.`);
  const [sell, buy] = [draft.from?.toLowerCase() ?? null, draft.to?.toLowerCase() ?? null];
  if (!((sell === null && buy === venue.usdc) || (sell === venue.usdc && buy === null))) {
    throw new NotYet(`Only ${network.nativeCurrency.symbol} and USDC can be swapped on ${network.shortName} now. Other swaps are not available yet.`);
  }
  const ask = { network: network.key, sell, amount: draft.amount };
  if (draft.side === 'private') return ask;
  const from = book?.accounts.find((a) => a.address === draft.address?.toLowerCase());
  if (!from) throw new NotYet(SITE_SWAP);
  return { ...ask, from: from.index };
};

/** The kinds of the SDK's records that the activity shows, as its kinds. A spend of the private balance: below. */
const KINDS: Record<string, Activity['kind'] | undefined> = { send: 'send', shield: 'shield', approve: 'approve', unshield: 'send', transfer: 'send', swap: 'swap', 'public-swap': 'swap' };

/**
 * The transactions that the wallet sent, from the SDK's records, newest first: public payments, make
 * private with its approves, make public, payments from the private balance, and swaps (a public
 * one with its approves). A swap has the pair and what it sold: what it gave is not in the record. An approve is a
 * transaction with a fee of its own, so it shows, with its allowance as its amount. A make public to
 * one of the wallet's public addresses (`book`, `sites`) is "made public" to that address; to another
 * address, it is a payment from the private balance, as a private send is. A spend's record has the
 * account that paid its network fee, or the wallet's 0zk address when the sponsor paid it: neither
 * is the public address of the payment. The dollar value at that time is not known. What the wallet
 * receives comes with the private history.
 */
export const activityOf = (send: SendState | null, networks: SdkNetworks | null, book: SdkAccounts | null = null, sites: SdkSites | null = null): Activity[] => {
  if (!send || send.phase === 'locked' || !networks) return [];
  const own = new Set([...(book && book.phase !== 'locked' ? book.accounts : []), ...(sites && sites.phase !== 'locked' ? sites.sites : [])].map((a) => a.address.toLowerCase()));
  return send.transactions.flatMap((r): Activity[] => {
    const network = networks.networks.find((n) => n.chainId === r.chainId);
    const spends = r.kind === 'unshield' || r.kind === 'transfer' || r.kind === 'swap';
    const moved = r.kind === 'unshield' && !!r.to && own.has(r.to.toLowerCase());
    const kind = moved ? 'unshield' : KINDS[r.kind];
    // A network that the user removed: its token and its name are not known any more.
    if (!kind || !network || !r.to) return [];
    // A swap sells one of the pair and buys the other one. Its record has what it sold, not what it gave.
    const usdc = SWAPS[network.key]?.usdc;
    const swapped = kind === 'swap' && usdc ? { toToken: r.token === null ? usdc : null } : {};
    // An approve before a public swap lets Permit2, or Uniswap's router through Permit2, move the token.
    const to = r.to.toLowerCase();
    const forSwap = kind === 'approve' && (to === PERMIT2 || to === SWAPS[network.key]?.router);
    return [
      {
        id: r.id,
        kind,
        side: spends ? 'private' : 'public',
        // The other side of a payment. A make private and its approve go to RAILGUN's contract.
        ...(kind === 'send' && { counterparty: r.to }),
        ...(forSwap && { approves: 'swap' as const }),
        token: r.token,
        amount: fromUnits(BigInt(r.amount), r.decimals),
        ...swapped,
        usd: null,
        network: network.key,
        // The public address of the wallet that paid or received: a make public's receiver; none for a private payment.
        ...(moved ? { address: r.to.toLowerCase() } : spends ? {} : { address: r.account }),
        at: r.submittedAt,
        hash: r.hash,
        status: r.status,
      },
    ];
  });
};
