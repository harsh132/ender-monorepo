// `bun test` in apps/extension: slice 8a, the user's tokens and networks. The shapes that the real
// wallet makes of them, the RPC URL that a page never gets, the lists with a token that has no
// price, and what a network that the user added offers.
import { expect, test } from 'bun:test';

import { Database } from 'bun:sqlite';
import { BUILT_IN_NETWORKS, createNetworks, openAppDb, probeRpc } from '@ender/sdk';
import type { ListedToken, NetworkInfo, Sql } from '@ender/sdk';

import { draftError, hostOf, keyHider } from '../src/core/site';
import { onPrivateNetworks, sourcesOf } from '../src/send';
import { PRIVATE, hasPrivate } from '../src/wallet';
import type { Holding, TokenInfo } from '../src/wallet';
import { nativeTokenOf, networkDraftOf, networksOf, tokenInfoOf } from '../src/wallet/adapt';
import { firstPublic, notCounted, unpriced, worthOf, worthText } from '../src/wallet/holdings';

/** A made-up key, in the path and in the query: never a real one. */
const KEYED = 'http://127.0.0.1:1/v3/made-up-key-0123456789?apikey=also-made-up';
const SECRETS = ['made-up-key-0123456789', 'also-made-up'];

const LOCAL: NetworkInfo = {
  key: 'custom-31337',
  chainId: 31337,
  name: 'Local',
  shortName: 'Local',
  nativeCurrency: { symbol: 'ETH', name: 'ETH', decimals: 18 },
  rpcUrls: [KEYED],
  blockExplorer: '',
  color: '#888',
  isTestnet: false,
  builtIn: false,
};
const NETWORKS: NetworkInfo[] = [...BUILT_IN_NETWORKS, LOCAL];

test('custom currency metadata keeps chain support but cannot impersonate a priced token', () => {
  const eth = NETWORKS[0]!;
  expect(nativeTokenOf({ ...eth, name: 'Renamed' }, 500)).toMatchObject({ builtIn: true, price: 500 });
  const renamed = { ...eth, nativeCurrency: { ...eth.nativeCurrency, symbol: 'USDC' } };
  expect(nativeTokenOf(renamed, 500)).toMatchObject({ builtIn: false, price: null });
  expect(hasPrivate([renamed], renamed.key)).toBe(true);
  const changed = { ...eth, nativeCurrency: { ...eth.nativeCurrency, decimals: 19 } };
  expect(nativeTokenOf(changed, 500)).toMatchObject({ builtIn: true, separateUnits: true, price: 5000 });
  expect(hasPrivate([changed], changed.key)).toBe(true);
});

test('an RPC URL with a key is its host only: in an error of the add, of the real check, and of the SDK', async () => {
  expect(hostOf(KEYED)).toBe('127.0.0.1:1');
  expect(hostOf('no url at all')).toBe('that URL');
  expect(keyHider([KEYED])(`${KEYED} did not answer.`)).toBe('127.0.0.1:1 did not answer.');
  // A URL that starts with another one: the longer one first.
  expect(keyHider(['https://rpc.example.com/k', 'https://rpc.example.com/k/more'])('https://rpc.example.com/k/more and https://rpc.example.com/k')).toBe('rpc.example.com and rpc.example.com');

  // The SDK's own check, on a port where nothing answers: its error quotes the URL.
  const probed = await probeRpc(KEYED, 31337, 2_000).then(() => null, (e: unknown) => e);
  expect(String((probed as Error).message)).toContain('made-up-key');
  const shown = draftError(probed, [KEYED]).message;
  expect(shown.startsWith('127.0.0.1:1 did not answer')).toBe(true);
  for (const s of SECRETS) expect(shown).not.toContain(s);

  // The SDK's add, as the core calls it, with the URL as the user typed it (spaces, a slash), and an explorer that is not https.
  const typed = `  ${KEYED}  `;
  const networks = createNetworks({ probe: (url, chainId) => probeRpc(url, chainId, 2_000) });
  const db = new Database(':memory:');
  const sql: Sql = {
    exec: async (text) => void db.exec(text),
    run: async (text, p = []) => void db.query(text).run(...(p as never[])),
    all: async (text, p = []) => db.query(text).all(...(p as never[])) as never,
    close: async () => {},
  };
  await networks.open(await openAppDb(async () => sql, '00'.repeat(32)));
  for (const draft of [networkDraftOf({ name: 'Local', chainId: 31337, rpcUrl: typed, symbol: 'ETH', explorer: '' }), networkDraftOf({ name: 'Local', chainId: 31337, rpcUrl: typed, symbol: 'ETH', explorer: 'http://scan.example.com/key-in-explorer/' })]) {
    const refused = await networks.add(draft).then(() => null, (e: unknown) => draftError(e, [...draft.rpcUrls, draft.blockExplorer]));
    expect(refused).not.toBeNull();
    for (const s of [...SECRETS, 'key-in-explorer']) expect(refused!.message).not.toContain(s);
  }
  // ethers' detail block goes too: it can hold the request.
  expect(draftError(new Error(`${KEYED} did not answer: timeout (request={ }, code=TIMEOUT, version=6)`), [KEYED]).message).toBe('127.0.0.1:1 did not answer: timeout');
});

