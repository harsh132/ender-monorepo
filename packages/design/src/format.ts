/** How the two apps write money, amounts, addresses and times. English only for now. */

export const usd = (value: number): string => value.toLocaleString('en-US', { style: 'currency', currency: 'USD' });

/**
 * A token amount for a list: grouped, rounded to at most `places` decimals, with no trailing zeros.
 * Decimal text is formatted as text, not through a number.
 */
export const amount = (value: number | string, places = 4): string =>
  // `format` takes decimal text and keeps all its digits (Intl.NumberFormat v3). TypeScript's types know only numbers.
  new Intl.NumberFormat('en-US', { maximumFractionDigits: places }).format(value as number);

/** An amount where the user confirms it: the decimal text with all its digits, and groups in its whole part. */
export const exactAmount = (text: string): string => {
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

/**
 * How many times the wallet paid a receiver before. The wallet says this before a payment: an
 * address that was never paid can be a mistake, or one that only looks like a known one.
 */
export const paidText = (times: number): string => (times === 0 ? 'Never paid' : times === 1 ? 'Paid one time' : `Paid ${times} times`);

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
