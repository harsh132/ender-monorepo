/**
 * The SDK's states as the shapes of `index.ts`: the mapping of the real wallet, as pure functions,
 * so that tests can prove it on the SDK's shapes. A state that the core has not sent is null.
 *
 * A locked wallet gives nothing: the SDK's services forget at a lock, and each function also gives
 * an empty value for a locked service, so that no screen can show what an earlier unlock had.
 */
import { fromUnits } from '@ender/design';
import { BUILT_IN_NETWORKS, BUILT_IN_TOKENS, RAILGUN_NETWORKS, RAILGUN_WRAPPED, SWAPS, hostRisk, nativeAsset, nativeUnitPrice, priceKey, shownNetworks } from '@ender/sdk';
import type {
  AccountsState as SdkAccounts,
  BalancesState,
  NetworkInfo,
  NetworksState as SdkNetworks,
  PricesState,
  PrivateActivity,
  PrivateHistoryState,
  PrivateMove,
  PublicBalancesState,
  PayRequest,
  Place,
  SendState,
  ListedToken,
  NetworkDraft,
  Nft as SdkNft,
  NftSendDraft as SdkNftSendDraft,
  NftsState as SdkNftsState,
  SiteRequest as SdkSiteRequest,
  SitesState as SdkSites,
  TokensState,
} from '@ender/sdk';

import type { SiteQuestions } from '../core/site';
import { NotYet, PRIVATE } from './index';
import { SITE_NFT } from './nfts';
import type { AccountsState, Activity, Blocked, Holding, Network, NetworkForm, Nft, NftSendDraft, NftsState, NetworksState, Pending, PortfolioState, Scan, SiteRequest, SitesState, TokenInfo, Transfer } from './index';

/** RAILGUN's buckets of notes that wait on proof of innocence: they clear by themselves. */
const WAITS = new Set(['ShieldPending', 'ProofSubmitted', 'MissingInternalPOI', 'MissingExternalPOI']);
/** RAILGUN's bucket of a shield that proof of innocence refused: it never clears. */
// ponytail: the wallet shows these funds and cannot send them back; the return to the address that
// made them private (RAILGUN's unshield to origin) needs a screen of its own.
const BLOCKED = 'ShieldBlocked';

/** The address book, oldest first as the lists show it. `active`: the first address that is not archived. */
export const accountsOf = (book: SdkAccounts | null, balances: BalancesState | null): AccountsState => {
  const accounts = book && book.phase !== 'locked' ? [...book.accounts].sort((a, b) => a.index - b.index) : [];
  return {
    accounts,
    active: accounts.find((a) => !a.archived)?.index ?? 0,
    privateAddress: (balances?.phase !== 'locked' && balances?.railgunAddress) || '',
  };
};

/** The SDK's network list as the core gives it to a page: each network with no RPC URL, and its host (`Network`). */
export type PageNetworks = Omit<SdkNetworks, 'networks' | 'active'> & { networks: Network[]; active: Network | null };

/** No network yet. The screens read `active` only to fill a place that a draft leaves out. */
export const NO_NETWORK: Network = {
  key: '',
  chainId: 0,
  name: '',
  shortName: '',
  nativeCurrency: { symbol: '', name: '', decimals: 18 },
  rpcUrls: [],
  blockExplorer: '',
  color: '',
  isTestnet: false,
  builtIn: false,
  rpcHost: null,
};

/** The networks that the wallet shows: the testnets only with their setting on. */
export const networksOf = (s: PageNetworks | null): NetworksState => ({
  networks: s ? (shownNetworks(s) as Network[]) : [],
  active: s?.active ?? NO_NETWORK,
  showTestnets: s?.showTestnets ?? false,
  hiddenSavedTestnets: s && !s.showTestnets ? s.networks.filter((n) => n.isTestnet && (n.userConfigured || !n.builtIn)).length : 0,
  hiddenTestnetIds: s && !s.showTestnets ? s.networks.filter((n) => n.isTestnet).map((n) => n.chainId) : [],
  removedDefaults: s ? BUILT_IN_NETWORKS.filter((d) => !s.networks.some((n) => n.key === d.key)).map((d) => d.key) : [],
});

