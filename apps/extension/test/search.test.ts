// `bun test` in apps/extension: what the search finds, and in what order.
import { expect, test } from 'bun:test';

import type { Account, NetworkInfo } from '@ender/sdk';

import { TILES, find, recentOf, searchIndex } from '../src/search';
import { PRIVATE } from '../src/wallet';
import type { Activity, Holding, Site, TokenInfo } from '../src/wallet';
import { listedAddresses } from '../src/wallet/addresses';

const A1 = `0x${'a1'.repeat(20)}`;
const A2 = `0x${'b2'.repeat(20)}`;
const SITE = `0x${'c3'.repeat(20)}`;
const GONE = `0x${'d4'.repeat(20)}`;
const PAID = `0x${'e5'.repeat(20)}`;

const account = (index: number, address: string, label: string, archived = false): Account => ({ index, address, label, autoShield: false, createdAt: 0, archived });
const accounts = [account(0, A1, 'Account 1'), account(1, A2, 'Old savings', true)];
const sites: Site[] = [
  { origin: 'https://app.uniswap.org', address: SITE, since: 0, connected: true },
  { origin: 'https://gone.example', address: GONE, since: 0, connected: false },
];
const USDC = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';
const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const DAI = '0x6b175474e89094c44da98b954eedeac495271d0f';
const token = (network: string, address: string | null, symbol: string, name: string, price: number): TokenInfo => ({ network, address, symbol, name, decimals: 18, builtIn: true, price });
const tokens = [
  token('ethereum', null, 'ETH', 'Ether', 3000),
  token('arbitrum', null, 'ETH', 'Ether', 3000),
  token('arbitrum', USDC, 'USDC', 'USD Coin', 1),
  token('ethereum', WETH, 'WETH', 'Wrapped Ether', 3000),
  token('ethereum', DAI, 'DAI', 'Dai Stablecoin', 1),
];
const holdings: Holding[] = [
  { token: null, network: 'ethereum', owner: PRIVATE, amount: '1.5' },
  { token: null, network: 'ethereum', owner: A1, amount: '0.25' },
  { token: USDC, network: 'arbitrum', owner: SITE, amount: '40' },
  { token: WETH, network: 'ethereum', owner: PRIVATE, amount: '2' },
];
const network = (key: string, name: string, shortName: string): NetworkInfo => ({ key, name, shortName, chainId: 1, nativeCurrency: { symbol: 'ETH', name: 'Ether', decimals: 18 }, rpcUrls: [], blockExplorer: '', color: '#888', isTestnet: false, builtIn: true });
const networks = [network('ethereum', 'Ethereum', 'Ethereum'), network('arbitrum', 'Arbitrum One', 'Arbitrum'), network('polygon', 'Polygon', 'Polygon')];
const did = (id: string, part: Partial<Activity>): Activity => ({ id, kind: 'send', side: 'private', token: null, amount: '1', usd: 1, network: 'ethereum', at: 0, hash: '0x', ...part });
// Newest first.
const activity = [
  did('5', { kind: 'swap', token: null, toToken: USDC, toAmount: '3000', network: 'arbitrum' }),
  did('4', { kind: 'send', counterparty: PAID, token: DAI }),
  did('3', { kind: 'receive', counterparty: `0x${'f6'.repeat(20)}`, token: USDC, network: 'arbitrum' }),
  did('2', { kind: 'send', counterparty: 'mira.eth', token: WETH }),
  did('1', { kind: 'send', counterparty: PAID, token: null }),
];

const index = searchIndex({ tokens, holdings, addresses: listedAddresses(accounts, sites, holdings), networks, activity });
const titles = (text: string): string[] => find(index, text).map((h) => h.title);

test('no text finds nothing', () => {
  expect(find(index, '')).toEqual([]);
  expect(find(index, '   ')).toEqual([]);
});

test('a title that starts with the text comes first', () => {
  // "Wrapped Ether" has "eth" in its title and in its symbol, and not at the start of its title.
  expect(titles('eth')).toEqual(['Ether', 'Ethereum', 'Wrapped Ether']);
});

test('a symbol, a kind and another word find a result', () => {
  expect(titles('usdc')).toEqual(['USD Coin']);
  // A part of a word matches: "unshield" has "shield" in it.
  expect(titles('shield')).toEqual(['Make private', 'Make public']);
  expect(titles('unshield')).toEqual(['Make public']);
  expect(titles('token')).toEqual(['Tokens', 'Add a token', 'Ether', 'USD Coin', 'Wrapped Ether']);
  expect(titles('passkey')).toEqual(['Security']);
});

