// `bun test` in apps/extension: the real wallet's mapping of the SDK's states, on fixtures of the SDK's shapes.
import { expect, test } from 'bun:test';

import { BUILT_IN_NETWORKS, BUILT_IN_TOKENS, RAILGUN_WRAPPED, priceKey, shownNetworks } from '@ender/sdk';
import type { AccountsState, AssetBalance, Balance, BalancesState, NetworksState, PricesState, PublicBalancesState, SitesState, TokensState } from '@ender/sdk';

import { PRIVATE } from '../src/wallet';
import { amountOf, assetKey, unpriced, worthOf, worthText } from '../src/wallet/holdings';
import { accountsOf, networksOf, portfolioOf, siteOrigin, sitesOf } from '../src/wallet/adapt';
import type { SdkStates } from '../src/wallet/adapt';

const SEPOLIA = 11155111;
const USDC = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';
const WETH = RAILGUN_WRAPPED.sepolia!;
/** A token that calls itself "USDC" and is not built in. */
const FAKE_USDC = '0x7a3b5c9d1e2f4a6b8c0d2e4f6a8b0c1d3e5f7a9b';
const ME = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';

const read = { phase: 'ready' as const, balances: [], failed: [] };
const networks: NetworksState = { phase: 'ready', networks: [...BUILT_IN_NETWORKS], active: BUILT_IN_NETWORKS.find((n) => n.key === 'sepolia')!, showTestnets: true, error: null };
const tokens: TokensState = {
  phase: 'ready',
  tokens: [
    ...BUILT_IN_TOKENS[SEPOLIA]!.map((t) => ({ ...t, chainId: SEPOLIA, builtIn: true })),
    { address: FAKE_USDC, symbol: 'USDC', name: 'USD Coin', decimals: 6, chainId: SEPOLIA, builtIn: false },
  ],
  error: null,
};
// Even stale quotes for these assets must not count towards real balances.
const prices: PricesState = {
  phase: 'ready',
  prices: { [priceKey(SEPOLIA, null)]: { usd: 3000, at: 1 }, [priceKey(SEPOLIA, USDC)]: { usd: 1, at: 1 }, [priceKey(SEPOLIA, FAKE_USDC)]: { usd: 1, at: 1 } },
  error: null,
};

const row = (token: string | null, decimals: number, raw: string | null, error: string | null = null): AssetBalance => ({
  network: 'sepolia',
  chainId: SEPOLIA,
  address: ME,
  token,
  symbol: '?',
  name: '?',
  decimals,
  builtIn: token !== FAKE_USDC,
  raw,
  readAt: raw === null ? null : 1,
  error,
});
const publicBalances: PublicBalancesState = {
  phase: 'ready',
  balances: [
    row(null, 18, '1500000000000000000'),
    row(USDC, 6, '2500000'),
    row(FAKE_USDC, 6, '7000000'),
    // Never read: not zero, and not a holding.
    row(WETH, 18, null, 'The network did not answer. This is the last balance read.'),
    row('0x6b175474e89094c44da98b954eedeac495271d0f', 18, '0'),
  ],
};

const note = (token: string, bucket: string, raw: string): Balance => ({ network: 'sepolia', chainId: SEPOLIA, token, symbol: '?', builtIn: true, bucket, raw, amount: '?' });
const balances: BalancesState = {
  phase: 'ready',
  railgunAddress: '0zk1qexample',
  balances: [note(WETH, 'Spendable', '1000000000000000000'), note(USDC, 'Spendable', '100000'), note(USDC, 'ShieldPending', '1000000'), note(USDC, 'MissingInternalPOI', '500000'), note(USDC, 'Spent', '9000000')],
  scans: [{ network: 'sepolia', status: 'done', progress: 1, checkedAt: 1, updatedAt: 1, error: null, failures: 0, readyAt: 1234, txidPaused: false }],
  error: null,
  msPerHash: null,
};
const states: SdkStates = { networks, tokens, prices, publicBalances, balances };

test('native and contract test balances retain their quantities and have zero USD value', () => {
  const p = portfolioOf(states);
  expect(p.holdings).toContainEqual({ network: 'sepolia', token: null, owner: ME, amount: '1.5' });
  expect(p.holdings).toContainEqual({ network: 'sepolia', token: USDC, owner: ME, amount: '2.5' });
  expect(p.tokens.find((t) => t.network === 'sepolia' && t.address === null)).toMatchObject({ symbol: 'ETH', decimals: 18, builtIn: true, price: 0 });
  expect(p.tokens.find((t) => t.address === USDC)).toMatchObject({ decimals: 6, builtIn: true, price: 0 });
  expect(worthText(p.holdings, p.tokens)).toBe('$0.00');
  expect(unpriced(p.holdings, p.tokens)).toBe(0);
});

