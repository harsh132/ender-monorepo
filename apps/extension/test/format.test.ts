// `bun test` in apps/extension: how the screens write amounts, addresses and times.
import { expect, test } from 'bun:test';

import { amount, short, usd, when } from '../src/format';

test('money and token amounts', () => {
  expect(usd(9648.79)).toBe('$9,648.79');
  expect(usd(40)).toBe('$40.00');
  expect(amount(1860.5)).toBe('1,860.5');
  expect(amount(0.21480001)).toBe('0.2148');
  expect(amount(0.3, 2)).toBe('0.3');
});

test('an address loses its middle, and a name stays whole', () => {
  expect(short('0x4f2a9c1b7e3d5a6082f1b4c7d9e0a3b5c6d7c81e')).toBe('0x4f2a…c81e');
  expect(short(`0zk1qy8${'a'.repeat(100)}k4x9`)).toBe('0zk1qy8…k4x9');
  expect(short('mira.eth')).toBe('mira.eth');
  expect(short('0x4f2a')).toBe('0x4f2a');
});

test('a time is the hour today, then the day, then the date', () => {
  const now = new Date(2026, 10, 12, 15, 30).getTime();
  const at = (day: number, hour: number): number => new Date(2026, 10, day, hour, 5).getTime();
  expect(when(at(12, 9), now)).toBe('09:05');
  expect(when(at(11, 23), now)).toBe('Yesterday');
  expect(when(at(9, 9), now)).toBe('Monday');
  expect(when(at(6, 9), now)).toBe('Friday');
  expect(when(at(5, 9), now)).toBe('Nov 5, 2026');
});
