/**
 * The core's pure parts of a public payment: "Max" of the native currency, and what a page gets of
 * a preview. No Chrome and no SDK service here, so that tests can prove them.
 */
import { fromUnits } from '@ender/design';
import { SendError, type SendPreview } from '@ender/sdk';

import type { SendReview } from '../wallet';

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

/** What the review shows of a preview: never the preview itself, which the core keeps. `nativeDecimals`: of the network's native currency, for the fee. */
export const reviewOf = (id: string, p: SendPreview, nativeDecimals: number): SendReview => ({
  id,
  to: p.to,
  amount: fromUnits(BigInt(p.amount), p.decimals),
  fee: fromUnits(BigInt(p.maxFee), nativeDecimals),
});