test("the real wallet's shapes: a network with its host and no URL, the form's draft, and a token that the user added", () => {
  const page = { phase: 'ready' as const, networks: NETWORKS.map((n) => ({ ...n, rpcUrls: [], rpcHost: n.builtIn ? null : hostOf(n.rpcUrls[0]!) })), showTestnets: true, error: null };
  const shown = networksOf({ ...page, active: page.networks[0]! });
  expect(shown.networks.at(-1)).toMatchObject({ key: 'custom-31337', rpcHost: '127.0.0.1:1', rpcUrls: [] });
  expect(JSON.stringify(shown)).not.toContain('made-up');
  // The form asks for what only the user knows; the rest is fixed.
  expect(networkDraftOf({ name: 'Local', chainId: 31337, rpcUrl: KEYED, symbol: 'ETH', explorer: '' })).toEqual({
    chainId: 31337,
    name: 'Local',
    nativeCurrency: { symbol: 'ETH', name: 'Local ETH', decimals: 18 },
    rpcUrls: [KEYED],
    blockExplorer: '',
    isTestnet: false,
  });
  const listed: ListedToken = { chainId: 31337, address: '0x' + 'ab'.repeat(20), symbol: 'USDC', name: 'USD Coin', decimals: 6, builtIn: false };
  // A token that is not built in never gets a price, also when a price is given for its key.
  expect(tokenInfoOf(listed, 'custom-31337', 1)).toEqual({ network: 'custom-31337', address: listed.address, symbol: 'USDC', name: 'USD Coin', decimals: 6, builtIn: false, price: null });
});

const ME = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';
const COPY = '0x' + 'cd'.repeat(20);
const TOKENS: TokenInfo[] = [
  { network: 'ethereum', address: null, symbol: 'ETH', name: 'Ether', decimals: 18, builtIn: true, price: 2000 },
  { network: 'sepolia', address: null, symbol: 'ETH', name: 'Sepolia Ether', decimals: 18, builtIn: true, isTestnet: true, price: 0 },
  { network: 'custom-31337', address: null, symbol: 'ETH', name: 'ETH', decimals: 18, builtIn: false, price: null },
  { network: 'custom-31337', address: COPY, symbol: 'USDC', name: 'USD Coin', decimals: 6, builtIn: false, price: null },
];

