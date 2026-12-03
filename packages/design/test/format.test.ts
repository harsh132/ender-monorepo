// `bun test` in packages/design: how the apps write amounts, addresses and times, and what they say the chain shows.
import { expect, test } from 'bun:test';

import { addressKind, addressKindText, amount, clock, day, paidText, parseAmount, plainAmount, short, tokensFor, usd, when } from '../src/format';
import { chainShowsMove, chainShowsSend, chainShowsSwap } from '../src/privacy';

test('money and token amounts', () => {
  expect(usd(9648.79)).toBe('$9,648.79');
  expect(usd(40)).toBe('$40.00');
  expect(amount(1860.5)).toBe('1,860.5');
  expect(amount(0.21480001)).toBe('0.2148');
  expect(amount(0.3, 2)).toBe('0.3');
  // All the digits, for the amount that the user confirms.
  expect(amount(0.123456789, 18)).toBe('0.123456789');
  expect(amount(0.1, 18)).toBe('0.1');
  expect(amount(1540.25, 18)).toBe('1,540.25');
});

test('an address loses its middle, and a name stays whole', () => {
  expect(short('0x4f2a9c1b7e3d5a6082f1b4c7d9e0a3b5c6d7c81e')).toBe('0x4f2a…c81e');
  expect(short(`0zk1qy8${'a'.repeat(100)}k4x9`)).toBe('0zk1qy8…k4x9');
  expect(short('mira.eth')).toBe('mira.eth');
  expect(short('0x4f2a')).toBe('0x4f2a');
  expect(short('0x4f2a9c1b7e3d5a6082f1b4c7d9e0a3b5c6d7c81e', true)).toBe('0x4f…c81e');
  expect(short(`0zk1qy8${'a'.repeat(100)}k4x9`, true)).toBe('0zk1…k4x9');
  expect(short('mira.eth', true)).toBe('mira.eth');
});

test('a time is the hour today, then the day, then the date', () => {
  const now = new Date(2026, 10, 12, 15, 30).getTime();
  const at = (day: number, hour: number): number => new Date(2026, 10, day, hour, 5).getTime();
  expect(when(at(12, 9), now)).toBe('09:05');
  expect(when(at(11, 23), now)).toBe('Yesterday');
  expect(when(at(9, 9), now)).toBe('Monday');
  expect(when(at(6, 9), now)).toBe('Friday');
  expect(when(at(5, 9), now)).toBe('Nov 5, 2026');
  // A list in groups: the day is the head of the group, and each row has its hour.
  expect(day(at(12, 9), now)).toBe('Today');
  expect(day(at(11, 23), now)).toBe('Yesterday');
  expect(day(at(9, 9), now)).toBe('Monday');
  expect(day(at(5, 9), now)).toBe('Nov 5, 2026');
  expect(clock(at(12, 9))).toBe('09:05');
  // The hour after midnight is 00, not 24.
  expect(clock(at(12, 0))).toBe('00:05');
  expect(clock(at(12, 23))).toBe('23:05');
});

test('a typed amount', () => {
  expect(parseAmount('0.5')).toBe(0.5);
  expect(parseAmount(' 1,540.25 ')).toBe(1540.25);
  expect(parseAmount('.5')).toBe(0.5);
  expect(parseAmount('3.')).toBe(3);
  expect(parseAmount('1,234,567')).toBe(1234567);
  // A decimal comma is not an amount: without the comma, `0,5` is 5.
  for (const bad of ['0,5', '1,5', '0,500', '1,0000', '1,00', ',5', '1,,000', '1234,567', '1,000,5']) expect(parseAmount(bad)).toBeNull();
  for (const bad of ['', '0', '0.0', '-1', '1e5', '1.2.3', 'abc', '.', 'Infinity']) expect(parseAmount(bad)).toBeNull();
  // 18 decimals, and no more: the smallest unit of a token.
  expect(parseAmount('0.000000000000000001')).toBe(1e-18);
  expect(parseAmount('0.0000000000000000001')).toBeNull();
  expect(parseAmount('.0000000000000000001')).toBeNull();
});

test('"use all" of a balance is text that the amount field reads, and not more than the balance', () => {
  expect(plainAmount(1540)).toBe('1540');
  expect(plainAmount(0.215)).toBe('0.215');
  expect(plainAmount(1.0000000161269895e-8)).toBe('0.000000010000000161');
  expect(plainAmount(5e-10)).toBe('0.0000000005');
  expect(plainAmount(1e-18)).toBe('0.000000000000000001');
  // The number that JavaScript holds for 2.5e-17 is a little below it, and the cut does not round.
  expect(plainAmount(2.5e-17)).toBe('0.000000000000000024');
  expect(plainAmount(0.1 + 0.2)).toBe('0.30000000000000004');
  expect(plainAmount(0)).toBe('0');
  expect(plainAmount(10)).toBe('10');
  // A product with 1e12 rounds this one up before a floor.
  expect(plainAmount(1539.9999999999459)).toBe('1539.9999999999459');
  for (const held of [1.842, 0.12, 177.27, 1.0000000161269895e-8, 123456.789012345, 5e-10, 0.30000000000000004, 1539.9999999999459, 1540 - 5.41e-11, 98765432.10000001, 1e-18, 3.3e-18, 7.123456789e-7]) {
    const typed = parseAmount(plainAmount(held));
    expect(typed).not.toBeNull();
    expect(typed!).toBeLessThanOrEqual(held);
    expect(held - typed!).toBeLessThan(1e-11);
  }
});

test('the form of a receiver', () => {
  expect(addressKind(`0zk1${'q'.repeat(123)}`)).toBe('private');
  expect(addressKind(' 0x4F2A9c1b7e3d5a6082f1b4c7d9e0a3b5c6d7C81E ')).toBe('public');
  expect(addressKind('mira.eth')).toBe('name');
  expect(addressKind('pay.mira.eth')).toBe('name');
  for (const bad of ['', '0x4f2a', '0zk1short', 'mira', 'mira.com', '0x' + 'g'.repeat(40)]) expect(addressKind(bad)).toBeNull();
});

test('a payment says what its receiver is, and if the wallet paid it before', () => {
  expect(addressKindText[addressKind('mira.eth')!]).toBe('A name for a public address');
  expect([0, 1, 2].map(paidText)).toEqual(['Never paid', 'Paid one time', 'Paid 2 times']);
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

test('each transaction says what the chain shows', () => {
  // A private payment to a private address is the only one that shows no party and no amount.
  expect(chainShowsSend('private', 'private')).toContain('Not the sender, the receiver or the amount');
  expect(chainShowsSend('private', 'public')).toContain('Not who sent it');
  expect(chainShowsSend('private', 'name')).toBe(chainShowsSend('private', 'public'));
  expect(chainShowsSend('public', 'private')).toContain('Your address');
  expect(chainShowsSend('public', 'public')).toBe('Your address, the receiver and the amount.');
  expect(chainShowsMove('private')).toContain('Your address');
  expect(chainShowsMove('public')).toContain('Not the private balance');
  expect(chainShowsSwap('private')).toContain('RAILGUN');
  expect(chainShowsSwap('public')).toBe('A swap by your address.');
});