/**
 * An empty RPC list on an edit retains the existing endpoints in the core.
 * A new currency without a name gets the network name and symbol.
 */
export const networkDraftOf = (f: NetworkForm): NetworkDraft => ({
  chainId: f.chainId,
  name: f.name,
  ...(f.shortName && { shortName: f.shortName }),
  nativeCurrency: { symbol: f.symbol, name: f.currencyName ?? `${f.name.trim()} ${f.symbol.trim()}`, decimals: f.decimals ?? 18 },
  rpcUrls: f.rpcUrl ? [f.rpcUrl] : [],
  blockExplorer: f.explorer,
  isTestnet: f.isTestnet ?? false,
});

/** A renamed native asset must never merge into an unrelated token with the same symbol. */
export const nativeTokenOf = (n: NetworkInfo, price: number | null): TokenInfo => ({
  network: n.key, address: null, ...nativeAsset(n), price: nativeUnitPrice(n, price),
});

/** Test funds have a known zero value, even with stale prices or user-added contracts. */
export const onNetwork = (network: NetworkInfo, token: TokenInfo): TokenInfo => {
  if (network.isTestnet) return { ...token, isTestnet: true, price: 0 };
  if (!token.builtIn || !token.address) return token;
  const standard = BUILT_IN_TOKENS[network.chainId]?.find((t) => t.address === token.address);
  if (!standard || token.decimals === standard.decimals) return token;
  const price = token.price === null ? null : token.price * 10 ** (token.decimals - standard.decimals);
  return { ...token, separateUnits: true, price };
};

/** A token of the SDK's list as a screen has it, on the network whose key is `network`. A token that is not built in has no price. */
export const tokenInfoOf = (t: ListedToken, network: string, price: number | null = null): TokenInfo => ({
  network,
  address: t.address,
  symbol: t.symbol,
  name: t.name,
  decimals: t.decimals,
  builtIn: t.builtIn,
  price: t.builtIn ? price : null,
});

/**
 * The SDK names a site by its key, with `https://` left out (`siteKey`); the screens read a URL.
 * `siteOrigin` gives the key back for an action.
 */
