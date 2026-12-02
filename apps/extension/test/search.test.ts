// `bun test` in apps/extension: what the search finds, and in what order.
import { expect, test } from 'bun:test';

import type { Account, NetworkInfo } from '@ender/sdk';

import { TILES, find, recentOf, searchIndex } from '../src/search';
import { PRIVATE } from '../src/wallet';
import type { Activity, Holding, Site } from '../src/wallet';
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
const tokens = [
  { symbol: 'ETH', name: 'Ether', price: 3000 },
  { symbol: 'USDC', name: 'USD Coin', price: 1 },
  { symbol: 'WETH', name: 'Wrapped Ether', price: 3000 },
  { symbol: 'DAI', name: 'Dai Stablecoin', price: 1 },
];
const holdings: Holding[] = [
  { token: 'ETH', network: 'ethereum', owner: PRIVATE, amount: 1.5 },
  { token: 'ETH', network: 'ethereum', owner: A1, amount: 0.25 },
  { token: 'USDC', network: 'arbitrum', owner: SITE, amount: 40 },
  { token: 'WETH', network: 'ethereum', owner: PRIVATE, amount: 2 },
];
const network = (key: string, name: string, shortName: string): NetworkInfo => ({ key, name, shortName, chainId: 1, nativeCurrency: { symbol: 'ETH', name: 'Ether', decimals: 18 }, rpcUrls: [], blockExplorer: '', color: '#888', isTestnet: false, builtIn: true });
const networks = [network('ethereum', 'Ethereum', 'Ethereum'), network('arbitrum', 'Arbitrum One', 'Arbitrum'), network('polygon', 'Polygon', 'Polygon')];
const did = (id: string, part: Partial<Activity>): Activity => ({ id, kind: 'send', side: 'private', token: 'ETH', amount: 1, usd: 1, network: 'ethereum', at: 0, hash: '0x', ...part });
// Newest first.
const activity = [
  did('5', { kind: 'swap', token: 'ETH', toToken: 'USDC' }),
  did('4', { kind: 'send', counterparty: PAID, token: 'DAI' }),
  did('3', { kind: 'receive', counterparty: `0x${'f6'.repeat(20)}`, token: 'USDC' }),
  did('2', { kind: 'send', counterparty: 'mira.eth', token: 'WETH' }),
  did('1', { kind: 'send', counterparty: PAID, token: 'ETH' }),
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
  expect(titles('token')).toEqual(['Ether', 'USD Coin', 'Wrapped Ether']);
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
  const funded = [...holdings, { token: 'DAI', network: 'ethereum', owner: GONE, amount: 0.000001 }];
  expect(listedAddresses(accounts, sites, funded).map((a) => a.label)).toContain('gone.example');
});

test('a network shows only when the wallet has something on it', () => {
  expect(titles('chain')).toEqual(['Networks', 'Ethereum', 'Arbitrum One']);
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
  const recent = recentOf(index, activity);
  // DAI is not there: the wallet has none now. The sender of a payment to the wallet is not a receiver.
  expect(recent.map((h) => h.short)).toEqual(['ETH', 'USDC', `${PAID.slice(0, 4)}…${PAID.slice(-4)}`, 'mira.eth', 'WETH']);
  expect(recent[2]?.open).toEqual({ screen: { name: 'send', to: PAID } });
  expect(recentOf(index, [...activity, ...activity]).length).toBe(5);
  expect(recentOf(index, [])).toEqual([]);
});

test('the grid is 3 wide, with nothing left over', () => {
  expect(TILES.length % 3).toBe(0);
  expect(new Set(TILES.map((h) => h.title)).size).toBe(TILES.length);
});
