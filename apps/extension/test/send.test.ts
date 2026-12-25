// `bun test` in apps/extension: what a payment's form takes from the wallet's data.
import { expect, test } from 'bun:test';

import { assetOf, assetsOf, countOf, paidTo, receiversOf, sourceFor, sourcesOf } from '../src/send';
import { PRIVATE } from '../src/wallet';
import type { Activity, Holding, TokenInfo } from '../src/wallet';
import { amountOf, assetKey, worthOf } from '../src/wallet/holdings';

const A1 = `0x${'a1'.repeat(20)}`;
const A2 = `0x${'b2'.repeat(20)}`;
const EMPTY = `0x${'c3'.repeat(20)}`;
const PAID = `0x${'E5'.repeat(20)}`;
const SECRET = `0zk1${'q'.repeat(123)}`;

const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const DAI = { ethereum: '0x6b175474e89094c44da98b954eedeac495271d0f', arbitrum: '0xda10009cbd5d07dd0cecc66161fc93d7c9000da1' };
// A token that is not built in, with the symbol of a built-in one.
const COPY = `0x${'77'.repeat(20)}`;
const token = (network: string, address: string | null, symbol: string, decimals: number, price: number | null, builtIn = true): TokenInfo => ({ network, address, symbol, name: symbol, decimals, builtIn, price });
const tokens = [
  token('ethereum', null, 'ETH', 18, 3000),
  token('arbitrum', null, 'ETH', 18, 3000),
  token('ethereum', USDC, 'USDC', 6, 1),
  token('ethereum', DAI.ethereum, 'DAI', 18, 1),
  token('arbitrum', DAI.arbitrum, 'DAI', 18, 1),
  token('ethereum', COPY, 'USDC', 6, null, false),
];
const holdings: Holding[] = [
  { token: USDC, network: 'ethereum', owner: PRIVATE, amount: '500' },
  { token: null, network: 'ethereum', owner: PRIVATE, amount: '1' },
  { token: null, network: 'arbitrum', owner: PRIVATE, amount: '0.5' },
  { token: DAI.ethereum, network: 'ethereum', owner: A1, amount: '20' },
  { token: DAI.arbitrum, network: 'arbitrum', owner: A2, amount: '90' },
  { token: null, network: 'arbitrum', owner: A2, amount: '0.01' },
  { token: COPY, network: 'ethereum', owner: A1, amount: '1000' },
];
const [ETH_1, ETH_42161, USDC_1, DAI_1, , COPY_1] = tokens as [TokenInfo, TokenInfo, TokenInfo, TokenInfo, TokenInfo, TokenInfo];
const addresses = [
  { address: A1, label: 'Account 1' },
  { address: A2, label: 'Savings' },
  { address: EMPTY, label: 'New' },
];
const sources = sourcesOf(holdings, tokens, addresses);
const did = (at: number, part: Partial<Activity>): Activity => ({ id: String(at), kind: 'send', side: 'private', token: null, amount: '1', usd: 1, network: 'ethereum', at, hash: '0x', ...part });

test('a source has each token on each network, the largest value first', () => {
  expect(assetsOf(holdings, tokens, PRIVATE)).toEqual([
    { token: ETH_1, amount: '1', worth: 3000 },
    { token: ETH_42161, amount: '0.5', worth: 1500 },
    { token: USDC_1, amount: '500', worth: 500 },
  ]);
  expect(sources.map((s) => [s.label, s.worth, s.assets.length])).toEqual([
    ['Private balance', '$5,000.00', 3],
    ['Account 1', '$20.00', 2],
    ['Savings', '$120.00', 2],
    ['New', '$0.00', 0],
  ]);
});

test('a token that is not built in is its own asset, with no dollar value, also with a built-in symbol', () => {
  // Built-in tokens with one symbol are one asset on every network. The copy of USDC is not in it.
  expect(assetKey(ETH_1)).toBe(assetKey(ETH_42161));
  const bridged = { ...ETH_1, network: 'custom-56', address: '0x' + 'a'.repeat(40), builtIn: false };
  expect(assetKey(bridged)).not.toBe(assetKey(ETH_1));
  expect(assetKey({ ...ETH_1, separateUnits: true })).not.toBe(assetKey(ETH_42161));
  expect(assetKey(COPY_1)).not.toBe(assetKey(USDC_1));
  expect(amountOf(holdings, tokens, { asset: 'USDC' })).toBe('500');
  expect(amountOf(holdings, tokens, { asset: assetKey(COPY_1) })).toBe('1000');
  // It counts as nothing in the totals: Account 1 is worth its DAI only.
  expect(worthOf(holdings, tokens, { owner: A1 })).toBe(20);
  expect(worthOf(holdings, tokens, { asset: assetKey(COPY_1) })).toBe(0);
  // It is its own row in the form's token list, with no price.
  expect(assetsOf(holdings, tokens, A1)).toEqual([
    { token: DAI_1, amount: '20', worth: 20 },
    { token: COPY_1, amount: '1000', worth: 0 },
  ]);
  // A wish for USDC does not give the copy.
  expect(sourceFor(sources, { asset: 'USDC' })?.owner).toBe(PRIVATE);
  expect(assetOf(sources[1]!.assets, { asset: 'USDC', network: 'ethereum' })?.token).toBe(DAI_1);
});

