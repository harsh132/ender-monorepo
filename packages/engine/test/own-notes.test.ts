// `bun test` in packages/engine. The workers must keep each note that RAILGUN's code can open: a note
// that they miss would hide the user's funds. The notes here come from RAILGUN's own encryption.
import { beforeAll, expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import type { CpuPool } from '../src/cpu-pool';
import { runTask } from '../src/cpu-tasks';
import { ownLeaves, useCpuPool } from '../src/fast-trees';

const require = createRequire(import.meta.url);
const of = (file: string) => require(join(require.resolve('@railgun-community/engine'), '..', file));
const { AES } = of('utils/encryption/aes.js');
const { getPublicViewingKey, getNoteBlindingKeys, getSharedSymmetricKey } = of('utils/keys-utils.js');
const { getNoteBlindingKeysLegacy, getSharedSymmetricKeyLegacy } = of('utils/keys-utils-legacy.js');
const { ShieldNoteERC20 } = of('note/erc20/shield-note-erc20.js');

const bytes = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const word = () => hex(bytes(32));
type Key = { priv: Uint8Array; pub: Uint8Array };
const key = async (): Promise<Key> => {
  const priv = bytes(32);
  return { priv, pub: await getPublicViewingKey(priv) };
};

const transact = async (from: Key, to: Key, memo = '') => {
  const blinded = getNoteBlindingKeys(from.pub, to.pub, hex(bytes(16)), hex(bytes(15)));
  const sealed = AES.encryptGCM([word(), word(), word(), memo], await getSharedSymmetricKey(from.priv, blinded.blindedReceiverViewingKey));
  return {
    commitmentType: 'TransactCommitmentV2',
    ciphertext: {
      ciphertext: { iv: sealed.iv, tag: sealed.tag, data: sealed.data.slice(0, 3) },
      blindedSenderViewingKey: `0x${hex(blinded.blindedSenderViewingKey)}`,
      blindedReceiverViewingKey: `0x${hex(blinded.blindedReceiverViewingKey)}`,
      annotationData: '0x00',
      memo: memo ? `0x${sealed.data[3]}` : '0x',
    },
  };
};

const legacy = async (from: Key, to: Key, memo: string[] = []) => {
  const [sender, receiver] = await getNoteBlindingKeysLegacy(from.pub, to.pub, hex(bytes(16)), hex(bytes(15)));
  const sealed = AES.encryptGCM([word(), word(), word(), ...memo], await getSharedSymmetricKeyLegacy(from.priv, receiver));
  return {
    commitmentType: 'LegacyEncryptedCommitment',
    ciphertext: { ciphertext: { iv: sealed.iv, tag: sealed.tag, data: sealed.data.slice(0, 3) }, ephemeralKeys: [hex(sender), hex(receiver)], memo: [word(), word(), ...sealed.data.slice(3)] },
  };
};

const shield = async (to: Key) => {
  const { ciphertext } = await new ShieldNoteERC20(123n, hex(bytes(16)), 5n, '0x5fbdb2315678afecb367f032d93f642f64180aa3').serialize(bytes(32), to.pub);
  return { commitmentType: 'ShieldCommitment', ...ciphertext };
};

const pool: CpuPool = { size: 1, run: async (t) => (await Promise.all(t.map(runTask))) as never, stop: () => {} };

beforeAll(async () => {
  await of('utils/poseidon.js').initPoseidonPromise;
  await of('utils/scalar-multiply.js').initCurve25519Promise;
});

test('each note that the wallet sent or received stays, and the others go', async () => {
  const [me, a, b] = [await key(), await key(), await key()];
  const own: object[] = [
    await transact(a, me), await transact(me, a), await transact(me, me), await transact(a, me, hex(bytes(40))), await transact(me, a, hex(bytes(90))),
    await legacy(a, me), await legacy(me, a), await legacy(a, me, [word(), word()]),
    await shield(me),
    // The workers do not know this kind: RAILGUN's code tries it.
    { commitmentType: 'LegacyGeneratedCommitment' },
  ];
  const leaves: (object | null)[] = [];
  for (let i = 0; i < 80; i++) leaves.push(await transact(a, b), await shield(b), await legacy(b, a));
  leaves.push(null);
  const at = own.map((note, i) => {
    const position = i * 23 + 1;
    leaves.splice(position, 0, note);
    return position;
  });

  useCpuPool(pool);
  const kept = await ownLeaves(me.priv, leaves);
  expect(kept).toHaveLength(leaves.length);
  expect(kept.flatMap((leaf, i) => (leaf ? [i] : []))).toEqual(at);
  expect(at.map((i) => kept[i])).toEqual(own);
});

test('when the workers fail, every note stays', async () => {
  const [a, b] = [await key(), await key()];
  const note = await transact(a, b);
  const leaves = Array.from({ length: 250 }, () => note);
  useCpuPool({ size: 1, run: async () => { throw new Error('no worker'); }, stop: () => {} });
  expect(await ownLeaves(a.priv, leaves)).toEqual(leaves);
});
