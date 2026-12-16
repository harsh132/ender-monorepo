// `bun test` in packages/engine. A finished tree is stored first and proven later: it must give
// RAILGUN's roots and proofs, no use of it may come before the contract's answer, and a note that is
// not the contract's must be found.
import { Database as SQLite } from 'bun:sqlite';
import { beforeAll, expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { AbstractWallet, Database, Merkletree } from '@railgun-community/engine';
import type { Sql } from '@ender/sdk';

import { installFastTrees, mustReadAgain, patchUtxoTree } from '../src/fast-trees';
import { SqlStore, installSqlFastPaths } from '../src/sql-store';

const require = createRequire(import.meta.url);
const dist = join(require.resolve('@railgun-community/engine'), '..');
const { initPoseidonPromise } = require(join(dist, 'utils', 'poseidon.js')) as { initPoseidonPromise: Promise<void> };

type Proof = { elements: string[]; root: string; leaf: string };
type Tree = {
  queueLeaves(tree: number, start: number, leaves: object[]): Promise<void>;
  updateTreesFromWriteQueue(): Promise<void>;
  getMerkleProof(tree: number, index: number): Promise<Proof>;
  getTreeLength(tree: number): Promise<number>;
  getDataRange(tree: number, start: number, end: number): Promise<{ hash: string }[]>;
  clearDataForMerkletree(): Promise<void>;
  isUnproven(tree: number): Promise<boolean>;
  proveTrees(): Promise<boolean>;
};
const { UTXOMerkletree } = require(join(dist, 'merkletree', 'utxo-merkletree.js')) as {
  UTXOMerkletree: { prototype: object; create(db: Database, chain: object, version: string, validator: (...a: unknown[]) => Promise<boolean>): Promise<Tree> };
};

const memoryDb = (): Database => {
  const db = new SQLite(':memory:');
  const sql: Sql = {
    exec: async (s) => void db.exec(s),
    run: async (s, p = []) => void db.query(s).run(...(p as never[])),
    all: async (s, p = []) => db.query(s).all(...(p as never[])) as never,
    close: async () => db.close(),
  };
  return new Database(new SqlStore(sql));
};

// The contract starts a new tree when an insert does not fit: a finished tree can have free leaves.
const FIRST = 65_530;
const NEXT = 300;
const leaf = (n: number) => ({ hash: (BigInt(n + 1) * 0x2545f4914f6cdd1dn * 0x9e3779b97f4a7c15n).toString(16).padStart(64, '0'), n, blockNumber: n });
const group = (from: number, to: number, wrong?: number) => Array.from({ length: to - from }, (_, i) => leaf(from + i === wrong ? 999_999 : from + i));

/** What the contract knows: each root that RAILGUN's own code makes. */
const roots = new Set<string>();
let asked: string[] = [];
let answer: (known: boolean) => boolean = (known) => known;
// Not a real network's ID: a refused tree turns the copy of its chain off, for the other test files too.
const open = (db: Database) =>
  UTXOMerkletree.create(db, { type: 0, id: 999 }, 'V2_PoseidonMerkle', async (...a) => {
    asked.push(`${a[2]}:${a[3]}`);
    return answer(roots.has(a[4] as string));
  });
const load = async (t: Tree, wrong?: number) => {
  for (let i = 0; i < FIRST; i += 10_000) await t.queueLeaves(0, i, group(i, Math.min(i + 10_000, FIRST), wrong));
  await t.queueLeaves(1, 0, group(FIRST, FIRST + NEXT));
  await t.updateTreesFromWriteQueue();
};
const PROOFS = [[0, 0], [0, 255], [0, 40_000], [0, FIRST - 1], [1, 0], [1, NEXT - 1]] as const;
const proofs = async (t: Tree) => {
  const out: Proof[] = [];
  for (const [tree, index] of PROOFS) out.push(await t.getMerkleProof(tree, index));
  return out;
};

let want: Proof[];
beforeAll(async () => {
  await initPoseidonPromise;
  installSqlFastPaths(Database as never);
  answer = () => true;
  const railgun = await open(memoryDb());
  await load(railgun);
  want = await proofs(railgun);
  for (const p of want) roots.add(p.root);
  answer = (known) => known;
  installFastTrees({ Merkletree, AbstractWallet });
  patchUtxoTree(UTXOMerkletree);
}, 300_000);

test("the notes are there before the root, and the proofs are RAILGUN's after it", async () => {
  asked = [];
  const db = memoryDb();
  const t = await open(db);
  await load(t);
  // Only the last tree, which gets new leaves, has its root now.
  expect(asked).toEqual([`1:${NEXT - 1}`]);
  expect([await t.getTreeLength(0), await t.isUnproven(0), await t.isUnproven(1), await t.isUnproven(2)]).toEqual([FIRST, true, false, false]);
  expect((await t.getDataRange(0, 0, FIRST - 1)).length).toBe(FIRST);

  // After a restart too.
  const again = await open(db);
  expect(await again.isUnproven(0)).toBe(true);
  expect(await again.proveTrees()).toBe(true);
  expect(asked).toEqual([`1:${NEXT - 1}`, `0:${FIRST - 1}`]);
  expect(await proofs(again)).toEqual(want);
  expect(await (await open(db)).isUnproven(0)).toBe(false);
}, 300_000);

test("a payment's proof waits for the root, which is calculated one time", async () => {
  asked = [];
  const t = await open(memoryDb());
  await load(t);
  const [proof, ok] = await Promise.all([t.getMerkleProof(0, 40_000), t.proveTrees()]);
  expect(proof).toEqual(want[2]!);
  expect(ok).toBe(true);
  expect(asked.filter((a) => a.startsWith('0:')).length).toBe(1);
}, 300_000);

test('with no answer, the tree stays unproven and the next check does it', async () => {
  const t = await open(memoryDb());
  await load(t);
  answer = () => {
    throw new Error('no network');
  };
  expect(await t.proveTrees()).toBe(true);
  expect(await t.isUnproven(0)).toBe(true);
  await expect(t.getMerkleProof(0, 1)).rejects.toThrow('no network');
  answer = (known) => known;
  expect(await t.proveTrees()).toBe(true);
  expect(await t.isUnproven(0)).toBe(false);
}, 300_000);

test("a note that is not the contract's: no proof, and the next read checks each root first", async () => {
  const t = await open(memoryDb());
  await load(t, 12_345);
  await expect(t.getMerkleProof(0, 1)).rejects.toThrow('do not match the RAILGUN contract');
  const cleared: string[] = [];
  const engine = {
    hasTXIDMerkletree: () => true,
    clearTXIDMerkletreeData: async () => void cleared.push('txids'),
    clearUTXOMerkletreeAndLoadedWalletsAllTXIDVersions: async () => (cleared.push('notes'), t.clearDataForMerkletree()),
  };
  expect(await mustReadAgain(engine, t as never, 'V2_PoseidonMerkle', {})).toBe(true);
  expect(cleared).toEqual(['txids', 'notes']);
  expect(await mustReadAgain(engine, t as never, 'V2_PoseidonMerkle', {})).toBe(false);
  asked = [];
  await load(t);
  expect(asked[0]).toBe(`0:${FIRST - 1}`);
  expect(await t.isUnproven(0)).toBe(false);
  expect(await proofs(t)).toEqual(want);
}, 300_000);

test('a clear during the check stores nothing', async () => {
  const t = await open(memoryDb());
  await load(t);
  let free = () => {};
  answer = (known) => (free(), known);
  const reached = new Promise<void>((r) => (free = r));
  const check = t.proveTrees();
  await reached;
  await t.clearDataForMerkletree();
  expect(await check).toBe(true);
  answer = (known) => known;
  expect(await t.getTreeLength(0)).toBe(0);
}, 300_000);
