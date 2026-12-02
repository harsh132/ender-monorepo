// `bun test` in apps/extension: what a payment's form takes from the wallet's data.
import { expect, test } from 'bun:test';

import { assetOf, assetsOf, paidText, paidTo, receiversOf, sourceFor, sourcesOf, tokensFor } from '../src/send';
import { PRIVATE } from '../src/wallet';
import type { Activity, Holding } from '../src/wallet';

const A1 = `0x${'a1'.repeat(20)}`;
const A2 = `0x${'b2'.repeat(20)}`;
const EMPTY = `0x${'c3'.repeat(20)}`;
const PAID = `0x${'E5'.repeat(20)}`;
const SECRET = `0zk1${'q'.repeat(123)}`;

const tokens = [
  { symbol: 'ETH', name: 'Ether', price: 3000 },
  { symbol: 'USDC', name: 'USD Coin', price: 1 },
  { symbol: 'DAI', name: 'Dai Stablecoin', price: 1 },
];
const holdings: Holding[] = [
  { token: 'USDC', network: 'ethereum', owner: PRIVATE, amount: 500 },
  { token: 'ETH', network: 'ethereum', owner: PRIVATE, amount: 1 },
  { token: 'ETH', network: 'arbitrum', owner: PRIVATE, amount: 0.5 },
  { token: 'DAI', network: 'ethereum', owner: A1, amount: 20 },
  { token: 'DAI', network: 'arbitrum', owner: A2, amount: 90 },
  { token: 'ETH', network: 'arbitrum', owner: A2, amount: 0.01 },
];
const addresses = [
  { address: A1, label: 'Account 1' },
  { address: A2, label: 'Savings' },
  { address: EMPTY, label: 'New' },
];
const sources = sourcesOf(holdings, tokens, addresses);
const did = (at: number, part: Partial<Activity>): Activity => ({ id: String(at), kind: 'send', side: 'private', token: 'ETH', amount: 1, usd: 1, network: 'ethereum', at, hash: '0x', ...part });

test('a source has each token on each network, the largest value first', () => {
  expect(assetsOf(holdings, tokens, PRIVATE)).toEqual([
    { token: 'ETH', network: 'ethereum', amount: 1, worth: 3000 },
    { token: 'ETH', network: 'arbitrum', amount: 0.5, worth: 1500 },
    { token: 'USDC', network: 'ethereum', amount: 500, worth: 500 },
  ]);
  expect(sources.map((s) => [s.label, s.worth, s.assets.length])).toEqual([
    ['Private balance', 5000, 3],
    ['Account 1', 20, 1],
    ['Savings', 120, 2],
    ['New', 0, 0],
  ]);
});

test('the source at the start: the private balance, or the one that has the token', () => {
  expect(sourceFor(sources, {})?.owner).toBe(PRIVATE);
  // The private balance pays for a token that it has.
  expect(sourceFor(sources, { token: 'ETH' })?.owner).toBe(PRIVATE);
  // If it does not have the token, the public address with the most of it pays.
  expect(sourceFor(sources, { token: 'DAI' })?.owner).toBe(A2);
  // A given owner pays, also with a token that it does not have.
  expect(sourceFor(sources, { owner: A1, token: 'ETH' })?.owner).toBe(A1);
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
  expect(assetOf(secret!.assets, { token: 'ETH', network: 'arbitrum' })).toMatchObject({ token: 'ETH', network: 'arbitrum' });
  expect(assetOf(savings!.assets, { token: 'ETH', network: 'ethereum' })).toMatchObject({ token: 'ETH', network: 'arbitrum' });
  // A source without the token gives its largest asset.
  expect(assetOf(savings!.assets, { token: 'USDC', network: 'ethereum' })).toMatchObject({ token: 'DAI' });
  expect(assetOf(secret!.assets)).toMatchObject({ token: 'ETH', network: 'ethereum' });
  expect(assetOf([], { token: 'ETH' })).toBeUndefined();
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
  expect([0, 1, 2].map(paidText)).toEqual(['Never paid', 'Paid one time', 'Paid 2 times']);
  // Each receiver one time, the last one first. A text that is not a whole address is not a receiver.
  expect(receiversOf(activity)).toEqual([PAID.toLowerCase(), 'mira.eth', SECRET]);
});

test('dollars give a token amount of 8 decimals, never worth more than the dollars', () => {
  expect(tokensFor(0.29, 1)).toBe(0.29);
  expect(tokensFor(250, 1)).toBe(250);
  expect(tokensFor(100, 3412.5)).toBe(0.02930402);
  for (const [dollars, price] of [
    [100, 3412.5],
    [0.01, 3412.5],
    [1234.56, 0.9997],
    [7, 3],
  ] as const) {
    const count = tokensFor(dollars, price);
    expect(count * price).toBeLessThanOrEqual(dollars + 1e-9);
    expect(count).toBe(Number(count.toFixed(8)));
  }
});