test('a token with no price: no "$0.00" where it is alone, and a total that says what it does not count', () => {
  const holdings: Holding[] = [
    { network: 'ethereum', token: null, owner: PRIVATE, amount: '1' },
    { network: 'custom-31337', token: null, owner: ME, amount: '3' },
    { network: 'custom-31337', token: COPY, owner: ME, amount: '250' },
  ];
  // The address has only tokens with no price: no dollar value at all.
  expect(worthText(holdings, TOKENS, { owner: ME })).toBeNull();
  expect(worthText(holdings, TOKENS, { network: 'custom-31337' })).toBeNull();
  // The whole wallet: the value of what has a price, and the two that it does not count.
  expect(worthOf(holdings, TOKENS)).toBe(2000);
  expect(worthText(holdings, TOKENS)).toBe('$2,000.00');
  expect(unpriced(holdings, TOKENS)).toBe(2);
  expect(notCounted(unpriced(holdings, TOKENS))).toBe('Not in the total: 2 tokens with no price.');
  expect(notCounted(unpriced(holdings, TOKENS, { side: 'private' }))).toBeNull();
  // Nothing at all is "$0.00": there is nothing to count.
  expect(worthText([], TOKENS)).toBe('$0.00');
  // A source with only such tokens has no dollar value in the list of what pays.
  const sources = sourcesOf(holdings, TOKENS, [{ address: ME, label: 'Account 1' }] as never);
  expect(sources.map((s) => [s.label, s.worth])).toEqual([
    ['Private balance', '$2,000.00'],
    ['Account 1', null],
  ]);
});

test("a network that the user added offers no private balance and no swap: a make private and a swap do not offer its tokens", () => {
  expect(hasPrivate(NETWORKS, 'sepolia')).toBe(true);
  expect(hasPrivate(NETWORKS, 'custom-31337')).toBe(false);
  expect(hasPrivate(NETWORKS, 'gone')).toBe(false);
  const holdings: Holding[] = [
    { network: 'sepolia', token: null, owner: ME, amount: '1' },
    { network: 'custom-31337', token: null, owner: ME, amount: '3' },
    { network: 'custom-31337', token: COPY, owner: ME, amount: '250' },
  ];
  const [, account] = onPrivateNetworks(sourcesOf(holdings, TOKENS, [{ address: ME, label: 'Account 1' }] as never), NETWORKS);
  expect(account!.assets.map((a) => `${a.token.network} ${a.token.symbol}`)).toEqual(['sepolia ETH']);
});

test('the deposit to make private: the most valuable built-in token of an own address, never one that somebody sent as bait', () => {
  const ME = '0xme';
  const token = (x: Partial<TokenInfo>): TokenInfo => ({ network: 'ethereum', address: null, symbol: 'ETH', name: 'Ether', decimals: 18, builtIn: true, price: 3000, ...x });
  const tokens = [
    token({}),
    token({ address: '0xusdc', symbol: 'USDC', price: 1 }),
    token({ address: '0xbait', symbol: 'USDC', builtIn: false, price: 1000 }),
    token({ network: 'custom-31337' }),
    token({ network: 'sepolia', isTestnet: true }),
  ];
  const has = (x: Partial<Holding>): Holding => ({ network: 'ethereum', token: null, owner: ME, amount: '1', ...x });
  const first = (...holdings: Holding[]) => firstPublic(holdings, tokens, NETWORKS, [ME])?.holding;
  const eth = has({ amount: '0.05' });
  const usdc = has({ token: '0xusdc', amount: '20' });
  expect(first(usdc, eth)).toBe(eth);
  expect(first(usdc)).toBe(usdc);
  // An old amount, which the last read did not confirm: it can be gone.
  expect(first({ ...eth, old: 'No answer.' }, usdc)).toBe(usdc);
  expect(first({ ...eth, old: 'No answer.' })).toBeUndefined();
  // Bait, a site's address, a network with no private balance, test funds, what is private, and dust.
  expect(first(has({ token: '0xbait' }))).toBeUndefined();
  expect(first(has({ owner: '0xsite' }))).toBeUndefined();
  expect(first(has({ network: 'custom-31337' }))).toBeUndefined();
  expect(first(has({ network: 'sepolia' }))).toBeUndefined();
  expect(first(has({ owner: PRIVATE }))).toBeUndefined();
  expect(first(has({ token: '0xusdc', amount: '0.9' }))).toBeUndefined();
});
