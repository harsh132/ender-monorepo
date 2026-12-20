/**
 * The core's pure parts of a transaction: what a page gets of a preview, and what the screens show
 * of the transaction that runs. No Chrome and no SDK service
 * here, so that tests can prove them.
 */
import { fromUnits } from '@ender/design';
import { PERMIT2, SendError, mayStillArrive, type PayPreview, type SendPreview, type TxRecord } from '@ender/sdk';
import { CONTRACTS } from '@ender/swap';

import type { Place, Review, Transfer } from '../wallet';

/**
 * The end of a transaction's start, from what `send` or `spend.send` gave. `hash`: the network has
 * it, or may have it (no RPC answered the broadcast, and the record stays: the transaction waits).
 * `unclear`: Ender's sponsor gave no clear answer, so the spend may still arrive, with no hash to
 * watch. Every other error says that nothing was sent.
 */
export const outcomeOf = (e: unknown): { hash: string | null; error: string | null; unclear: boolean } => {
  if (e instanceof SendError && e.hash) return { hash: e.hash, error: null, unclear: false };
  const error = e instanceof Error ? e.message : String(e);
  return { hash: null, error, unclear: mayStillArrive(e) };
};

/** Who an approve before a public swap lets move the token: a swap service, or Permit2 and then Uniswap's router in it. */
const spenderOf = (to: string): string =>
  to.toLowerCase() === PERMIT2 ? 'Permit2' : (Object.entries(CONTRACTS).find(([, contract]) => contract === to.toLowerCase())?.[0] ?? "Uniswap's router");

/** A swap's quote: in the preview of a private swap's spend, or of a public swap. */
const swapOf = (p: SendPreview) => (p.kind === 'swap' ? p.spend?.swap : p.kind === 'public-swap' ? p.swap : undefined);

/** Display-only amounts. An approval step may have no swap quote yet. */
export const swapReviewOf = (p: SendPreview & Partial<PayPreview>): Review['swap'] => {
  const swap = swapOf(p);
  if (!swap) return undefined;
  return {
    token: swap.buy,
    service: swap.service,
    quote: fromUnits(BigInt(swap.quote), swap.buyDecimals),
    least: fromUnits(BigInt(swap.minOut), swap.buyDecimals),
    backFee: p.backFee ?? null,
    arrives: fromUnits(BigInt(p.arrives?.least ?? swap.minOut), swap.buyDecimals),
  };
};

/**
 * What the review shows of a preview: never the preview itself, which the core keeps. The SDK's
 * `pay.preview` gives the rest of the payment with it; an NFT's send is one transaction and has no
 * more. `nativeDecimals`: of the network's native currency, for the fee.
 */
export const reviewOf = (id: string, p: SendPreview & Partial<PayPreview>, nativeDecimals: number): Review => {
  const swap = swapReviewOf(p);
  return {
    id,
    kind: (p.kind === 'public-swap' ? 'swap' : p.kind) as Review['kind'],
    to: p.to,
    from: p.fromAddress,
    amount: fromUnits(BigInt(p.amount), p.decimals),
    fee: p.from === 'sponsor' ? null : fromUnits(BigInt(p.maxFee), nativeDecimals),
    railgunFee: p.railgunFee === null ? null : fromUnits(BigInt(p.railgunFee), p.decimals),
    left: p.left ?? 1,
    ...(p.kind === 'approve' && p.buy !== undefined && { spender: spenderOf(p.to) }),
    ...(swap && { swap }),
  };
};

/** What the core keeps of a review: its preview, and the amount of the move that an approve is for (an approve's own amount is its allowance). */
export type Kept = { preview: SendPreview; amount: string };

/**
 * The transaction that runs, or the last one: the core's, so that each page shows it, also a page
 * that opens later. `sent`: the network has it; the SDK's record (`recordOf`) then gives `pending`,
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
  /** The ID of its record, which stays when a private spend's hash changes (another copy of it went through). */
  id: string | null;
};
export const IDLE: Running = { draft: null, approve: null, phase: 'idle', progress: null, error: null, unclear: false, hash: null, id: null };

/** The record of a transaction that the network has: by its ID, or by its hash when the history did not have it at the send. */
export const recordOf = <T extends { id: string; hash: string | null }>(r: Pick<Running, 'id' | 'hash'>, records: T[]): T | undefined =>
  records.find((t) => (r.id ? t.id === r.id : t.hash === r.hash));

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
  // An NFT: `token` is its contract, `symbol` what the SDK calls it (its collection, or its name).
  if (p.kind === 'nft') return { draft: { kind: 'nft', to: p.to, contract: p.token ?? '', tokenId: p.tokenId ?? '', amount: count, name: p.symbol, network: p.network, address: place.address }, approve: null };
  if (ownReceiver(p, own)) return { draft: { kind: 'move', to: 'public', amount: count, token: p.token, network: p.network, address: p.to.toLowerCase() }, approve: null };
  if (p.kind === 'unshield' || p.kind === 'transfer') return { draft: { kind: 'send', from: 'private', to: p.to, amount: count, token: p.token, network: p.network, address: '' }, approve: null };
  const swap = swapOf(p);
  if (swap) return { draft: { kind: 'swap', side: p.kind === 'swap' ? 'private' : 'public', from: p.token, to: swap.buy, amount: count, network: p.network, address: p.kind === 'swap' ? '' : (p.fromAddress ?? '') }, approve: null };
  // An approve before a public swap has what the swap buys. One before a make private buys nothing.
  if (p.kind === 'approve' && p.buy !== undefined) return { draft: { kind: 'swap', side: 'public', from: p.token, to: p.buy, amount, network: p.network, address: place.address }, approve: count };
  if (p.kind !== 'approve' && p.kind !== 'shield') throw new Error(`The wallet does not send a transaction of the kind ${p.kind} yet.`);
  return { draft: { kind: 'move', to: 'private', amount, ...place }, approve: p.kind === 'approve' ? fromUnits(BigInt(p.amount), p.decimals) : null };
};

/** A result that has been seen can go: a transaction that failed, or one that a block has. One that runs stays. */
export const clearable = (r: Running, records: TxRecord[]): boolean => {
  if (r.phase === 'failed') return true;
  const record = r.phase === 'sent' ? recordOf(r, records) : undefined;
  return !!record && record.status !== 'pending';
};