test('test funds stay separate from the mainnet asset even when the symbols match', () => {
  const p = portfolioOf({
    ...states,
    prices: { ...prices, prices: { ...prices.prices, [priceKey(1, null)]: { usd: 3000, at: 1 } } },
    publicBalances: { ...publicBalances, balances: [...publicBalances.balances, { ...row(null, 18, '2000000000000000000'), network: 'ethereum', chainId: 1 }] },
  });
  expect(amountOf(p.holdings, p.tokens, { asset: 'ETH' })).toBe('2');
  expect(worthOf(p.holdings, p.tokens)).toBe(6000);
  expect(worthOf(p.holdings, p.tokens, { side: 'private' })).toBe(0);
});

test('a native decimal edit keeps the USD value of a cached balance before the next refresh', () => {
  const eth = networks.networks.find((n) => n.chainId === 1)!;
  const edited = { ...eth, nativeCurrency: { ...eth.nativeCurrency, decimals: 19 } };
  const p = portfolioOf({
    ...states,
    networks: { ...networks, networks: [edited], active: edited },
    prices: { ...prices, prices: { [priceKey(1, null)]: { usd: 3000, at: 1 } } },
    publicBalances: { ...publicBalances, balances: [{ ...row(null, 18, '1000000000000000000'), network: eth.key, chainId: 1 }] },
  });
  expect(p.holdings[0]?.amount).toBe('0.1');
  expect(worthOf(p.holdings, p.tokens)).toBe(3000);
});

test('changing an ERC-20 unit preserves its value and keeps its quantities separate', () => {
  const usdc = BUILT_IN_TOKENS[1]!.find((t) => t.symbol === 'USDC')!;
  const p = portfolioOf({
    ...states,
    tokens: { ...tokens, tokens: [{ ...usdc, chainId: 1, builtIn: true, decimals: 8 }] },
    prices: { ...prices, prices: { [priceKey(1, usdc.address)]: { usd: 1, at: 1 } } },
    publicBalances: { ...publicBalances, balances: [{ ...row(usdc.address, 6, '1000000'), network: 'ethereum', chainId: 1 }] },
  });
  const token = p.tokens.find((t) => t.address === usdc.address)!;
  expect(assetKey(token)).not.toBe('USDC');
  expect(amountOf(p.holdings, p.tokens, { asset: assetKey(token) })).toBe('0.01');
  expect(worthOf(p.holdings, p.tokens)).toBe(1);
});

test('a user-added test token also has zero value', () => {
  const p = portfolioOf(states);
  expect(p.tokens.find((t) => t.address === FAKE_USDC)).toMatchObject({ symbol: 'USDC', builtIn: false, price: 0 });
  expect(p.holdings).toContainEqual({ network: 'sepolia', token: FAKE_USDC, owner: ME, amount: '7' });
});

test("the native currency of a network that the user added is not built in, and has no price", () => {
  const local = { ...networks.networks[0]!, key: 'custom-31337', chainId: 31337, name: 'Anvil', builtIn: false };
  const p = portfolioOf({ ...states, networks: { ...networks, networks: [...networks.networks, local] }, prices: { ...prices, prices: { ...prices.prices, [priceKey(31337, null)]: { usd: 3000, at: 1 } } } });
  expect(p.tokens.find((t) => t.network === 'custom-31337')).toMatchObject({ address: null, symbol: 'ETH', builtIn: false, price: null });
});

test('with test networks off, a Sepolia token is not in the lists, but its name stays for a transaction', () => {
  const hidden = networksOf({ ...networks, networks: networks.networks.map((n) => ({ ...n, rpcHost: null })), active: null, showTestnets: false });
  expect(hidden.hiddenTestnetIds).toEqual([SEPOLIA]);
  expect(hidden.hiddenSavedTestnets).toBe(0);
  const customised = networksOf({ ...networks, networks: networks.networks.map((n) => ({ ...n, rpcHost: null, userConfigured: true })), active: null, showTestnets: false });
  expect(customised.hiddenSavedTestnets).toBe(1);
  const p = portfolioOf({ ...states, networks: { ...networks, showTestnets: false } });
  expect(p.tokens.some((t) => t.network === 'sepolia')).toBe(false);
  expect(p.holdings.some((h) => h.network === 'sepolia')).toBe(false);
  expect(p.allTokens.find((t) => t.network === 'sepolia' && t.address === null)).toMatchObject({ symbol: 'ETH', name: 'Sepolia Ether' });
  expect(p.allTokens.find((t) => t.address === USDC)).toMatchObject({ network: 'sepolia', decimals: 6 });
});

