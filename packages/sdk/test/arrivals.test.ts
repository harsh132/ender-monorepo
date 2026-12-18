// `bun test` in packages/sdk: where the money of a bridge is, asked for until it arrived or came back.
import { expect, test } from 'bun:test';

import { createArrivals, type Arrival, type SendState, type TxRecord } from '../src';

const DAY = 24 * 60 * 60 * 1000;
const row = (id: string, patch: Partial<TxRecord> = {}): TxRecord => ({ id, kind: 'public-swap', chainId: 42161, hash: `0x${id}`, status: 'confirmed', confirmedAt: Date.now(), toChainId: 1, ...patch }) as TxRecord;

/** The service on a list of rows, and a bridge's service that `answer` scripts. */
const arrivalsOn = (answer: (hash: string) => Promise<Arrival | null>) => {
  let transactions: TxRecord[] = [];
  const listeners = new Set<() => void>();
  const show = (next: TxRecord[]) => ((transactions = next), listeners.forEach((l) => l()));
  const asked: string[] = [];
  const w = { show, asked, rows: () => transactions, refunds: 0 };
  createArrivals({
    send: {
      getState: () => ({ phase: 'ready', transactions, error: null }) as SendState,
      subscribe: (l) => (listeners.add(l), () => listeners.delete(l)),
      arrived: async (id, arrival) => show(transactions.map((t) => (t.id === id ? { ...t, arrival } : t))),
    },
    swaps: { arrival: ({ hash }) => (asked.push(hash), answer(hash)) },
    refunded: () => (w.refunds += 1),
    pollMs: 5,
  });
  return w;
};

test('each confirmed bridge is asked for until its end, which its row gets; a lock and no bridge ask nothing', async () => {
  const answers: Record<string, (Arrival | null | Error)[]> = { '0xa': [null, new Error('no answer'), { status: 'arrived', amount: '5' }], '0xb': [{ status: 'refunded' }], '0xf': [{ status: 'refunded' }] };
  const w = arrivalsOn(async (hash) => {
    const answer = answers[hash]!.shift()!;
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const { show, asked } = w;
  // Not a bridge, not in a block, an approve before one, one that ended, and one from too long ago.
  show([row('c', { toChainId: undefined }), row('d', { status: 'pending' }), row('e', { kind: 'approve' }), row('1', { arrival: { status: 'failed' } }), row('2', { confirmedAt: Date.now() - 2 * DAY })]);
  await Bun.sleep(40);
  expect(asked).toEqual([]);

  show([row('a'), row('b', { kind: 'swap' }), row('f')]);
  await Bun.sleep(150);
  expect(asked).toEqual(['0xa', '0xb', '0xf', '0xa', '0xa']);
  expect(w.rows().map((t) => t.arrival)).toEqual([{ status: 'arrived', amount: '5' }, { status: 'refunded' }, { status: 'refunded' }]);
  // Only a private one comes back to a one-time address.
  expect(w.refunds).toBe(1);

  // A lock before the next question: nothing is asked.
  show([row('g')]);
  show([]);
  await Bun.sleep(40);
  expect(asked.length).toBe(5);
});

test('a lock while the service answers: the next bridge is not asked for, until the unlock', async () => {
  let answer = (_: null) => {};
  const w = arrivalsOn(() => new Promise((ok) => (answer = ok)));
  const rows = [row('a'), row('b')];
  w.show(rows);
  await Bun.sleep(30);
  w.show([]);
  answer(null);
  await Bun.sleep(30);
  expect(w.asked).toEqual(['0xa']);
  w.show(rows);
  await Bun.sleep(30);
  answer(null);
  await Bun.sleep(5);
  expect(w.asked).toEqual(['0xa', '0xa', '0xb']);
});

test('a new bridge does not wait for the time of an old one, which is asked for seldom', async () => {
  const w = arrivalsOn(async () => null);
  const old = row('a', { confirmedAt: Date.now() - DAY / 2 });
  w.show([old]);
  await Bun.sleep(30);
  expect(w.asked).toEqual([]);
  w.show([old, row('b')]);
  await Bun.sleep(30);
  expect(w.asked).toContain('0xb');
  w.show([]);
});
