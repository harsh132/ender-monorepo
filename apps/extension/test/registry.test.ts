// `bun test` in apps/extension: the registry's groups in the lists. A group changes what the user
// sees, and never which token a form sends.
import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { BUILT_IN_NETWORKS, BUILT_IN_TOKENS } from '@ender/sdk';
import type { NetworkInfo } from '@ender/sdk';

import { dappName, groupOf, listingOf } from '../src/registry';
import data from '../src/registry/registry.json';
import { assetOf, assetsOf } from '../src/send';
import { PRIVATE } from '../src/wallet';
import type { Holding, TokenInfo } from '../src/wallet';
import { nativeTokenOf, onNetwork } from '../src/wallet/adapt';
import { amountOf, assetKey, rowsOf, worthOf } from '../src/wallet/holdings';

const A1 = `0x${'a1'.repeat(20)}`;
const COPY = `0x${'77'.repeat(20)}`;
const PRICES: Record<string, number> = { ETH: 3000, WETH: 3000, BNB: 450, WBNB: 450, WBTC: 100_000, BTCB: 99_000, USDC: 1, 'USDC.e': 0.99, USDT: 1, USDT0: 1 };
const networkOf = (key: string): NetworkInfo => BUILT_IN_NETWORKS.find((n) => n.key === key)!;
const own = BUILT_IN_NETWORKS.flatMap((n): TokenInfo[] => [
  nativeTokenOf(n, PRICES[n.nativeCurrency.symbol] ?? null),
  ...(BUILT_IN_TOKENS[n.chainId] ?? []).map((t) => ({ ...t, network: n.key, builtIn: true, price: PRICES[t.symbol] ?? null })),
].map((t) => onNetwork(n, t)));
const base: NetworkInfo = { ...networkOf('ethereum'), key: 'custom-8453', chainId: 8453, name: 'Base', shortName: 'Base', builtIn: false };
const added = (network: NetworkInfo, address: string, symbol: string, decimals: number): TokenInfo => onNetwork(network, { network: network.key, address, symbol, name: symbol, decimals, builtIn: false, price: null });
const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const tokens = [...own, added(networkOf('ethereum'), COPY, 'USDC', 6), onNetwork(base, nativeTokenOf(base, null)), added(base, BASE_USDC, 'USDC', 6)];
const find = (network: string, symbol: string, builtIn = true): TokenInfo => tokens.find((t) => t.network === network && t.symbol === symbol && t.builtIn === builtIn)!;
const hold = (network: string, symbol: string, amount: string, owner = A1, builtIn = true): Holding => ({ network, token: find(network, symbol, builtIn).address, owner, amount });
const names = (holdings: Holding[], where = {}): string[] => rowsOf(holdings, tokens, where).map((r) => ('group' in r ? `group ${r.group.id}` : r.key));

test('the registry has each built-in token, with the same symbol and decimals', () => {
  for (const t of own) expect(t.listed, `${t.network} ${t.symbol}`).toMatchObject({ symbol: t.symbol, decimals: t.decimals });
  // What one asset key joins is in one group: a row that is not a group has one kind of money too.
  for (const t of own) expect(new Set(own.filter((x) => assetKey(x) === assetKey(t)).map((x) => groupOf(x)?.id)).size).toBe(1);
});

test('each entry has its icon in the build, and its group', () => {
  const entries = [...Object.values(data.groups), ...Object.values(data.tokens).flatMap((list) => Object.values(list))];
  expect(entries.length).toBeGreaterThan(150);
  for (const { icon } of entries) expect(existsSync(join(import.meta.dir, '../src/ui', icon)), icon).toBe(true);
  for (const t of Object.values(data.tokens).flatMap((list) => Object.values(list) as { group?: string; description?: string }[])) expect(t.group ? t.group in data.groups : !!t.description).toBe(true);
});

test('the versions of one asset are one row: ether on Ethereum and Arbitrum, wrapped, and from Binance', () => {
  const holdings = [hold('ethereum', 'ETH', '1', PRIVATE), hold('arbitrum', 'ETH', '0.5'), hold('arbitrum', 'WETH', '0.25'), hold('bsc', 'ETH', '2')];
  expect(names(holdings)).toEqual(['group ether']);
  expect(amountOf(holdings, tokens, { group: 'ether' })).toBe('3.75');
  expect(amountOf(holdings, tokens, { group: 'ether', side: 'private' })).toBe('1');
  expect(amountOf(holdings, tokens, { group: 'ether', network: 'arbitrum' })).toBe('0.75');
  expect(worthOf(holdings, tokens, { group: 'ether' })).toBe(11_250);
});

