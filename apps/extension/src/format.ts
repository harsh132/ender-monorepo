/** How the screens write money, amounts, addresses and times. English only for now. */

export const usd = (value: number): string => value.toLocaleString('en-US', { style: 'currency', currency: 'USD' });

/** A token amount: grouped, with at most `places` decimals and no trailing zeros. */
export const amount = (value: number, places = 4): string => value.toLocaleString('en-US', { maximumFractionDigits: places });

/** An address with its middle cut out. A name such as `mira.eth` stays whole. */
export const short = (address: string): string => {
  const head = address.startsWith('0zk') ? 7 : address.startsWith('0x') ? 6 : 0;
  return head && address.length > head + 5 ? `${address.slice(0, head)}…${address.slice(-4)}` : address;
};

const DAY = 86_400_000;
const midnight = (at: number): number => new Date(at).setHours(0, 0, 0, 0);

/** A time for a list: the hour today, then "Yesterday", the weekday in the last week, then the date. */
export const when = (at: number, now = Date.now()): string => {
  const days = Math.round((midnight(now) - midnight(at)) / DAY);
  if (days <= 0) return new Date(at).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
  if (days === 1) return 'Yesterday';
  if (days < 7) return new Date(at).toLocaleDateString('en-US', { weekday: 'long' });
  return new Date(at).toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' });
};
