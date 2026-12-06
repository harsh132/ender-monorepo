// `bun test` in packages/design: how the apps write amounts, addresses and times, and what they say the chain shows.
import { expect, test } from 'bun:test';

import { addressKind, addressKindText, clock, day, divide, exactParts, feeUsd, fromUnits, parseAmount, rounded, short, sumAmounts, toUnits, tokensFor, usd, when } from '../src/format';
import { chainShowsMove, chainShowsReceive, chainShowsSend, chainShowsSwap } from '../src/privacy';

test('dollars: two decimals, M, B or T from a million, and the way of the rounding', () => {
  expect(usd(9648.79)).toBe('$9,648.79');
  expect(usd(40)).toBe('$40.00');
  expect(usd(0)).toBe('$0.00');
  // What the user has rounds down, a fee up, the rest to the nearest.
  expect([usd(0.149, 'down'), usd(0.149), usd(0.141, 'up')]).toEqual(['$0.14', '$0.15', '$0.15']);
  // A float's error does not move a whole cent: 0.29 × 100 is 28.999….
  expect([usd(0.29, 'down'), usd(0.29, 'up')]).toEqual(['$0.29', '$0.29']);
  // A half cent rounds up: through a number, 0.15 × 3412.5 is 511.87499999999994.
  expect(usd(0.15 * 3412.5)).toBe('$511.88');
  // Above 0 and below one cent.
  expect([usd(0.004), usd(0.009, 'down'), usd(0.001, 'up')]).toEqual(['<$0.01', '<$0.01', '<$0.01']);
  expect(usd(999_999.99)).toBe('$999,999.99');
  expect([usd(32_487_924.13, 'down'), usd(32_487_924.13), usd(32_481_000, 'up')]).toEqual(['$32.48M', '$32.49M', '$32.49M']);
  expect(usd(1_000_000)).toBe('$1.00M');
  expect(usd(1_234_567_890)).toBe('$1.23B');
  expect(usd(4_560_000_000_000)).toBe('$4.56T');
  // Up across a border: the next unit.
  expect(usd(999_999_999, 'up')).toBe('$1.00B');
  expect(usd(999_999_999, 'down')).toBe('$999.99M');
  // The hover of a large value: all the digits to the cent.
  expect(usd(32_487_924.13, 'down', true)).toBe('$32,487,924.13');
  expect(usd(-5)).toBe('-$5.00');
});

test('a rate from decimal text, with no floating-point number', () => {
  expect(divide('1701.13125', '0.5')).toBe('3402.2625');
  expect(divide('1', '3', 6)).toBe('0.333333');
  expect(divide('0.000000000000000001', '0.000000000000000003', 4)).toBe('0.3333');
  // Through a number, 0.3 / 0.1 is 2.9999999999999996.
  expect(divide('0.3', '0.1')).toBe('3');
  expect(divide('5', '0')).toBe('0');
});

