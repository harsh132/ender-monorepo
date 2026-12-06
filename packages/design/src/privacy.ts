/**
 * What the public chain shows of a transaction, and what it hides. The wallet says this before the
 * user confirms: it is the reason for the two balances. Facts as data, in short words: each app
 * draws them as lines, with the eye open for what the chain shows and shut for what it hides.
 */
import type { AddressKind } from './format';

/** The two balances of the wallet. */
export type Side = 'private' | 'public';

export type ChainFacts = {
  /** What anyone can read on the chain. */
  shows: string[];
  /** What the chain does not show. */
  hides: string[];
  /**
   * One of the user's public addresses (its name) pays the network fee of a private transaction:
   * that address sends it, so the chain links the address to the transaction.
   */
  payer?: string;
  /** What is true after it, such as "Private": the app draws it after the word "Then". */
  then?: string;
};

const facts = (shows: string[], hides: string[] = [], payer?: string): ChainFacts => (payer ? { shows, hides, payer } : { shows, hides });

/** A payment. A name stands for a public address. `payer`: the address that pays the network fee of a private payment, when no sponsor pays it. */
export const chainShowsSend = (from: Side, to: AddressKind, payer?: string): ChainFacts => {
  if (from === 'private') return to === 'private' ? facts(['RAILGUN transaction'], ['Sender', 'Receiver', 'Amount'], payer) : facts(['Receiver', 'Token', 'Amount'], ['Sender'], payer);
  return to === 'private' ? facts(['Your address', 'Token', 'Amount'], ['Receiver']) : facts(['Your address', 'Receiver', 'Amount']);
};

/** A move of the user's own funds into the other balance. `payer`: as for a payment, for a make public. */
export const chainShowsMove = (to: Side, payer?: string): ChainFacts =>
  to === 'private' ? { shows: ['Your address', 'Token', 'Amount'], hides: [], then: 'Private' } : facts(['Receiving address', 'Token', 'Amount'], ['Private balance that paid'], payer);

/** A swap. `payer`: the address that pays the network fee of a private swap, when no sponsor pays it. */
export const chainShowsSwap = (side: Side, payer?: string): ChainFacts =>
  side === 'private' ? facts(['RAILGUN swap', 'Tokens', 'Amounts'], ['Who swapped'], payer) : facts(['Your address', 'Swap', 'Tokens', 'Amounts']);

/**
 * What came to the wallet. `private`: a payment into the private balance (a RAILGUN transfer).
 * `shield`: funds made private into the private balance by an address that the wallet has no record
 * of (another device with the same phrase, or another person). `public`: a payment to a public address.
 */
export const chainShowsReceive = (how: Side | 'shield'): ChainFacts =>
  how === 'private'
    ? facts(['RAILGUN transaction'], ['Sender', 'Receiver', 'Amount'])
    : how === 'shield'
      ? facts(['Address that made it private', 'Token', 'Amount'], ['Receiver'])
      : facts(['Sender', 'Your address', 'Token', 'Amount']);
