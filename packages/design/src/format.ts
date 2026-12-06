/** How the two apps write money, amounts, addresses and times. English only for now. */

/** An amount where the user confirms it: the decimal text with all its digits, and groups in its whole part. */
const exactAmount = (text: string): string => {
  const [whole = '0', digits] = text.split('.');
  return `${whole.replace(/\B(?=(\d{3})+$)/g, ',')}${digits ? `.${digits}` : ''}`;
};

/**
 * An address with its middle cut out. A name such as `mira.eth` stays whole. `tight`: four
 * characters at each end, for a narrow place such as the name below a small picture.
 */
export const short = (address: string, tight = false): string => {
  const head = address.startsWith('0zk') ? 7 : address.startsWith('0x') ? 6 : 0;
  return head && address.length > head + 5 ? `${address.slice(0, tight ? 4 : head)}…${address.slice(-4)}` : address;
};

const DAY = 86_400_000;
const midnight = (at: number): number => new Date(at).setHours(0, 0, 0, 0);

/** The hour of a time, from `00:00` to `23:59`. */
export const clock = (at: number): string => new Date(at).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** The day of a time, for the head of a group in a list: "Today", "Yesterday", the weekday in the last week, then the date. */
export const day = (at: number, now = Date.now()): string => {
  const days = Math.round((midnight(now) - midnight(at)) / DAY);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return new Date(at).toLocaleDateString('en-US', { weekday: 'long' });
  return new Date(at).toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' });
};

/** A time for a list without groups: the hour today, then the day. */
export const when = (at: number, now = Date.now()): string => (midnight(at) >= midnight(now) ? clock(at) : day(at, now));

/**
 * A typed amount as decimal text: digits with at most one point, more than zero. The text has no
 * group commas, no zeros at the start of its whole part and none at the end of its decimals, so
 * that it is the same text for the same amount. Null for anything else. A token's limit on the
 * decimals is `toUnits`'s.
 *
 * A comma is correct only between groups of three digits, as in `1,540.25`. Much of the world
 * writes a half as `0,5`: to drop that comma would make the amount ten times larger.
 */
export const parseAmount = (text: string): string | null => {
  const typed = text.trim();
  if (!/^((\d+|[1-9]\d{0,2}(,\d{3})+)(\.\d*)?|\.\d+)$/.test(typed)) return null;
  const [whole = '', digits = ''] = typed.replace(/,/g, '').split('.');
  const w = whole.replace(/^0+/, '') || '0';
  const d = digits.replace(/0+$/, '');
  if (w === '0' && d === '') return null;
  return d ? `${w}.${d}` : w;
};

/**
 * Decimal text in whole tokens as base units: "1.5" of a token with 6 decimals is 1500000. Null for
 * text that is not plain decimal text, and for more decimals than the token has: such an amount is
 * not one that the token can hold.
 */
export const toUnits = (text: string, decimals: number): bigint | null => {
  const m = /^(\d+)(?:\.(\d*?)0*)?$/.exec(text);
  if (!m) return null;
  const digits = m[2] ?? '';
  return digits.length > decimals ? null : BigInt(`${m[1]}${digits.padEnd(decimals, '0')}`);
};

/** Base units as decimal text in whole tokens, with no zeros at the end of the decimals: the reverse of `toUnits`. */
export const fromUnits = (units: bigint, decimals: number): string => {
  const text = units.toString().padStart(decimals + 1, '0');
  const cut = text.length - decimals;
  const digits = text.slice(cut).replace(/0+$/, '');
  return digits ? `${text.slice(0, cut)}.${digits}` : text.slice(0, cut);
};

/** The exact sum of amounts of decimal text, also of tokens with different decimals (one asset on two networks). */
export const sumAmounts = (texts: string[]): string => {
  const decimals = Math.max(0, ...texts.map((t) => t.split('.')[1]?.length ?? 0));
  return fromUnits(
    texts.reduce((sum, t) => sum + (toUnits(t, decimals) ?? 0n), 0n),
    decimals,
  );
};

export type AddressKind = 'private' | 'public' | 'name';

/**
 * What a typed receiver looks like: a private address (`0zk…`), a public address, or a name. A
 * check of the form only: the wallet's core checks the address itself before it sends.
 */
export const addressKind = (text: string): AddressKind | null => {
  const typed = text.trim();
  if (/^0zk1[0-9a-z]{100,}$/.test(typed)) return 'private';
  if (/^0x[0-9a-fA-F]{40}$/.test(typed)) return 'public';
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)*\.eth$/i.test(typed)) return 'name';
  return null;
};