test('each typed word must match', () => {
  expect(titles('make pri')).toEqual(['Make private']);
  expect(titles('make zzz')).toEqual([]);
});

test('the search shows six results at most', () => {
  expect(find(index, 'e').length).toBe(6);
});

test('a token that the wallet has nothing of is not found', () => {
  expect(titles('dai')).toEqual([]);
});

test('the search finds the addresses that the list shows, and no other', () => {
  expect(listedAddresses(accounts, sites, holdings).map((a) => a.label)).toEqual(['Account 1', 'app.uniswap.org']);
  expect(titles('public address')).toEqual(['Account 1', 'app.uniswap.org']);
  // A whole address of the wallet finds itself. It is a receiver too.
  expect(titles(A1)).toEqual([`Send to ${A1.slice(0, 6)}…${A1.slice(-4)}`, 'Account 1']);
  expect(titles('savings')).toEqual([]);
  // A site that is not connected stays in the list while its address has funds.
  const funded = [...holdings, { token: DAI, network: 'ethereum', owner: GONE, amount: '0.000001' }];
  expect(listedAddresses(accounts, sites, funded).map((a) => a.label)).toContain('gone.example');
});

test('a network shows only when the wallet has something on it', () => {
  expect(titles('chain')).toEqual(['Add a network', 'Networks', 'Ethereum', 'Arbitrum One']);
  expect(find(index, 'arb')[0]?.open).toEqual({ network: 'arbitrum' });
});

test('a whole address or a name is a receiver, and a part of an address is not', () => {
  const hit = find(index, ` ${PAID} `)[0];
  expect(hit?.open).toEqual({ screen: { name: 'send', to: PAID } });
  expect(hit?.sub).toBe('A public address');
  expect(find(index, 'mira.eth')[0]).toMatchObject({ title: 'Send to mira.eth', sub: 'A name for a public address' });
  expect(titles(PAID.slice(0, 12))).toEqual([]);
});

test('before the user types: the last receivers that the wallet paid and the last tokens, each one time', () => {
  const recent = recentOf(index, activity, tokens);
  // DAI is not there: the wallet has none now. The sender of a payment to the wallet is not a receiver.
  expect(recent.map((h) => h.short)).toEqual(['ETH', 'USDC', `${PAID.slice(0, 4)}…${PAID.slice(-4)}`, 'mira.eth', 'WETH']);
  expect(recent[2]?.open).toEqual({ screen: { name: 'send', to: PAID } });
  expect(recentOf(index, [...activity, ...activity], tokens).length).toBe(5);
  expect(recentOf(index, [], tokens)).toEqual([]);
});

test('a token that is not built in is its own result, also with a built-in symbol, and its contract finds it', () => {
  const copy = `0x${'77'.repeat(20)}`;
  const more = [...tokens, { ...token('arbitrum', copy, 'USDC', 'USD Coin', 1), builtIn: false, price: null }];
  const held = [...holdings, { token: copy, network: 'arbitrum', owner: SITE, amount: '9' }];
  const found = find(searchIndex({ tokens: more, holdings: held, addresses: [], networks, activity }), 'usdc');
  expect(found.map((h) => [h.title, h.sub, h.open])).toEqual([
    ['USD Coin', '40', { token: 'USDC' }],
    ['USD Coin', '9', { token: `arbitrum:${copy}` }],
  ]);
  // Each picture is the token's own: only a listed contract has an icon.
  expect(found.map((h) => 'token' in h.lead && h.lead.token.address)).toEqual([tokens.find((t) => t.symbol === 'USDC')!.address, copy]);
  expect(find(searchIndex({ tokens: more, holdings: held, addresses: [], networks, activity }), copy.slice(0, 10)).map((h) => h.open)).toEqual([{ token: `arbitrum:${copy}` }]);
});

test('the grid is 3 wide, with nothing left over', () => {
  expect(TILES.length % 3).toBe(0);
  expect(new Set(TILES.map((h) => h.title)).size).toBe(TILES.length);
});

test('token subtitles show each network with holdings only once', () => {
  expect(find(index, 'usdc')[0]?.networkNames).toBe('Arbitrum');
  expect(find(index, 'ether')[0]?.networkNames).toBe('Ethereum');
  const across = searchIndex({
    tokens, networks, activity, addresses: [],
    holdings: [...holdings, { network: 'arbitrum', owner: A1, token: null, amount: '2' }],
  });
  expect(find(across, 'ether')[0]?.networkNames).toBe('Ethereum, Arbitrum');
});