test('a row that was never read is not a holding, and a zero is not one either', () => {
  const p = portfolioOf(states);
  expect(p.holdings.some((h) => h.owner === ME && h.token === WETH)).toBe(false);
  expect(p.holdings.some((h) => h.token === '0x6b175474e89094c44da98b954eedeac495271d0f')).toBe(false);
});

test('a row whose last read failed keeps its amount, with the reason', () => {
  const p = portfolioOf({ ...states, publicBalances: { ...read, balances: [{ ...row(USDC, 6, '2500000'), error: 'The network was too slow. The balance can be old.' }] } });
  expect(p.holdings.filter((h) => h.owner === ME)).toEqual([{ network: 'sepolia', token: USDC, owner: ME, amount: '2.5', old: 'The network was too slow. The balance can be old.' }]);
});

test('the private native currency is the wrapped token, and it is one token with the public one', () => {
  const p = portfolioOf(states);
  expect(p.holdings).toContainEqual({ network: 'sepolia', token: null, owner: PRIVATE, amount: '1' });
  expect(p.holdings.some((h) => h.owner === PRIVATE && h.token === WETH)).toBe(false);
});

test('private funds that wait are apart from what the user can spend, with when they can clear', () => {
  const p = portfolioOf(states);
  expect(p.holdings).toContainEqual({ network: 'sepolia', token: USDC, owner: PRIVATE, amount: '0.1' });
  // Two buckets that wait add up; a spent note counts nowhere.
  expect(p.pending).toEqual([{ network: 'sepolia', token: USDC, amount: '1.5', readyAt: 1234 }]);
});

test('private funds that proof of innocence refused are apart: not a holding, and not funds that wait', () => {
  expect(portfolioOf(states).blocked).toEqual([]);
  const more = [note(USDC, 'ShieldBlocked', '2000000'), note(WETH, 'ShieldBlocked', '500000000000000000')];
  const p = portfolioOf({ ...states, balances: { ...balances, balances: [...balances.balances, ...more] } });
  // The wrapped token is the native currency, as in a holding.
  expect(p.blocked).toEqual([
    { network: 'sepolia', token: USDC, amount: '2' },
    { network: 'sepolia', token: null, amount: '0.5' },
  ]);
  // What the user can spend and what waits do not change.
  expect(p.holdings).toEqual(portfolioOf(states).holdings);
  expect(p.pending).toEqual(portfolioOf(states).pending);
});

test('the scans: a network says that it failed at its third failure in a row, and a failed wallet fails each network that is not read', () => {
  const after = (failures: number) => portfolioOf({ ...states, balances: { ...balances, phase: 'ready', scans: [{ ...balances.scans[0]!, status: 'error', error: 'The scan did not finish.', failures }] } }).scans;
  // The SDK reads again by itself: before the third failure, the network waits, with nothing to say.
  for (const failures of [1, 2]) expect(after(failures)).toEqual([{ network: 'sepolia', status: 'waiting', progress: 1, error: null, retry: true, history: null }]);
  for (const failures of [3, 9]) expect(after(failures)).toEqual([{ network: 'sepolia', status: 'failed', progress: 1, error: 'The scan did not finish.', retry: true, history: null }]);
  // The wallet's own failure: no retry repairs it.
  const broken = portfolioOf({ ...states, balances: { ...balances, phase: 'error', scans: [], error: 'The engine did not start.' } });
  expect(broken.scans.map((s) => [s.network, s.status, s.error, s.retry])).toEqual(
    ['ethereum', 'arbitrum', 'polygon', 'bsc', 'sepolia'].map((n) => [n, 'failed', 'The engine did not start.', false]),
  );
});

