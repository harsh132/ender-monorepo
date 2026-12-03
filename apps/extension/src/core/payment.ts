/**
 * The core's pure parts of a transaction: "Max" of the native currency, what a page gets of a
 * preview, and what the screens show of the transaction that runs. No Chrome and no SDK service
 * here, so that tests can prove them.
 */
import { fromUnits } from '@ender/design';
import { SendError, type Account, type SendPreview, type TxRecord } from '@ender/sdk';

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

/**
 * Who pays the network fee of a private spend (make public, a payment from the private balance),
 * by the owner's rule: Ender's sponsor where it serves the network; else, for a make public to one of
 * the wallet's accounts, that account, as the chain shows it as the receiver anyway; else the first
 * account of the address book that is not archived. An account pays only with `fee` or more of the
 * native currency (`native`, by address). The address of a site is not in the book, so it never pays.
 * Null: no one can pay. A later step adds a RAILGUN broadcaster and a choice here.
 */
export const payerOf = ({
  sponsored,
  receiver,
  accounts,
  native,
  fee,
}: {
  sponsored: boolean;
  /** The 0x receiver of a make public, lower case; null for a private send. */
  receiver: string | null;
  accounts: Pick<Account, 'index' | 'address' | 'archived'>[];
  native: Record<string, bigint>;
  fee: bigint;
}): 'sponsor' | number | null => {
  if (sponsored) return 'sponsor';
  const can = (a: Pick<Account, 'address'>): boolean => (native[a.address.toLowerCase()] ?? 0n) >= fee;
  const own = accounts.find((a) => a.address.toLowerCase() === receiver);
  if (own && can(own)) return own.index;
  return [...accounts].sort((a, b) => a.index - b.index).find((a) => !a.archived && can(a))?.index ?? null;
};

/**
 * The accounts that `payerOf` can choose, and of them the one with the most of the native currency:
 * the estimate's payer. The gas of a spend does not depend on who pays it, so one estimate gives the
 * most fee for each of them. Null: none has any.
 */
export const candidatesOf = (accounts: Pick<Account, 'index' | 'address' | 'archived'>[], receiver: string | null) =>
  accounts.filter((a) => !a.archived || a.address.toLowerCase() === receiver);
export const richest = (accounts: Pick<Account, 'index' | 'address'>[], native: Record<string, bigint>): number | null => {
  const best = accounts.reduce<Pick<Account, 'index' | 'address'> | null>((b, a) => ((native[a.address.toLowerCase()] ?? 0n) > (b ? (native[b.address.toLowerCase()] ?? 0n) : 0n) ? a : b), null);
  return best?.index ?? null;
};

/**
 * "Max" of a spend: the whole spendable balance of the token, in base units. A make public to the
 * native currency that the sponsor sends goes through RAILGUN's relay contract, with a fee note of
 * 1 wei of the wrapped token to the wallet itself beside the amount (the SDK's rule): it is 1 wei less.
 */
export const maxSpend = (spendable: bigint, sponsoredUnwrap: boolean): bigint => {
  const amount = spendable - (sponsoredUnwrap ? 1n : 0n);
  if (amount <= 0n) throw new SendError('There is nothing to spend in the private balance.', 'insufficient-funds');
  return amount;
};

/**
 * The end of a transaction's start, from what `send` or `spend.send` gave. `hash`: the network has
 * it, or may have it (no RPC answered the broadcast, and the record stays: the transaction waits).
 * `unclear`: Ender's sponsor gave no clear answer, so the spend may still arrive, with no hash to
 * watch. Every other error says that nothing was sent.
 */
export const outcomeOf = (e: unknown): { hash: string | null; error: string | null; unclear: boolean } => {
  if (e instanceof SendError && e.hash) return { hash: e.hash, error: null, unclear: false };
  const error = e instanceof Error ? e.message : String(e);
  // The SDK's words for each answer of the sponsor after which the spend can still arrive (`relay` in its `spend.ts`).
  return { hash: null, error, unclear: e instanceof SendError && /may still arrive/i.test(error) };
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
  fee: p.from === 'sponsor' ? null : fromUnits(BigInt(p.maxFee), nativeDecimals),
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
  /** `proving`: a private spend's proof, on this device, with its `progress` from 0 to 1. */
  phase: 'idle' | 'proving' | 'sending' | 'sent' | 'failed';
  progress: number | null;
  error: string | null;
  /** A failure after which the spend can still arrive (`outcomeOf`). */
  unclear: boolean;
  hash: string | null;
};
export const IDLE: Running = { draft: null, approve: null, phase: 'idle', progress: null, error: null, unclear: false, hash: null };

/** A make public to one of the wallet's own public addresses (`own`): the activity and the screens show it as a move, not as a payment. */
export const ownReceiver = (p: Pick<SendPreview, 'kind' | 'to'>, own: string[]): boolean => p.kind === 'unshield' && own.some((a) => a.toLowerCase() === p.to.toLowerCase());

/**
 * What the screens show of a transaction, from the core's own preview: never from an object that a
 * page gives. `own`: the wallet's public addresses (its accounts and the addresses of its sites).
 */
export const runningOf = ({ preview: p, amount }: Kept, own: string[] = []): Pick<Running, 'draft' | 'approve'> => {
  const place = { token: p.token, network: p.network, address: p.fromAddress ?? '' };
  const count = fromUnits(BigInt(p.amount), p.decimals);
  if (p.kind === 'send') return { draft: { kind: 'send', from: 'public', to: p.to, amount: count, ...place }, approve: null };
  if (ownReceiver(p, own)) return { draft: { kind: 'move', to: 'public', amount: count, token: p.token, network: p.network, address: p.to.toLowerCase() }, approve: null };
  if (p.kind === 'unshield' || p.kind === 'transfer') return { draft: { kind: 'send', from: 'private', to: p.to, amount: count, token: p.token, network: p.network, address: '' }, approve: null };
  if (p.kind !== 'approve' && p.kind !== 'shield') throw new Error(`The wallet does not send a transaction of the kind ${p.kind} yet.`);
  return { draft: { kind: 'move', to: 'private', amount, ...place }, approve: p.kind === 'approve' ? fromUnits(BigInt(p.amount), p.decimals) : null };
};

/** A result that has been seen can go: a transaction that failed, or one that a block has. One that runs stays. */
export const clearable = (r: Running, records: TxRecord[]): boolean => {
  if (r.phase === 'failed') return true;
  const record = r.phase === 'sent' ? records.find((t) => t.hash === r.hash) : undefined;
  return !!record && record.status !== 'pending';
};
