/**
 * The two hashes of a RAILGUN transaction that each wallet's TXID sync needs: its ID and its leaf in
 * the TXID tree, as the engine calculates them (`createRailgunTransactionWithHash`). They are in the
 * copy's `transactions` rows, so a first sync does not calculate them. The wallet checks them: the
 * tree's root, and the hash of each transaction that it uses (`packages/engine/src/fast-trees.ts`).
 */
import { poseidon13 } from 'poseidon-lite/poseidon13';
import { poseidon3 } from 'poseidon-lite/poseidon3';

export type Txid = { nullifiers: string[]; commitments: string[]; boundParamsHash: string; utxoTreeIn: string; utxoTreeOut: string; utxoBatchStartPositionOut: string };

/** RAILGUN's empty leaf: keccak256("Railgun") modulo the field's prime. */
const ZERO = 2051258411002736885948763699317990061539314419500486054347250703186609807356n;

const all13 = (values: string[]): bigint[] => {
  if (values.length > 13) throw new Error('a RAILGUN transaction has at most 13 inputs and 13 outputs');
  return Array.from({ length: 13 }, (_, i) => (values[i] === undefined ? ZERO : BigInt(values[i])));
};
const hex = (n: bigint) => n.toString(16).padStart(64, '0');

/** `poseidon`: a faster one for the export of a whole history. */
export const txidHashes = (tx: Txid, poseidon: (inputs: bigint[]) => bigint = (v) => (v.length === 3 ? poseidon3(v) : poseidon13(v))) => {
  const id = poseidon([poseidon(all13(tx.nullifiers)), poseidon(all13(tx.commitments)), BigInt(tx.boundParamsHash)]);
  const position = BigInt(tx.utxoTreeOut) * 65536n + BigInt(tx.utxoBatchStartPositionOut);
  return { railgunTxid: hex(id), leafHash: hex(poseidon([id, BigInt(tx.utxoTreeIn), position])) };
};