test('the amount that a form gives: the typed text, "Max" exactly, dollars in integers, rounded down', () => {
  const held = (amount: string, of = ETH_1) => ({ token: of, amount, worth: 0 });
  const eth = held('1.234567890123456789');
  // Typed in the token: the typed text, normalised.
  expect(countOf(eth, ' 1,000.50 ', false, false).count).toBe('1000.5');
  expect(countOf(eth, '0.000000000000000001', false, false).count).toBe('0.000000000000000001');
  // "Max": the holding's own text, whatever the field shows.
  expect(countOf(eth, '1.23456789', false, true)).toEqual({ count: '1.234567890123456789', wrong: false, fine: false, over: false });
  expect(countOf(eth, '0.00', true, true).count).toBe('1.234567890123456789');
  // Typed in dollars: never worth more than the dollars. 18 decimals: 8 at most. 6 decimals: 6.
  expect(countOf(eth, '100', true, false).count).toBe('0.03333333');
  expect(countOf(held('500', USDC_1), '10.1234567', true, false).count).toBe('10.123456');
  // Dollars that buy less than one unit are no amount.
  expect(countOf(held('500', USDC_1), '0.0000001', true, false).count).toBeNull();
  expect(countOf(eth, 'abc', false, false)).toEqual({ count: null, wrong: true, fine: false, over: false });
  expect(countOf(undefined, '1', false, false).count).toBeNull();
});

test('"more than the source has" compares base units, and an amount with too many decimals is refused', () => {
  const eth = { token: ETH_1, amount: '0.1', worth: 0 };
  expect(countOf(eth, '0.1', false, false).over).toBe(false);
  // One base unit more is too much: no tolerance.
  expect(countOf(eth, '0.100000000000000001', false, false)).toEqual({ count: '0.100000000000000001', wrong: false, fine: false, over: true });
  // USDC has 6 decimals: a seventh is not an amount of USDC.
  expect(countOf({ token: USDC_1, amount: '500', worth: 500 }, '1.1234567', false, false)).toEqual({ count: null, wrong: true, fine: true, over: false });
  expect(countOf(eth, '0.0000000000000000001', false, false)).toMatchObject({ count: null, fine: true });
});

test('the source at the start: the private balance, or the one that has the token', () => {
  expect(sourceFor(sources, {})?.owner).toBe(PRIVATE);
  // The private balance pays for a token that it has.
  expect(sourceFor(sources, { asset: 'ETH' })?.owner).toBe(PRIVATE);
  // If it does not have the token, the public address with the most of it pays.
  expect(sourceFor(sources, { asset: 'DAI' })?.owner).toBe(A2);
  // A given owner pays, also with a token that it does not have.
  expect(sourceFor(sources, { owner: A1, asset: 'ETH' })?.owner).toBe(A1);
  // With nothing in the private balance, the first source that has something pays.
  const noPrivate = sourcesOf(
    holdings.filter((h) => h.owner !== PRIVATE),
    tokens,
    addresses,
  );
  expect(sourceFor(noPrivate, {})?.owner).toBe(A1);
  expect(sourceFor(sourcesOf([], tokens, addresses), {})?.owner).toBe(PRIVATE);
});

test('a source keeps the wanted token: on the same network first, then on another one', () => {
  const [secret, , savings] = sources;
  expect(assetOf(secret!.assets, { asset: 'ETH', network: 'arbitrum' })?.token).toBe(ETH_42161);
  expect(assetOf(savings!.assets, { asset: 'ETH', network: 'ethereum' })?.token).toBe(ETH_42161);
  // A source without the token gives its largest asset.
  expect(assetOf(savings!.assets, { asset: 'USDC', network: 'ethereum' })?.token.symbol).toBe('DAI');
  expect(assetOf(secret!.assets)?.token).toBe(ETH_1);
  expect(assetOf([], { asset: 'ETH' })).toBeUndefined();
  // Exactly one token: not the same one on another network, and not another token.
  expect(assetOf(secret!.assets, { asset: 'ETH', network: 'arbitrum', only: true })?.token).toBe(ETH_42161);
  expect(assetOf(savings!.assets, { asset: 'ETH', network: 'ethereum', only: true })).toBeUndefined();
  expect(assetOf(savings!.assets, { asset: 'USDC', network: 'ethereum', only: true })).toBeUndefined();
});

test('the wallet knows whom it paid before', () => {
  // Newest first, as the wallet gives it.
  const activity = [
    did(50, { counterparty: PAID.toLowerCase() }),
    did(40, { kind: 'receive', counterparty: A1 }),
    did(30, { counterparty: 'mira.eth' }),
    did(20, { counterparty: PAID }),
    did(10, { counterparty: '0zk1short' }),
    did(5, { counterparty: SECRET }),
    did(1, { kind: 'swap' }),
  ];
  // The spelling of an address does not make it another receiver.
  expect(paidTo(activity, PAID)).toEqual({ times: 2, last: 50 });
  expect(paidTo(activity, 'MIRA.eth')).toEqual({ times: 1, last: 30 });
  // The sender of a payment to the wallet was not paid.
  expect(paidTo(activity, A1)).toEqual({ times: 0, last: null });
  // Each receiver one time, the last one first. A text that is not a whole address is not a receiver.
  expect(receiversOf(activity)).toEqual([PAID.toLowerCase(), 'mira.eth', SECRET]);
});
