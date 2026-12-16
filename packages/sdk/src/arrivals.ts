import type { SendService, TxRecord } from './send';
import type { SwapRouter } from './swap-router';

/** The first answer is asked for after this time, and the next ones less and less often. */
const POLL_MS = 15_000;

/** A bridge whose end is not known after this time is not asked for any more: an unfilled one comes back in some hours. */
const GIVE_UP_MS = 24 * 60 * 60 * 1000;

/**
 * Asks the bridge's service where the money of each bridge is, from the block that has its
 * transaction until it arrived or came back, and writes that in its row. Only what the rows show
 * comes from here: no payment depends on it. After a lock there are no rows, so it asks nothing; the
 * next unlock goes on.
 *
 * `refunded`: a private bridge's money came back to its one-time address.
 */
export const createArrivals = ({
  send,
  swaps,
  refunded,
  pollMs = POLL_MS,
}: {
  send: Pick<SendService, 'getState' | 'subscribe' | 'arrived'>;
  swaps: Pick<SwapRouter, 'arrival'>;
  refunded: () => void;
  pollMs?: number;
}): void => {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const age = (t: TxRecord): number => Date.now() - (t.confirmedAt ?? 0);
  const onWay = (): TxRecord[] =>
    send.getState().transactions.filter((t) => (t.kind === 'swap' || t.kind === 'public-swap') && t.status === 'confirmed' && t.toChainId !== undefined && t.hash && !t.arrival && age(t) < GIVE_UP_MS);

  const ask = async (): Promise<void> => {
    for (const t of onWay()) {
      const arrival = await swaps.arrival({ chainId: t.chainId, toChainId: t.toChainId!, hash: t.hash! }).catch(() => null);
      if (!arrival) continue;
      await send.arrived(t.id, arrival).catch(() => {});
      if (arrival.status === 'refunded' && t.kind === 'swap') refunded();
    }
  };
  const plan = (): void => {
    const rows = onWay();
    if (timer || !rows.length) return;
    // One bridge takes seconds, or hours when no one fills it: ask at each twentieth of its age.
    timer = setTimeout(() => void ask().finally(() => ((timer = null), plan())), Math.max(pollMs, Math.min(...rows.map(age)) / 20));
  };
  send.subscribe(plan);
};
