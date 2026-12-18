/** The calculations of `./cpu-worker.ts`, with RAILGUN's own functions. */
import { AES } from '@railgun-engine/utils/encryption/aes';
import { ByteUtils } from '@railgun-engine/utils/bytes';
import { getSharedSymmetricKey } from '@railgun-engine/utils/keys-utils';
import { getSharedSymmetricKeyLegacy } from '@railgun-engine/utils/keys-utils-legacy';
import { poseidonHex } from '@railgun-engine/utils/poseidon';

import type { CpuResult, CpuTask, SealedNote } from './cpu-pool';

/** RAILGUN's `LEGACY_MEMO_METADATA_BYTE_CHUNKS` (its `note/memo.js`, which would bring the whole note code here). */
const LEGACY_MEMO_METADATA_BYTE_CHUNKS = 2;

const tree = (leaves: string[]): string[][] => {
  const levels: string[][] = [];
  for (let below = leaves; below.length > 1; below = levels.at(-1)!) {
    const level: string[] = [];
    for (let i = 0; i < below.length; i += 2) level.push(poseidonHex([below[i]!, below[i + 1]!]));
    levels.push(level);
  }
  return levels;
};

const opened = (ciphertext: { iv: string; tag: string; data: string[] }, key: Uint8Array | undefined): boolean => {
  if (!key) return false;
  try {
    AES.decryptGCM(ciphertext, key);
    return true;
  } catch {
    return false;
  }
};

/** The first steps of the engine's `createScannedDBCommitments`: a note that fails here is not the wallet's. */
const opens = async (viewingKey: Uint8Array, note: SealedNote): Promise<boolean> => {
  if (note.type === 'shield') {
    // As `ShieldNote.decryptRandom`.
    const [ivTag, random] = note.bundle.slice(0, 2).map((b) => ByteUtils.hexlify(b));
    const key = await getSharedSymmetricKey(viewingKey, ByteUtils.hexToBytes(note.point));
    return opened({ iv: ivTag!.slice(0, 32), tag: ivTag!.slice(32, 64), data: [random!.slice(0, 32)] }, key);
  }
  const memo = typeof note.memo === 'string' ? note.memo : ByteUtils.combine(note.memo.slice(LEGACY_MEMO_METADATA_BYTE_CHUNKS));
  const ciphertext = { iv: note.iv, tag: note.tag, data: [...note.data, ByteUtils.strip0x(memo)] };
  const shared = note.type === 'legacy' ? getSharedSymmetricKeyLegacy : getSharedSymmetricKey;
  for (const point of note.points) if (opened(ciphertext, await shared(viewingKey, ByteUtils.hexStringToBytes(point)))) return true;
  return false;
};

export const runTask = async (task: CpuTask): Promise<CpuResult[CpuTask['kind']]> => {
  if (task.kind === 'tree') return tree(task.leaves);
  const out: boolean[] = [];
  for (const note of task.notes) out.push(await opens(task.viewingKey, note));
  return out;
};