test('where the user confirms an amount, it has all its digits, from the text and not through a number', () => {
  expect(rounded('1.234567890123456789').exact).toBe('1.234567890123456789');
  expect(rounded('1234567.000000000000000001').exact).toBe('1,234,567.000000000000000001');
  expect(rounded('0.000000123').exact).toBe('0.000000123');
  expect(rounded('100').exact).toBe('100');
  // Through a number, the same text loses digits.
  expect(String(Number('1.234567890123456789'))).not.toBe('1.234567890123456789');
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

test('a typed amount is decimal text, the same text for the same amount', () => {
  expect(parseAmount('0.5')).toBe('0.5');
  expect(parseAmount(' 1,540.25 ')).toBe('1540.25');
  expect(parseAmount('.5')).toBe('0.5');
  expect(parseAmount('3.')).toBe('3');
  expect(parseAmount('1,234,567')).toBe('1234567');
  expect(parseAmount('007.2500')).toBe('7.25');
  expect(parseAmount('0.000000000000000001')).toBe('0.000000000000000001');
  // A decimal comma is not an amount: without the comma, `0,5` is 5.
  for (const bad of ['0,5', '1,5', '0,500', '1,0000', '1,00', ',5', '1,,000', '1234,567', '1,000,5']) expect(parseAmount(bad)).toBeNull();
  for (const bad of ['', '0', '0.0', '-1', '1e5', '1.2.3', 'abc', '.', 'Infinity']) expect(parseAmount(bad)).toBeNull();
});

test('base units: exact, and no more decimals than the token has', () => {
  expect(toUnits('1.5', 6)).toBe(1_500_000n);
  expect(toUnits('1.234567890123456789', 18)).toBe(1_234_567_890_123_456_789n);
  expect(toUnits('1.500', 6)).toBe(1_500_000n);
  expect(toUnits('7', 0)).toBe(7n);
  // An amount with more decimals than the token has is not one that the token can hold.
  expect(toUnits('1.1234567', 6)).toBeNull();
  expect(toUnits('0.0000000000000000001', 18)).toBeNull();
  for (const bad of ['', '1,000', '-1', '1e5', '.5']) expect(toUnits(bad, 18)).toBeNull();
  expect(fromUnits(1_500_000n, 6)).toBe('1.5');
  expect(fromUnits(1n, 18)).toBe('0.000000000000000001');
  expect(fromUnits(0n, 6)).toBe('0');
  expect(fromUnits(1_234_567_890_123_456_789n, 18)).toBe('1.234567890123456789');
  expect(fromUnits(42n, 0)).toBe('42');
  for (const text of ['1.234567890123456789', '0.000000123', '1540', '0.1']) expect(fromUnits(toUnits(text, 18)!, 18)).toBe(text);
});

test('a sum of amounts is exact, also where the sum of the numbers is not', () => {
  expect(0.1 + 0.2).not.toBe(0.3);
  expect(sumAmounts(['0.1', '0.2'])).toBe('0.3');
  // Two networks, two decimals: 6 and 18.
  expect(sumAmounts(['1.5', '0.000000000000000001'])).toBe('1.500000000000000001');
  expect(sumAmounts([])).toBe('0');
});

test('the form of a receiver', () => {
  expect(addressKind(`0zk1${'q'.repeat(123)}`)).toBe('private');
  expect(addressKind(' 0x4F2A9c1b7e3d5a6082f1b4c7d9e0a3b5c6d7C81E ')).toBe('public');
  expect(addressKind('mira.eth')).toBe('name');
  expect(addressKind('pay.mira.eth')).toBe('name');
  for (const bad of ['', '0x4f2a', '0zk1short', 'mira', 'mira.com', '0x' + 'g'.repeat(40)]) expect(addressKind(bad)).toBeNull();
});

test('a payment says what its receiver is', () => {
  expect(addressKindText[addressKind('mira.eth')!]).toBe('A name for a public address');
});

test('dollars give a token amount in integers on base units, rounded down, never worth more than the dollars', () => {
  // 6 decimals: the token's decimals are fewer than 8.
  expect(tokensFor('0.29', 1, 6)).toBe('0.29');
  expect(tokensFor('250', 1, 6)).toBe('250');
  expect(tokensFor('10', 3, 6)).toBe('3.333333');
  expect(tokensFor('1234.56', 0.9997, 6)).toBe('1234.930479');
  // 18 decimals: 8 at most.
  expect(tokensFor('100', 3412.5, 18)).toBe('0.02930402');
  expect(tokensFor('10', 3, 18)).toBe('3.33333333');
  expect(tokensFor('0.01', 3412.5, 18)).toBe('0.00000293');
  // A price that JavaScript writes with an exponent.
  expect(tokensFor('1', 2e-7, 18)).toBe('5000000');
  expect(tokensFor('1', 3e9, 18)).toBe('0');
  for (const [dollars, price, decimals] of [
    ['100', 3412.5, 18],
    ['0.01', 3412.5, 18],
    ['1234.56', 0.9997, 6],
    ['7', 3, 6],
    ['999999.99', 0.333, 18],
  ] as const) {
    const count = tokensFor(dollars, price, decimals);
    const places = Math.min(8, decimals);
    // Worth, in exact integers: the units of the count, times the price, is at most the dollars.
    const units = toUnits(count, places)!;
    const [p, ps] = [BigInt(String(price).replace('.', '')), String(price).split('.')[1]?.length ?? 0];
    const [d, ds] = [BigInt(dollars.replace('.', '')), dollars.split('.')[1]?.length ?? 0];
    expect(units * p * 10n ** BigInt(ds)).toBeLessThanOrEqual(d * 10n ** BigInt(places + ps));
    // And one unit more is worth more: the count is rounded down, not cut further.
    expect((units + 1n) * p * 10n ** BigInt(ds)).toBeGreaterThan(d * 10n ** BigInt(places + ps));
  }
});

test('each transaction says what the chain shows, and what it hides', () => {
  // A private payment to a private address is the only one that shows no party and no amount.
  expect(chainShowsSend('private', 'private')).toEqual({ shows: ['RAILGUN transaction'], hides: ['Sender', 'Receiver', 'Amount'] });
  expect(chainShowsSend('private', 'public')).toEqual({ shows: ['Receiver', 'Token', 'Amount'], hides: ['Sender'] });
  expect(chainShowsSend('private', 'name')).toEqual(chainShowsSend('private', 'public'));
  expect(chainShowsSend('public', 'private')).toEqual({ shows: ['Your address', 'Token', 'Amount'], hides: ['Receiver'] });
  expect(chainShowsSend('public', 'public')).toEqual({ shows: ['Your address', 'Receiver', 'Amount'], hides: [] });
  expect(chainShowsMove('private')).toEqual({ shows: ['Your address', 'Token', 'Amount'], hides: [], then: 'Private' });
  expect(chainShowsMove('public').hides).toEqual(['Private balance that paid']);
  // A private transaction whose network fee an address of the user's pays: the chain links that address.
  expect(chainShowsSend('private', 'private', 'Account 2').payer).toBe('Account 2');
  expect(chainShowsSend('private', 'public', 'Account 2').payer).toBe('Account 2');
  expect(chainShowsMove('public', 'Account 1').payer).toBe('Account 1');
  expect(chainShowsSwap('private', 'Account 1').payer).toBe('Account 1');
  // A public transaction is sent by the user's address: it has no other address to link.
  expect(chainShowsMove('private', 'Account 1')).toEqual(chainShowsMove('private'));
  expect(chainShowsSend('public', 'public', 'Account 1')).toEqual(chainShowsSend('public', 'public'));
  expect(chainShowsSwap('public', 'Account 1')).toEqual(chainShowsSwap('public'));
  expect(chainShowsSwap('private').hides).toEqual(['Who swapped']);
  expect(chainShowsSwap('public').hides).toEqual([]);
  // What came to the wallet. A make private that the wallet has no record of shows an address that is not known to be the user's.
  expect(chainShowsReceive('private')).toEqual(chainShowsSend('private', 'private'));
  expect(chainShowsReceive('shield').shows[0]).toBe('Address that made it private');
  expect(chainShowsReceive('shield').shows).not.toContain('Your address');
  expect(chainShowsReceive('public').shows).toContain('Your address');
});

test('a number on a screen: four significant digits, rounded the way that is never better than the truth', () => {
  const table: Array<[string, string, string, string]> = [
    ['32487924', '~32.48M', '~32.49M', '~32.49M'],
    ['36206', '36,206', '36,206', '36,206'],
    ['36206.427', '~36,206.42', '~36,206.43', '~36,206.43'],
    ['1860.5', '1,860.5', '1,860.5', '1,860.5'],
    ['10.5', '10.5', '10.5', '10.5'],
    ['20.000045921729', '~20', '~20', '~20.01'],
    ['341.256', '~341.25', '~341.26', '~341.26'],
    ['1.2463', '~1.246', '~1.246', '~1.247'],
    ['0.236912', '~0.2369', '~0.2369', '~0.237'],
    ['0.00012', '0.00012', '0.00012', '0.00012'],
    ['0.000024932', '~0.0₄2493', '~0.0₄2493', '~0.0₄2494'],
    ['0', '0', '0', '0'],
  ];
  for (const [value, down, nearest, up] of table) expect([rounded(value, 'down').text, rounded(value, 'nearest').text, rounded(value, 'up').text]).toEqual([down, nearest, up]);
  // A reader and a copy get the plain number; the hover gets all the digits.
  expect(rounded('0.000024932', 'down')).toEqual({ text: '~0.0₄2493', plain: '~0.00002493', exact: '0.000024932', approx: true });
  expect(rounded('32487924').exact).toBe('32,487,924');
  // No mark where the display is exact, also in millions.
  expect(rounded('32000000').text).toBe('32M');
  expect(rounded('1234567890').text).toBe('~1.23B');
  // Up across a border: the next unit, and fewer zeros.
  expect(rounded('999999.999', 'up').text).toBe('~1M');
  expect(rounded('999999999', 'up').text).toBe('~1B');
  expect(rounded('0.000099999', 'up').text).toBe('~0.0001');
  expect(rounded('9.99999', 'up').text).toBe('~10');
  // The same number with zeros at the end.
  expect(rounded('10.50').text).toBe('10.5');
});

test('the amount that the user signs: all the digits, with those after the rounded ones dim', () => {
  expect(exactParts('20.000045921729')).toEqual({ bright: '20', dim: '.000045921729' });
  expect(exactParts('1.2463456')).toEqual({ bright: '1.246', dim: '3456' });
  expect(exactParts('0.02930402')).toEqual({ bright: '0.0293', dim: '0402' });
  // A rest of one or two digits is not dim: it would look like a fault of the screen.
  expect(exactParts('1.2463')).toEqual({ bright: '1.2463', dim: '' });
  expect(exactParts('0.149877')).toEqual({ bright: '0.149877', dim: '' });
  expect(exactParts('36206.427')).toEqual({ bright: '36,206.427', dim: '' });
  expect(exactParts('0.000024932')).toEqual({ bright: '0.000024932', dim: '' });
  expect(exactParts('0.1')).toEqual({ bright: '0.1', dim: '' });
  expect(exactParts('100')).toEqual({ bright: '100', dim: '' });
  expect(exactParts('100.001')).toEqual({ bright: '100', dim: '.001' });
});

test('a network fee in dollars is rounded up to the cent', () => {
  expect(feeUsd('0.000123', 3412.5)).toBe('$0.42');
  expect(feeUsd('0.000001', 3412.5)).toBe('$0.01');
  expect(feeUsd('1', 3412.5)).toBe('$3,412.50');
  expect(feeUsd('0', 3412.5)).toBe('$0.00');
});