/** What a receiver is, in the words of a form and of the search. */
export const addressKindText: Record<AddressKind, string> = { private: 'A private address', public: 'A public address', name: 'A name for a public address' };

/** A number or decimal text as an integer and a scale: "3412.5" is 34125 and 1. JavaScript writes a small number with an exponent. */
const decimalOf = (text: string): { units: bigint; scale: number } => {
  const m = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/.exec(text);
  if (!m) return { units: 0n, scale: 0 };
  const scale = (m[2]?.length ?? 0) - Number(m[3] ?? 0);
  const units = BigInt(`${m[1]}${m[2] ?? ''}`);
  return scale < 0 ? { units: units * 10n ** BigInt(-scale), scale: 0 } : { units, scale };
};

/**
 * The tokens for an amount of dollars (decimal text), as decimal text: in integers on base units,
 * rounded down, so never worth more than the dollars. At most 8 decimals, or the token's decimals if
 * it has fewer: the user confirms the amount with all its digits, so it must be one that a person
 * can read. The price is the number's shortest text: "3412.5" for 3412.5.
 */
export const tokensFor = (dollars: string, price: number, decimals: number): string => {
  const places = Math.min(8, decimals);
  const d = decimalOf(dollars);
  const p = decimalOf(String(price));
  if (p.units === 0n) return '0';
  return fromUnits((d.units * 10n ** BigInt(places + p.scale)) / (p.units * 10n ** BigInt(d.scale)), places);
};

/**
 * Which way a number is rounded. A rounded number is never better for the user than the truth:
 * `down` for what the user has or gets, and for "at least"; `up` for what the user pays, "at most"
 * and a fee; `nearest` for a rate or a price.
 */
export type Round = 'down' | 'nearest' | 'up';

/** Units at `scale` decimals, rounded to `places` decimals (it can be below 0: tens, thousands). */
const roundTo = (units: bigint, scale: number, places: number, round: Round): bigint => {
  if (places >= scale) return units * 10n ** BigInt(places - scale);
  const step = 10n ** BigInt(scale - places);
  const [q, r] = [units / step, units % step];
  return r === 0n || round === 'down' || (round === 'nearest' && 2n * r < step) ? q : q + 1n;
};

const groups = (whole: string): string => whole.replace(/\B(?=(\d{3})+$)/g, ',');
const SUBSCRIPT = '₀₁₂₃₄₅₆₇₈₉';

/**
 * A number as a screen shows it, from decimal text. `text`: what the eye sees; `plain`: the same
 * number without subscript zeros, for a screen reader and a copy; `exact`: all the digits, for the
 * hover. `approx`: the display lost digits, and `text` and `plain` start with `~`.
 *
 * Four significant digits, but below 1,000,000 never fewer than two decimals where the value has
 * them. No zeros at the end. From 1,000,000: two decimals with M, B or T. Where the whole part is 0
 * and four or more zeros follow the point, they are a subscript count: `0.0₄2493`.
 */
export const rounded = (value: string, round: Round = 'nearest'): { text: string; plain: string; exact: string; approx: boolean } => {
  const { units, scale } = decimalOf(value);
  const exact = fromUnits(units, scale);
  const whole = units / 10n ** BigInt(scale);
  /** In millions, billions or trillions: the first unit that leaves less than 1,000 of it. */
  const big = (u: bigint, s: number, lost: boolean) => {
    for (const [power, unit] of [
      [6, 'M'],
      [9, 'B'],
      [12, 'T'],
    ] as const) {
      const q = roundTo(u, s, 2 - power, round);
      if (q >= 100_000n && unit !== 'T') continue;
      const approx = lost || q * 10n ** BigInt(power - 2 + s) !== u;
      const [w, d] = fromUnits(q, 2).split('.');
      const text = `${approx ? '~' : ''}${groups(w ?? '0')}${d ? `.${d}` : ''}${unit}`;
      return { text, plain: text, exact: exactAmount(exact), approx };
    }
    throw new Error('unreachable');
  };
  if (whole >= 1_000_000n) return big(units, scale, false);
  const zeros = whole > 0n ? 0 : (/^0\.(0*)/.exec(exact)?.[1]?.length ?? 0);
  const places = whole > 0n ? Math.max(2, 4 - whole.toString().length) : zeros + 4;
  const q = roundTo(units, scale, places, round);
  const shown = fromUnits(q, places);
  const approx = shown !== exact;
  // Rounded up to 1,000,000: it is in millions now.
  if (q / 10n ** BigInt(places) >= 1_000_000n) return big(q, places, approx);
  const mark = approx ? '~' : '';
  const [w = '0', d] = shown.split('.');
  const plain = `${mark}${groups(w)}${d ? `.${d}` : ''}`;
  const z = w === '0' && d ? (/^0*/.exec(d)?.[0].length ?? 0) : 0;
  const text = z >= 4 ? `${mark}0.0${[...String(z)].map((c) => SUBSCRIPT[Number(c)]).join('')}${d!.slice(z)}` : plain;
  return { text, plain, exact: exactAmount(exact), approx };
};

