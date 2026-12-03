/**
 * The SDK's states as the shapes of `index.ts`: the mapping of the real wallet, as pure functions,
 * so that tests can prove it on the SDK's shapes. A state that the core has not sent is null.
 *
 * A locked wallet gives nothing: the SDK's services forget at a lock, and each function also gives
 * an empty value for a locked service, so that no screen can show what an earlier unlock had.
 */
import { fromUnits } from '@ender/design';
import { RAILGUN_NETWORKS, RAILGUN_WRAPPED, priceKey, shownNetworks } from '@ender/sdk';
import type {
  AccountsState as SdkAccounts,
  BalancesState,
  NetworkInfo,
  NetworksState as SdkNetworks,
  PricesState,
  PublicBalancesState,
  SitesState as SdkSites,
  TokensState,
} from '@ender/sdk';

import { PRIVATE } from './index';
import type { AccountsState, Holding, NetworksState, Pending, PortfolioState, Scan, SitesState, TokenInfo } from './index';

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
