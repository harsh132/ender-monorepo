/**
 * What the public chain shows of a transaction. The wallet says this before the user confirms: it
 * is the reason for the two balances.
 */
import type { AddressKind } from './format';

/** The two balances of the wallet. */
export type Side = 'private' | 'public';

/**
 * A private transaction whose network fee one of the user's public addresses pays (`payer`, its
 * name): that address sends it, so the chain links it to the transaction.
 */
const linked = (text: string, payer?: string): string => (payer ? `${text} It also shows that ${payer} paid the network fee: the chain links that address to this transaction.` : text);

/** A payment. A name stands for a public address. `payer`: the address that pays the network fee of a private payment, when no sponsor pays it. */
export const chainShowsSend = (from: Side, to: AddressKind, payer?: string): string => {
  if (from === 'private') {
    return linked(to === 'private' ? 'A RAILGUN transaction. Not the sender, the receiver or the amount.' : 'The receiver, the token and the amount. Not who sent it.', payer);
  }
  return to === 'private' ? 'Your address, the token and the amount. Not who receives it.' : 'Your address, the receiver and the amount.';
};

/** A move of the user's own funds into the other balance. `payer`: as for a payment, for a make public. */
export const chainShowsMove = (to: Side, payer?: string): string =>
  to === 'private'
    ? 'Your address, the token and the amount. After that, the funds are private.'
    : linked('The address that receives, the token and the amount. Not the private balance that paid.', payer);

/** A swap. `payer`: the address that pays the network fee of a private swap, when no sponsor pays it. */
export const chainShowsSwap = (side: Side, payer?: string): string =>
  side === 'private' ? linked('A swap by RAILGUN, the tokens and the amounts. Not who swapped.', payer) : 'Your address, the swap, the tokens and the amounts.';