test('the lists wait for the saved balances only, not for a network', () => {
  const row = (network: string, raw: string | null) => ({ ...publicBalances.balances[0]!, network, raw });
  const rows = (raw: string | null) => shownNetworks(networks).map((n) => row(n.key, raw));
  const at = (state: Partial<PublicBalancesState>) => portfolioOf({ ...states, balances: { ...balances, balances: [] }, publicBalances: { ...read, phase: 'loading', ...state } });
  // Just after an unlock, before the saved balances: an empty list says nothing.
  expect(portfolioOf({ ...states, publicBalances: null })).toMatchObject({ loading: true, complete: false });
  expect(at({ phase: 'locked', balances: rows('0') })).toMatchObject({ loading: true, complete: false });
  expect(at({ balances: rows('0').slice(1) })).toMatchObject({ loading: true, complete: false });
  // A new wallet: no token yet, and no total.
  expect(at({ balances: rows(null) })).toMatchObject({ loading: false, complete: false, holdings: [] });
  expect(at({ balances: [...rows('0').slice(1), row(shownNetworks(networks)[0]!.key, null)] })).toMatchObject({ loading: false, complete: false });
  // Read at an earlier time: the saved zeros are a total, while the live reads run and also while the private balance opens.
  expect(at({ balances: rows('0') })).toMatchObject({ loading: false, complete: true, holdings: [] });
  expect(portfolioOf({ ...states, publicBalances: { ...read, balances: rows('0') }, balances: { ...balances, phase: 'opening' } })).toMatchObject({ loading: false, complete: true });
});

test('a network that did not answer is named', () => {
  const failed = ['sepolia', 'not-shown'].map((network) => ({ network, error: 'The network was too slow. The balance can be old.', mixnet: false }));
  const p = portfolioOf({ ...states, publicBalances: { ...read, failed } });
  expect(p.unread).toEqual([failed[0]!]);
});

test('a locked wallet gives nothing', () => {
  const locked = portfolioOf({
    networks,
    tokens: { ...tokens, phase: 'locked' },
    prices: { phase: 'locked', prices: {}, error: null },
    publicBalances: { ...read, phase: 'locked' },
    balances: { ...balances, phase: 'locked' },
  });
  expect(locked).toEqual({ tokens: [], allTokens: [], holdings: [], pending: [], blocked: [], loading: true, complete: false, unread: [], scans: [] });
  // Before the core sends a state.
  expect(portfolioOf({ networks: null, tokens: null, prices: null, publicBalances: null, balances: null }).holdings).toEqual([]);
  const book: AccountsState = { phase: 'locked', accounts: [], next: null, error: null };
  expect(accountsOf(book, { ...balances, phase: 'locked' })).toEqual({ accounts: [], active: 0, privateAddress: '' });
  expect(sitesOf({ phase: 'locked', sites: [], error: null })).toEqual({ sites: [], requests: [], held: [], failed: [] });
});

test('the address book: oldest first, the first one that is not archived is in use, and the private address comes from the engine', () => {
  const account = (index: number, archived: boolean) => ({ index, address: `0x${index}`, label: `Account ${index + 1}`, autoShield: false, createdAt: index, archived });
  const book: AccountsState = { phase: 'ready', accounts: [account(2, false), account(1, false), account(0, true)], next: null, error: null };
  const a = accountsOf(book, balances);
  expect(a.accounts.map((x) => x.index)).toEqual([0, 1, 2]);
  expect(a.active).toBe(1);
  expect(a.privateAddress).toBe('0zk1qexample');
  expect(accountsOf(book, { ...balances, phase: 'opening', railgunAddress: null }).privateAddress).toBe('');
});

test("a site's key is a URL for the screens, and the same key again for an action", () => {
  const sites: SitesState = {
    phase: 'ready',
    sites: [{ origin: 'app.uniswap.org', address: '0xabc', name: null, iconUri: null, verification: 'BROWSER', connected: true, firstSeenAt: 5, lastSeenAt: 6 }],
    error: null,
  };
  const [site] = sitesOf(sites).sites;
  expect(site).toEqual({ origin: 'https://app.uniswap.org', address: '0xabc', since: 5, connected: true });
  expect(new URL(site!.origin).host).toBe('app.uniswap.org');
  expect(siteOrigin(site!.origin)).toBe('app.uniswap.org');
  expect(siteOrigin(sitesOf({ ...sites, sites: [{ ...sites.sites[0]!, origin: 'http://localhost:3000' }] }).sites[0]!.origin)).toBe('http://localhost:3000');
});
