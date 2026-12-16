// `bun test` in packages/sdk: where the money of a bridge is, asked for until it arrived or came back.
import { expect, test } from 'bun:test';

import { createArrivals, type Arrival, type SendState, type TxRecord } from '../src';

const DAY = 24 * 60 * 60 * 1000;
const row = (id: string, patch: Partial<TxRecord> = {}): TxRecord => ({ id, kind: 'public-swap', chainId: 42161, hash: `0x${id}`, status: 'confirmed', confirmedAt: Date.now(), toChainId: 1, ...patch }) as TxRecord;

test('each confirmed bridge is asked for until its end, which its row gets; a lock and no bridge ask nothing', async () => {
  let transactions: TxRecord[] = [];
  const listeners = new Set<() => void>();
  const show = (next: TxRecord[]) => ((transactions = next), listeners.forEach((l) => l()));
  const asked: string[] = [];
  const answers: Record<string, (Arrival | null | Error)[]> = { '0xa': [null, new Error('no answer'), { status: 'arrived', amount: '5' }], '0xb': [{ status: 'refunded' }], '0xf': [{ status: 'refunded' }] };
  let refunds = 0;
  createArrivals({
    send: {
      getState: () => ({ phase: 'ready', transactions, error: null }) as SendState,
      subscribe: (l) => (listeners.add(l), () => listeners.delete(l)),
      arrived: async (id, arrival) => show(transactions.map((t) => (t.id === id ? { ...t, arrival } : t))),
    },
    swaps: {
      arrival: async ({ hash }) => {
        asked.push(hash);
        const answer = answers[hash]!.shift()!;
        if (answer instanceof Error) throw answer;
        return answer;
      },
    },
    refunded: () => (refunds += 1),
    pollMs: 5,
  });
  // Not a bridge, not in a block, an approve before one, one that ended, and one from too long ago.
  show([row('c', { toChainId: undefined }), row('d', { status: 'pending' }), row('e', { kind: 'approve' }), row('1', { arrival: { status: 'failed' } }), row('2', { confirmedAt: Date.now() - 2 * DAY })]);
  await Bun.sleep(40);
  expect(asked).toEqual([]);

  show([row('a'), row('b', { kind: 'swap' }), row('f')]);
  await Bun.sleep(150);
  expect(asked).toEqual(['0xa', '0xb', '0xf', '0xa', '0xa']);
  expect(transactions.map((t) => t.arrival)).toEqual([{ status: 'arrived', amount: '5' }, { status: 'refunded' }, { status: 'refunded' }]);
  // Only a private one comes back to a one-time address.
  expect(refunds).toBe(1);

  // A lock before the next question: nothing is asked.
  show([row('g')]);
  show([]);
  await Bun.sleep(40);
  expect(asked.length).toBe(5);
});