/**
 * The amount that the user signs, with all its digits, in two parts: the digits that `rounded`
 * would show (`bright`), and the rest (`dim`). `20.000045921729` is "20" and ".000045921729". A rest
 * of one or two digits is not dim: `0.149877` is all bright.
 */
export const exactParts = (value: string): { bright: string; dim: string } => {
  const { units, scale } = decimalOf(value);
  const all = exactAmount(fromUnits(units, scale));
  const point = all.indexOf('.');
  if (point < 0) return { bright: all, dim: '' };
  const whole = all.slice(0, point).replace(/,/g, '');
  const keep = whole !== '0' ? Math.max(2, 4 - whole.length) : (/^0*/.exec(all.slice(point + 1))?.[0].length ?? 0) + 4;
  const bright = all.slice(0, point + 1 + keep).replace(/\.?0+$/, '');
  const dim = all.slice(bright.length);
  // One or two dim digits at the end look like a fault of the screen: only a longer rest is dim.
  return dim.replace('.', '').length < 3 ? { bright: all, dim: '' } : { bright, dim };
};

/** A network fee in dollars: the fee (decimal text in the native currency) at `price`, rounded up to the cent. */
export const feeUsd = (fee: string, price: number): string => {
  const f = decimalOf(fee);
  const p = decimalOf(String(price));
  const cents = roundTo(f.units * p.units, f.scale + p.scale, 2, 'up').toString().padStart(3, '0');
  return `$${groups(cents.slice(0, -2))}.${cents.slice(-2)}`;
};

/**
 * Dollars as a screen shows them. Each dollar value is an estimate from a price, so it has no `~`.
 * Below 1,000,000: two decimals and groups. From 1,000,000: two decimals with M, B or T
 * (`$32.49M`). Above 0 and below one cent: `<$0.01`. `round`: down for what the user has, up for
 * a fee, else to the nearest. `whole`: all the digits to the cent, for the hover of a large value.
 */
export const usd = (value: number, round: Round = 'nearest', whole = false): string => {
  if (value < 0) return `-${usd(-value, round === 'down' ? 'up' : round === 'up' ? 'down' : round, whole)}`;
  if (value > 0 && value < 0.01) return '<$0.01';
  // In cents, as an integer. The small margin takes away a float's error: 0.29 × 100 is 28.999…,
  // and 0.15 × 3412.5 × 100 is a hair below its half cent.
  const scaled = value * 100;
  const cents = BigInt(round === 'down' ? Math.floor(scaled + 1e-6) : round === 'up' ? Math.ceil(scaled - 1e-6) : Math.round(scaled + 1e-6));
  const text = (units: bigint, unit = ''): string => `$${groups((units / 100n).toString())}.${(units % 100n).toString().padStart(2, '0')}${unit}`;
  if (whole || cents < 100_000_000n) return text(cents);
  for (const [power, unit] of [
    [6, 'M'],
    [9, 'B'],
    [12, 'T'],
  ] as const) {
    // Hundredths of the unit: the cents are hundredths of a dollar already.
    const q = roundTo(cents, power, 0, round);
    if (q < 100_000n || unit === 'T') return text(q, unit);
  }
  throw new Error('unreachable');
};

/**
 * One amount of decimal text divided by another, as decimal text, rounded down at `places`
 * decimals: a rate, with no floating-point number. "0" when the divisor is 0.
 */
export const divide = (dividend: string, divisor: string, places = 36): string => {
  const a = decimalOf(dividend);
  const b = decimalOf(divisor);
  if (b.units === 0n) return '0';
  // (a.units / 10^a.scale) / (b.units / 10^b.scale), with `places` decimals.
  const shift = places + b.scale - a.scale;
  const q = shift >= 0 ? (a.units * 10n ** BigInt(shift)) / b.units : a.units / (b.units * 10n ** BigInt(-shift));
  return fromUnits(q, places);
};
