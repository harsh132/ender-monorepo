// `bun test` in apps/quicksync: the hashes must be RAILGUN's.
import { expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { txidHashes } from '../src/txid-hash';

const require = createRequire(import.meta.url);
const engine = join(require.resolve('@railgun-community/engine'), '..');
const { createRailgunTransactionWithHash } = require(join(engine, 'transaction', 'railgun-txid.js'));
const { initPoseidonPromise } = require(join(engine, 'utils', 'poseidon.js'));

const word = (n: number) => `0x${(BigInt(n) * 0x1234567890abcdef1234567890abcdefn).toString(16).padStart(64, '0')}`;

test("the ID and the leaf are RAILGUN's, for small and full transactions and any tree", async () => {
  await initPoseidonPromise;
  for (const [inputs, outputs, treeIn, treeOut, start] of [[1, 1, 0, 0, 0], [2, 3, 1, 2, 65535], [13, 13, 3, 4, 777], [1, 2, 0, 99999, 99999]] as const) {
    const row = {
      nullifiers: Array.from({ length: inputs }, (_, i) => word(i + 1)),
      commitments: Array.from({ length: outputs }, (_, i) => word(i + 100)),
      boundParamsHash: word(7),
      utxoTreeIn: String(treeIn),
      utxoTreeOut: String(treeOut),
      utxoBatchStartPositionOut: String(start),
    };
    const want = createRailgunTransactionWithHash({ ...row, utxoTreeIn: treeIn, utxoTreeOut: treeOut, utxoBatchStartPositionOut: start });
    expect(txidHashes(row)).toEqual({ railgunTxid: want.railgunTxid, leafHash: want.hash });
  }
});

test('a transaction with more than 13 outputs is an error', () => {
  const row = { nullifiers: [word(1)], commitments: Array(14).fill(word(1)), boundParamsHash: word(1), utxoTreeIn: '0', utxoTreeOut: '0', utxoBatchStartPositionOut: '0' };
  expect(() => txidHashes(row)).toThrow(/at most 13/);
});
