/**
 * What the public chain shows of a transaction. The wallet says this before the user confirms: it
 * is the reason for the two balances.
 */
import type { AddressKind } from './format';

/** The two balances of the wallet. */
export type Side = 'private' | 'public';

/** A payment. A name stands for a public address. */
export const chainShowsSend = (from: Side, to: AddressKind): string => {
  if (from === 'private') {
    return to === 'private'
      ? 'A RAILGUN transaction. Not the sender, the receiver or the amount.'
      : 'The receiver, the token and the amount. Not who sent it.';
  }
  return to === 'private' ? 'Your address, the token and the amount. Not who receives it.' : 'Your address, the receiver and the amount.';
};

/** A move of the user's own funds into the other balance. */
export const chainShowsMove = (to: Side): string =>
  to === 'private' ? 'Your address, the token and the amount. After that, the funds are private.' : 'The address that receives, the token and the amount. Not the private balance that paid.';

export const chainShowsSwap = (side: Side): string => (side === 'private' ? 'A swap by RAILGUN. Not who swapped.' : 'A swap by your address.');