const asUrl = (key: string): string => (key.includes('://') ? key : `https://${key}`);
export const siteOrigin = (url: string): string => url.replace(/^https:\/\//, '');

/** Each site with its address, connected or not, and the questions that wait (`requestOf`). */
export const sitesOf = (s: SdkSites | null, q: SiteQuestions | null = null, networks: SdkNetworks | null = null): SitesState => ({
  sites: s && s.phase !== 'locked' ? s.sites.map((x) => ({ origin: asUrl(x.origin), address: x.address, since: x.firstSeenAt, connected: x.connected })) : [],
  requests: q?.phase === 'ready' ? q.requests.map((r) => requestOf(r, networks)) : [],
  held: (q?.held ?? []).map(asUrl),
  failed: q?.phase === 'ready' ? q.failed.map((f) => ({ request: requestOf(f.request, networks), error: f.error })) : [],
});

const pretty = (value: unknown): string => JSON.stringify(value ?? {}, null, 2);

/** The type that typed data signs: its `primaryType`, else the one type that no other type names (as EIP-712 and ethers take it). */
const primaryOf = (d: { types?: Record<string, Array<{ type?: string }>>; primaryType?: unknown }): string => {
  if (typeof d.primaryType === 'string') return d.primaryType;
  const names = Object.keys(d.types ?? {}).filter((t) => t !== 'EIP712Domain');
  const named = new Set(names.flatMap((t) => (d.types?.[t] ?? []).map((f) => String(f?.type ?? '').replace(/(\[\d*\])+$/, ''))));
  return names.find((t) => !named.has(t)) ?? names[0] ?? '';
};

/**
 * A question of the SDK as the screens show it. The SDK gives typed data as one JSON text; the
 * screen shows its domain, its type and its message apart. A transaction's amounts are in wei: the
 * screen gets whole tokens of its network's native currency, and the network's key. A network that
 * is not in the list any more keeps its chain ID as its key, with 18 decimals: the question still
 * shows, as a question with no screen would wait for ever.
 */
export const requestOf = (r: SdkSiteRequest, networks: SdkNetworks | null = null): SiteRequest => {
  const origin = asUrl(r.origin);
  const risk = hostRisk(origin);
  const base = { id: r.id, origin, address: r.address, risk: risk.level === 'confusable' ? `${risk.reason} The host is ${risk.host}.` : null };
  if (r.kind === 'connect') return { ...base, kind: 'connect', name: r.name, known: r.known };
  if (r.kind === 'transaction' || r.kind === 'calls') {
    const n = networks?.networks.find((x) => x.chainId === r.chainId);
    const whole = (wei: string): string => fromUnits(BigInt(wei), n?.nativeCurrency.decimals ?? 18);
    const shared = { ...base, network: n?.key ?? `chain-${r.chainId}`, fee: whole(r.fee), preview: r.preview };
    if (r.kind === 'transaction') return { ...shared, kind: 'transaction', to: r.to, value: whole(r.value), data: r.data };
    return { ...shared, kind: 'calls', calls: r.calls.map((c) => ({ to: c.to, value: whole(c.value), data: c.data })), delegates: r.delegates };
  }
  if (r.method === 'personal_sign') return { ...base, kind: 'sign', message: r.message, typed: null };
  const d = JSON.parse(r.message) as { domain?: unknown; types?: Record<string, Array<{ type?: string }>>; message?: unknown; primaryType?: unknown };
  return { ...base, kind: 'sign', message: pretty(d.message), typed: { domain: pretty(d.domain), primaryType: primaryOf(d) } };
};

export type SdkStates = {
  networks: SdkNetworks | null;
  tokens: TokensState | null;
  prices: PricesState | null;
  publicBalances: PublicBalancesState | null;
  balances: BalancesState | null;
  /** For the networks whose private activity did not load. */
  privateHistory?: PrivateHistoryState | null;
};

/** How many failures in a row of a network's read before the wallet says so: the SDK reads again by itself after each. */
const LOUD = 3;

/** Before the core gives the lists (just after an unlock). */
const EMPTY: PortfolioState = { tokens: [], allTokens: [], holdings: [], pending: [], blocked: [], loading: true, complete: false, unread: [], scans: [] };

/**
 * The private balance holds the native currency as its wrapped token, and the SDK's private flows
 * name it null: the same token is one row, with the public native currency.
 */
const privateToken = (network: string, token: string): string | null => (RAILGUN_WRAPPED[network] === token ? null : token);

export const portfolioOf = ({ networks, tokens, prices, publicBalances, balances, privateHistory }: SdkStates): PortfolioState => {
  if (!networks || !tokens || tokens.phase === 'locked') return EMPTY;
  const shown = shownNetworks(networks);
  const usd = (chainId: number, address: string | null): number | null => prices?.prices[priceKey(chainId, address)]?.usd ?? null;
  // The native currency of each network, then the token list. A token that is not built in never has
  // a price. The native currency of a network that the user added has the name that the user gave.
  const allTokens: TokenInfo[] = networks.networks.flatMap((n) => [
    nativeTokenOf(n, usd(n.chainId, null)),
    ...tokens.tokens.filter((t) => t.chainId === n.chainId).map((t) => tokenInfoOf(t, n.key, usd(t.chainId, t.address))),
  ].map((t) => onNetwork(n, t)));
  const list = allTokens.filter((t) => shown.some((n) => n.key === t.network));
  const decimalsOf = (network: string, token: string | null): number | undefined => list.find((t) => t.network === network && t.address === token)?.decimals;

  // Each network that shows has its rows as soon as the SDK has read its saved balances, before any request.
  const rows = publicBalances?.phase === 'locked' ? [] : (publicBalances?.balances ?? []).filter((b) => shown.some((n) => n.key === b.network));
  const loading = !shown.every((n) => rows.some((b) => b.network === n.key));
  const holdings: Holding[] = [];
  for (const b of rows) {
    // A read that never worked is not zero: no row.
    if (b.raw === null || BigInt(b.raw) <= 0n) continue;
    // A cached balance can predate a unit change. Use the same decimals as the displayed price.
    const decimals = decimalsOf(b.network, b.token) ?? b.decimals;
    holdings.push({ network: b.network, token: b.token, owner: b.address, amount: fromUnits(BigInt(b.raw), decimals), ...(b.error && { old: b.error }) });
  }

  const open = balances && balances.phase !== 'locked' ? balances : null;
  // The buckets of one token on one network add up: base units by network, token and kind.
  const sums = new Map<string, { network: string; token: string | null; kind: 'spendable' | 'waits' | 'blocked'; units: bigint }>();
  for (const b of open?.balances ?? []) {
    const kind = b.bucket === 'Spendable' ? 'spendable' : b.bucket === BLOCKED ? 'blocked' : WAITS.has(b.bucket) ? 'waits' : null;
    // A spent note counts nowhere.
    if (!kind) continue;
    const token = privateToken(b.network, b.token);
    const key = `${b.network} ${token} ${kind}`;
    const sum = sums.get(key) ?? { network: b.network, token, kind, units: 0n };
    sums.set(key, { ...sum, units: sum.units + BigInt(b.raw) });
  }
  const pending: Pending[] = [];
  const blocked: Blocked[] = [];
  for (const s of sums.values()) {
    const decimals = decimalsOf(s.network, s.token);
    // A token that the list does not have yet: the SDK learns it, and the next state has it.
    if (decimals === undefined || s.units <= 0n) continue;
    const amount = fromUnits(s.units, decimals);
    if (s.kind === 'spendable') holdings.push({ network: s.network, token: s.token, owner: PRIVATE, amount });
    else if (s.kind === 'blocked') blocked.push({ network: s.network, token: s.token, amount });
    else pending.push({ network: s.network, token: s.token, amount, readyAt: open?.scans.find((x) => x.network === s.network)?.readyAt ?? null });
  }

  const railgun = shown.filter((n) => n.builtIn && RAILGUN_NETWORKS[n.key]);
  const history = (network: string): string | null => privateHistory?.errors[network] ?? null;
  const scans: Scan[] = !open
    ? []
    : open.phase === 'error'
      ? // The wallet's own failure (the engine, the database): each network that is not read says it.
        railgun.map((n) => {
          const s = open.scans.find((x) => x.network === n.key);
          return s?.status === 'done'
            ? { network: n.key, status: 'done', progress: 1, error: null, retry: true, history: history(n.key) }
            : { network: n.key, status: 'failed', progress: 0, error: open.error, retry: false, history: history(n.key) };
        })
      : open.scans.map((s) => {
          // A first or second failure: the network waits for its next read, with nothing to say.
          const quiet = s.status === 'error' && s.failures < LOUD;
          return { network: s.network, status: quiet ? 'waiting' : s.status === 'error' ? 'failed' : s.status, progress: s.progress, error: quiet ? null : s.error, retry: true, history: history(s.network) };
        });

  return {
    tokens: list,
    allTokens,
    holdings,
    pending,
    blocked,
    loading,
    complete: !loading && rows.every((b) => b.raw !== null),
    unread: (publicBalances?.failed ?? []).filter((f) => shown.some((n) => n.key === f.network)),
    scans,
  };
};

/**
 * An NFT as the core gives it to a page: with no image URL. `image` says only that the core has one:
 * a page asks the core for the image by the NFT, and never learns the URL.
 */
export type PageNft = Omit<SdkNft, 'image'> & { image: boolean };
export type PageNfts = Omit<SdkNftsState, 'nfts'> & { nfts: PageNft[] };

/** Text of a contract or of a metadata document, at most `max` characters: the SDK bounds it too. */
const clip = (text: string | null, max: number): string | null => (typeof text === 'string' ? text.slice(0, max) || null : null);

/**
 * The NFTs as the screens show them: one entry for each address that holds one, on the networks that
 * the wallet shows. The first read (`opening`, and the refresh after it) is `loading`. A list that did
 * not open says why.
 */
export const nftsOf = (s: PageNfts | null, networks: SdkNetworks | null): NftsState => {
  if (!s || s.phase === 'locked' || !networks) return { nfts: [], loading: s?.phase === 'opening', error: null };
  const shown = shownNetworks(networks);
  const nfts = s.nfts.flatMap((x): Nft[] => {
    const n = shown.find((m) => m.chainId === x.chainId);
    if (!n) return [];
    return [
      {
        network: n.key,
        contract: x.contract.toLowerCase(),
        tokenId: x.tokenId,
        standard: x.standard,
        owner: x.owner.toLowerCase(),
        count: x.balance,
        name: clip(x.name, 100),
        collection: clip(x.collection, 64),
        image: x.image === true,
        metadata: x.metadata,
      },
    ];
  });
  return { nfts, loading: s.phase === 'opening' || s.refreshing, error: s.phase === 'error' ? (s.error ?? 'The NFT list did not open.') : null };
};

/**
 * A form's send of an NFT as the SDK's draft: the address that holds it becomes its HD index in the
 * address book, as for a payment, and `to` is the 0x address that the receiver gave.
 */
export const nftDraftOf = (draft: NftSendDraft & { network: string }, to: string, book: SdkAccounts | null): SdkNftSendDraft => {
  const from = book?.accounts.find((a) => a.address === draft.address?.toLowerCase());
  if (!from) throw new NotYet(SITE_NFT);
  return { network: draft.network, from: from.index, to, contract: draft.contract, tokenId: draft.tokenId, amount: draft.amount };
};

/** The SDK pays, shields and swaps from an account only: a site's address has no HD index that the book gives. */
export const SITE_PAYMENT = 'Payments from the address of a site are not available yet.';
export const SITE_SHIELD = 'Making funds private from the address of a site is not available yet.';
export const SITE_SWAP = 'Swaps from the address of a site are not available yet.';

/**
 * A form's payment, move or swap as the SDK's one request. `to`: the 0x or 0zk address that a
 * payment's receiver gave. A public address that pays becomes its HD index in the address book. The
 * SDK swaps any two listed tokens of a network that has a swap service (a mainnet), and the native
 * currency and USDC of Sepolia (Uniswap v4, `SWAPS`): the rest is `NotYet`, as the form offers it.
 */
export const payRequestOf = (draft: Exclude<Transfer, { kind: 'nft' }> & { network: string }, to: string, book: SdkAccounts | null, network: NetworkInfo | undefined): PayRequest => {
  const account = (none: string): Place => {
    const own = book?.accounts.find((a) => a.address === draft.address?.toLowerCase());
    if (!own) throw new NotYet(none);
    return { network: draft.network, at: own.index };
  };
  const hidden: Place = { network: draft.network, at: 'private' };
  const amount = draft.max ? 'max' : draft.amount;
  if (draft.kind === 'send') return { from: draft.from === 'private' ? hidden : account(SITE_PAYMENT), to: { network: draft.network, at: to }, token: draft.token, amount };
  if (draft.kind === 'move') {
    // Make public: to the chosen public address, also one of a site.
    if (draft.to === 'public') return { from: hidden, to: { network: draft.network, at: draft.address ?? '' }, token: draft.token, amount };
    return { from: account(SITE_SHIELD), to: hidden, token: draft.token, amount };
  }
  const venue = network?.builtIn ? SWAPS[network.key] : undefined;
  if (!network || !venue) throw new NotYet(`Swaps on ${network?.shortName ?? 'this network'} are not available yet.`);
  const [sell, buy] = [draft.from?.toLowerCase() ?? null, draft.to?.toLowerCase() ?? null];
  if (network.isTestnet && !((sell === null && buy === venue.usdc) || (sell === venue.usdc && buy === null))) {
    throw new NotYet(`Only ${network.nativeCurrency.symbol} and USDC can be swapped on ${network.shortName} now. Other swaps are not available yet.`);
  }
  const place = draft.side === 'private' ? hidden : account(SITE_SWAP);
  return { from: place, to: place, token: sell, amount, buy };
};

/** The kinds of the SDK's records that the activity shows, as its kinds. A spend of the private balance: below. */
const KINDS: Record<string, Activity['kind'] | undefined> = { send: 'send', shield: 'shield', approve: 'approve', unshield: 'send', transfer: 'send', swap: 'swap', 'public-swap': 'swap' };

/**
 * The transactions that the wallet sent, from the SDK's records, newest first: public payments, make
 * private with its approves, make public, payments from the private balance, swaps (a public
 * one with its approves), the NFTs that it sent (`nftRowOf`), and what it sent for a site (`siteRowOf`). A swap has the pair and what it sold: what it gave is not in the record. An approve is a
 * transaction with a fee of its own, so it shows, with its allowance as its amount. A make public to
 * one of the wallet's public addresses (`book`, `sites`) is "made public" to that address; to another
 * address, it is a payment from the private balance, as a private send is. A spend's record has the
 * account that paid its network fee, or the wallet's 0zk address when the sponsor paid it: neither
 * is the public address of the payment. The dollar value at that time is not known. What a swap
 * gave, and what the wallet receives, come from the private history (`joinActivity`).
 */
export const activityOf = (send: SendState | null, networks: SdkNetworks | null, book: SdkAccounts | null = null, sites: SdkSites | null = null): Activity[] => {
  if (!send || send.phase === 'locked' || !networks) return [];
  const own = ownOf(book, sites);
  return send.transactions.flatMap((r): Activity[] => {
    const network = networks.networks.find((n) => n.chainId === r.chainId);
    const spends = r.kind === 'unshield' || r.kind === 'transfer' || r.kind === 'swap';
    const moved = r.kind === 'unshield' && !!r.to && own.has(r.to.toLowerCase());
    // A network that the user removed: its token and its name are not known any more.
    if (r.kind === 'site') return network ? [siteRowOf(r, network.key, sites)] : [];
    if (r.kind === 'nft') return network && r.to && r.token ? [nftRowOf(r, network.key)] : [];
    const kind = moved ? 'unshield' : KINDS[r.kind];
    if (!kind || !network || !r.to) return [];
    // A swap's record has what it sold and which token it bought, not how much it gave.
    const swapped = kind === 'swap' && r.buy !== undefined ? { toToken: r.buy && spends ? privateToken(network.key, r.buy) : r.buy } : {};
    // An approve before a public swap has what the swap buys. One before a make private buys nothing.
    const forSwap = kind === 'approve' && r.buy !== undefined;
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

/**
 * A transaction that the wallet sent for a site, from the site's own address (`send.track`, the
 * kind `site`). Its `to` is never a receiver that a form offers: most of the time it is a contract.
 * A batch goes to the address itself: no receiver.
 */
const siteRowOf = (r: SendState['transactions'][number], network: string, sites: SdkSites | null): Activity => {
  const account = r.account.toLowerCase();
  const site = sites && sites.phase !== 'locked' ? sites.sites.find((x) => x.address.toLowerCase() === account) : undefined;
  const calls = r.to?.toLowerCase() === account;
  return {
    id: r.id,
    kind: 'site',
    side: 'public',
    site: { origin: site ? asUrl(site.origin) : null, to: calls ? null : (r.to?.toLowerCase() ?? null), calls },
    token: null,
    amount: fromUnits(BigInt(r.amount), r.decimals),
    usd: null,
    network,
    address: account,
    at: r.submittedAt,
    hash: r.hash,
    status: r.status,
  };
};

/**
 * An NFT that an account sent (`nfts.preview`, the kind `nft`): its record has the contract as
 * `token`, how many as `amount` (0 decimals), and what the wallet called it as `symbol`. The receiver
 * is the address that the user gave; the contract is never a receiver.
 */
const nftRowOf = (r: SendState['transactions'][number], network: string): Activity => ({
  id: r.id,
  kind: 'nft',
  side: 'public',
  counterparty: r.to!,
  nft: { contract: r.token!.toLowerCase(), tokenId: r.tokenId ?? '', name: r.symbol },
  token: null,
  amount: fromUnits(BigInt(r.amount), r.decimals),
  usd: null,
  network,
  address: r.account.toLowerCase(),
  at: r.submittedAt,
  hash: r.hash,
  status: r.status,
});

/** The wallet's public addresses, lower case: its accounts and the addresses of its sites. */
const ownOf = (book: SdkAccounts | null, sites: SdkSites | null): Set<string> =>
  new Set([...(book && book.phase !== 'locked' ? book.accounts : []), ...(sites && sites.phase !== 'locked' ? sites.sites : [])].map((a) => a.address.toLowerCase()));

/**
 * The private activity from the engine's history (`privateHistory`), as rows: one row for each
 * transaction, in the SDK's order. A row has what the chain did: what arrived, not what was asked,
 * and no RAILGUN fee. A receive has the sender's 0zk address and text when the sender gave them:
 * both are the sender's claim. A row waits until the token list has its token (the SDK learns it),
 * as a holding does.
 */
export const historyOf = (
  history: PrivateHistoryState | null,
  networks: SdkNetworks | null,
  tokens: TokensState | null,
  book: SdkAccounts | null = null,
  sites: SdkSites | null = null,
): Activity[] => {
  if (!history || !networks || !tokens || tokens.phase === 'locked') return [];
  const own = ownOf(book, sites);
  return history.items.flatMap((item) => {
    const network = networks.networks.find((n) => n.key === item.network);
    const row = network ? privateRowOf(item, network, tokens, own) : null;
    return row ? [row] : [];
  });
};

/** One item of the history as a row. Null: a token that the list does not have yet, or NFTs only. */
const privateRowOf = (item: PrivateActivity, network: NetworkInfo, tokens: TokensState, own: Set<string>): Activity | null => {
  const tokenOf = (m: PrivateMove): string | null => privateToken(network.key, m.token);
  const decimalsOf = (token: string | null): number | undefined =>
    token === null ? network.nativeCurrency.decimals : tokens.tokens.find((t) => t.chainId === network.chainId && t.address === token)?.decimals;
  const fee = item.broadcasterFee ? [item.broadcasterFee] : [];
  if ([...item.received, ...item.sent, ...item.unshielded, ...fee].some((m) => decimalsOf(tokenOf(m)) === undefined)) return null;
  const text = (token: string | null, units: bigint): string => fromUnits(units, decimalsOf(token)!);
  const of = (m: PrivateMove): { token: string | null; amount: string } => ({ token: tokenOf(m), amount: text(tokenOf(m), BigInt(m.raw)) });
  const sum = (moves: PrivateMove[], token: string | null): bigint => moves.filter((m) => tokenOf(m) === token).reduce((s, m) => s + BigInt(m.raw), 0n);
  /**
   * What the transaction changed of a token in the private balance: what came in less what left.
   */
  const net = (token: string | null): bigint => sum(item.received, token) - sum([...item.sent, ...item.unshielded, ...fee], token);
  const base = {
    id: `${network.chainId}:${item.txid.toLowerCase()}`,
    usd: null,
    network: network.key,
    at: item.time,
    hash: item.txid.toLowerCase(),
    // The engine has the note: a block has the transaction.
    status: 'confirmed' as const,
    ...(item.nfts && { nfts: true as const }),
  };
  // ponytail: a transaction of several tokens shows its first one; a row for each token if that is seen.
  const [unshielded] = item.unshielded;
  // A swap: a token came back into the private balance that did not leave it. RAILGUN calls it Unknown.
  const left = new Set([...item.sent, ...item.unshielded].map(tokenOf));
  const back = item.kind === 'other' && unshielded ? item.received.find((m) => !left.has(tokenOf(m))) : undefined;
  if (unshielded && back) {
    const toToken = tokenOf(back);
    return { ...base, kind: 'swap', side: 'private', ...of(unshielded), toToken, toAmount: text(toToken, net(toToken)) };
  }
  // A make private: the chain shows the address that made it, which the history does not give.
  if (item.kind === 'shield' && item.received[0]) return { ...base, kind: 'shield', side: 'public', ...of(item.received[0]) };
  if (unshielded) {
    const to = unshielded.address?.toLowerCase() ?? null;
    if (to && own.has(to)) return { ...base, kind: 'unshield', side: 'private', ...of(unshielded), address: to };
    // A payment runs at a one-time address of the wallet, which pays the receiver: the history does not
    // have the receiver, and the SDK leaves that address out, so that no form offers it. A payment of
    // another wallet app with the same phrase can go through RAILGUN's shared relay contract (the native
    // currency, and each call of a contract, `other`): the history names that contract, which is no receiver either.
    return { ...base, kind: 'send', side: 'private', ...of(unshielded), ...(to && tokenOf(unshielded) !== null && item.kind !== 'other' && { counterparty: to }) };
  }
  const [sent] = item.sent;
  if (sent) return { ...base, kind: 'send', side: 'private', ...of(sent), ...(sent.address && { counterparty: sent.address }) };
  const [received] = item.received;
  if (received) return { ...base, kind: 'receive', side: 'private', ...of(received), ...(received.address && { counterparty: received.address }), ...(received.memo && { memo: received.memo }) };
  // ponytail: NFTs only. The NFTs come with step 8, with their own rows.
  return null;
};

/**
 * One list of what this wallet sent (the SDK's records, `activityOf`) and of the private history
 * (`historyOf`), newest first, with no transaction two times: a private transaction that the wallet
 * sent is in both, with the same network and hash. Its row is the record's (its kind, its state, the
 * time of the send, what was asked, its receiver and its public address), with the one thing that
 * only the chain knows: what a swap gave, when it is in a block. A row of the history alone (from
 * another device with the same phrase, or from before this install) shows as the history gives it.
 * A row with no time is of an unknown time: it comes after each row with a time, in the history's order.
 */
export const joinActivity = (records: Activity[], history: Activity[]): Activity[] => {
  // A record with no hash yet has no row of the history: its own ID is no key of one.
  const key = (a: Activity): string => `${a.network} ${a.hash?.toLowerCase() ?? a.id}`;
  const chain = new Map(history.map((h) => [key(h), h]));
  const rows = records.map((r) => {
    const h = chain.get(key(r));
    chain.delete(key(r));
    // A swap that failed gave nothing, and took nothing.
    return h && r.kind === 'swap' && r.status === 'confirmed' && h.kind === 'swap' && h.toToken === r.toToken ? { ...r, toAmount: h.toAmount } : r;
  });
  // A stable sort: rows of the same time keep their order, and so do the rows with no time.
  return [...rows, ...chain.values()].sort((a, b) => (a.at === null ? (b.at === null ? 0 : 1) : b.at === null ? -1 : b.at - a.at));
};