test('each version keeps its own price', () => {
  const holdings = [hold('ethereum', 'WBTC', '1'), hold('bsc', 'BTCB', '1'), hold('ethereum', 'USDT', '5'), hold('arbitrum', 'USDT0', '6'), hold('arbitrum', 'USDC', '100'), hold('arbitrum', 'USDC.e', '100')];
  expect(names(holdings)).toEqual(['group usd-coin', 'group tether', 'group bitcoin']);
  expect(worthOf(holdings, tokens, { group: 'bitcoin' })).toBe(199_000);
  expect(worthOf(holdings, tokens, { group: 'usd-coin' })).toBe(199);
  expect(amountOf(holdings, tokens, { group: 'tether' })).toBe('11');
});

test('one version alone keeps its own name', () => {
  expect(names([hold('bsc', 'BTCB', '1')])).toEqual(['BTCB']);
  expect(names([hold('ethereum', 'ETH', '1'), hold('arbitrum', 'ETH', '1')])).toEqual(['ETH']);
  // On one network only, what is on that network counts.
  expect(names([hold('ethereum', 'ETH', '1'), hold('arbitrum', 'WETH', '1')], { network: 'arbitrum' })).toEqual(['WETH']);
  expect(names([hold('arbitrum', 'ARB', '1')])).toEqual(['ARB']);
});

test('a token that only has the name is in no group', () => {
  const holdings = [hold('ethereum', 'USDC', '10'), hold('arbitrum', 'USDC.e', '10'), { network: 'ethereum', token: COPY, owner: A1, amount: '1000000' }];
  expect(names(holdings)).toEqual(['group usd-coin', `ethereum:${COPY}`]);
  expect(amountOf(holdings, tokens, { group: 'usd-coin' })).toBe('20');
  // The real contract's address on another chain is another contract.
  expect(listingOf(10, BUILT_IN_TOKENS[1]![0]!.address)).toBeUndefined();
});

test('a listed token on a network that the user added is in its group, with no price', () => {
  const holdings = [hold('ethereum', 'USDC', '10'), hold('custom-8453', 'USDC', '5', A1, false)];
  expect(names(holdings)).toEqual(['group usd-coin']);
  expect(amountOf(holdings, tokens, { group: 'usd-coin' })).toBe('15');
  expect(worthOf(holdings, tokens, { group: 'usd-coin' })).toBe(10);
  // The registry's name, not the contract's: the bridged USDC of Optimism calls itself "USDC".
  expect(added({ ...base, chainId: 10 }, '0x7f5c764cbc14f9669b88837ca1490cca17c31607', 'USDC', 6)).toMatchObject({ symbol: 'USDC.e', builtIn: false });
  // The user says what the currency of a network is: another symbol is another currency.
  expect(onNetwork(base, { ...nativeTokenOf(base, null), symbol: 'FOO' }).listed).toBeUndefined();
});

test('a dapp has its name on its own host only', () => {
  expect(dappName('https://app.uniswap.org')).toBe('Uniswap');
  expect(dappName('https://app.uniswap.org/')).toBe('Uniswap');
  for (const other of ['http://app.uniswap.org', 'https://app.uniswap.org:8443', 'https://uniswap.org', 'https://app.uniswap.org.example.org', 'https://app-uniswap.org', 'https://uniswap.example.org', 'https://ipfs.io/ipfs/app.uniswap.org', 'https://app.unіswap.org']) expect(dappName(other), other).toBeUndefined();
  // A host that the dapp left: its next owner can be anyone.
  expect(dappName('https://pancake.xyz')).toBe('Pancake');
  expect(dappName('https://pancakeswap.finance')).toBeUndefined();
});

test('test funds and changed decimals are in no group', () => {
  const sepolia = own.filter((t) => t.network === 'sepolia');
  expect(sepolia.length).toBe(3);
  for (const t of sepolia) expect(groupOf(t)).toBeUndefined();
  expect(groupOf(onNetwork({ ...networkOf('ethereum'), isTestnet: true }, find('ethereum', 'USDC')))).toBeUndefined();
  expect(groupOf(onNetwork(networkOf('ethereum'), { ...find('ethereum', 'USDC'), decimals: 8 }))).toBeUndefined();
  expect(groupOf(added(base, BASE_USDC, 'USDC', 18))).toBeUndefined();
});

test('a form never takes another version of the group', () => {
  const holdings = [hold('arbitrum', 'WETH', '9'), hold('arbitrum', 'USDC.e', '900'), hold('ethereum', 'ETH', '0.1')];
  const assets = assetsOf(holdings, tokens, A1);
  expect(assetOf(assets, { asset: assetKey(find('arbitrum', 'ETH')), network: 'arbitrum' })?.token).toMatchObject({ network: 'ethereum', symbol: 'ETH' });
  expect(assetOf(assets, { asset: assetKey(find('arbitrum', 'USDC')), network: 'arbitrum', only: true })).toBeUndefined();
  expect(assetKey(find('arbitrum', 'WETH'))).not.toBe(assetKey(find('arbitrum', 'ETH')));
});
