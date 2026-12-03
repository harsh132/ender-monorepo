/**
 * The core's pure parts of a transaction: "Max" of the native currency, what a page gets of a
 * preview, and what the screens show of the transaction that runs. No Chrome and no SDK service
 * here, so that tests can prove them.
 */
import { fromUnits } from '@ender/design';
import { SendError, type SendPreview, type TxRecord } from '@ender/sdk';

import type { Place, Review, Transfer } from '../wallet';

/**
 * "Max" of the native currency from a public address. The fee comes out of the same balance, so the
 * amount is the balance less the most that the fee can be, with the gas and the fees of `first` (a
 * preview of the same payment). The chain takes only the fee that the transaction uses: the rest of
 * the most fee stays at the address.
 */
export const maxPreview = (first: SendPreview, balance: bigint): SendPreview => {
  if (first.token !== null) throw new Error('"Max" with a fee is for the native currency only.');
  const amount = balance - BigInt(first.maxFee);
  if (amount <= 0n) throw new SendError(`There is not enough ${first.symbol} to pay the network fee.`, 'insufficient-funds');
  return { ...first, amount: amount.toString() };
};

/**
 * "Max" of a make private of the native currency. Its call holds the amount, so `second` is a new
 * preview of the balance less `first`'s most fee; it gets `first`'s gas and fees, and the amount and
 * the most fee are the whole balance. The gas of a shield does not change with its amount: `second`'s
 * own estimate must fit `first`'s gas limit.
 */
export const maxShield = (first: SendPreview, second: SendPreview, balance: bigint): SendPreview => {
  if (first.kind !== 'shield' || second.kind !== 'shield' || second.token !== null) throw new Error('"Max" with a fee is for the native currency only.');
  // Each gas limit is the estimate and 20%.
  if (BigInt(second.gasLimit) * 100n > BigInt(first.gasLimit) * 120n) throw new SendError('The network fee changed. Check the amount again.', 'network');
  if (BigInt(second.amount) + BigInt(first.maxFee) !== balance) throw new SendError('The balance changed. Check the amount again.', 'invalid');
  const { gasLimit, maxFeePerGas, maxPriorityFeePerGas, gasPrice, maxFee } = first;
  return { ...second, gasLimit, maxFeePerGas, maxPriorityFeePerGas, gasPrice, maxFee };
};

/**
 * The first preview of "Max" of a make private, with 10% more gas limit, and its most fee with it.
 * The second preview checks the balance with its own estimate, which a larger amount makes a little
 * higher (more bytes that are not zero): without this room, it can find the balance too small.
 */
export const roomFor = (first: SendPreview): SendPreview => {
  const gasLimit = (BigInt(first.gasLimit) * 110n) / 100n;
  return { ...first, gasLimit: gasLimit.toString(), maxFee: (gasLimit * BigInt(first.maxFeePerGas ?? first.gasPrice!)).toString() };
};

/** The transactions of a make private that are left: a reset of the allowance to 0, an approve of the amount, the shield. */
const leftOf = (p: SendPreview): number => (p.kind !== 'approve' ? 1 : p.amount === '0' ? 3 : 2);

/** What the review shows of a preview: never the preview itself, which the core keeps. `nativeDecimals`: of the network's native currency, for the fee. */
export const reviewOf = (id: string, p: SendPreview, nativeDecimals: number): Review => ({
  id,
  kind: p.kind as Review['kind'],
  to: p.to,
  from: p.fromAddress,
  amount: fromUnits(BigInt(p.amount), p.decimals),
  fee: fromUnits(BigInt(p.maxFee), nativeDecimals),
  railgunFee: p.railgunFee === null ? null : fromUnits(BigInt(p.railgunFee), p.decimals),
  left: leftOf(p),
});

/** What the core keeps of a review: its preview, and the amount of the move that an approve is for (an approve's own amount is its allowance). */
export type Kept = { preview: SendPreview; amount: string };

/**
 * The transaction that runs, or the last one: the core's, so that each page shows it, also a page
 * that opens later. `sent`: the network has it; the SDK's record by `hash` then gives `pending`,
 * `done` or `failed`.
 */
export type Running = {
  draft: (Transfer & Required<Place>) | null;
  /** An approve before a make private: the allowance, in whole tokens. */
  approve: string | null;
  phase: 'idle' | 'sending' | 'sent' | 'failed';
  error: string | null;
  hash: string | null;
};
export const IDLE: Running = { draft: null, approve: null, phase: 'idle', error: null, hash: null };

/** What the screens show of a transaction, from the core's own preview: never from an object that a page gives. */
export const runningOf = ({ preview: p, amount }: Kept): Pick<Running, 'draft' | 'approve'> => {
  const place = { token: p.token, network: p.network, address: p.fromAddress ?? '' };
  if (p.kind === 'send') return { draft: { kind: 'send', from: 'public', to: p.to, amount: fromUnits(BigInt(p.amount), p.decimals), ...place }, approve: null };
  if (p.kind !== 'approve' && p.kind !== 'shield') throw new Error(`The wallet does not send a transaction of the kind ${p.kind} yet.`);
  return { draft: { kind: 'move', to: 'private', amount, ...place }, approve: p.kind === 'approve' ? fromUnits(BigInt(p.amount), p.decimals) : null };
};

/** A result that has been seen can go: a transaction that failed, or one that a block has. One that runs stays. */
export const clearable = (r: Running, records: TxRecord[]): boolean => {
  if (r.phase === 'failed') return true;
  const record = r.phase === 'sent' ? records.find((t) => t.hash === r.hash) : undefined;
  return !!record && record.status !== 'pending';
};
