/** How the two apps write money, amounts, addresses and times. English only for now. */

export const usd = (value: number): string => value.toLocaleString('en-US', { style: 'currency', currency: 'USD' });

/**
 * A token amount: grouped, with at most `places` decimals and no trailing zeros. Lists round to
 * four places. Where the user confirms an amount, `places` is 18: the amount with all its digits.
 */
export const amount = (value: number, places = 4): string => value.toLocaleString('en-US', { maximumFractionDigits: places });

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
 * A typed amount as a number: digits with at most one point and at most 18 decimals (no token has
 * a smaller unit), and more than zero. Null for anything else.
 *
 * A comma is correct only between groups of three digits, as in `1,540.25`. Much of the world
 * writes a half as `0,5`: to drop that comma would make the amount ten times larger.
 */
export const parseAmount = (text: string): number | null => {
  const typed = text.trim();
  if (!/^((\d+|[1-9]\d{0,2}(,\d{3})+)(\.\d{0,18})?|\.\d{1,18})$/.test(typed)) return null;
  const value = Number(typed.replace(/,/g, ''));
  return value > 0 && Number.isFinite(value) ? value : null;
};

/**
 * A number as text that `parseAmount` reads back, and never above the number, so that "use all" of
 * a balance is not more than the balance.
 *
 * JavaScript's own text of a number reads back as the same number. It has an exponent below one
 * millionth: then `toFixed` writes the number's own digits, and cutting them, with no arithmetic
 * and no rounding, cannot go above the number.
 */
export const plainAmount = (value: number): string => {
  const text = String(value);
  if (/^\d+(\.\d{1,18})?$/.test(text)) return text;
  // 18 decimals: what `parseAmount` reads, and the smallest unit that a balance can hold.
  const [whole, digits = ''] = value.toFixed(40).split('.');
  return `${whole}.${digits.slice(0, 18)}`.replace(/\.?0+$/, '');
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

/**
 * The tokens for an amount of dollars: to 8 decimals, and never worth more than the dollars. The
 * user confirms the amount with all its digits, so it must be a number that a person can read.
 */
export const tokensFor = (dollars: number, price: number): number => Math.floor((dollars / price) * 1e8 + 1e-6) / 1e8;
