// `bun test` in packages/engine. The same leaves through RAILGUN's own Merkletree and through
// `fast-trees.ts` must give the same roots, proofs and data.
import { Database as SQLite } from 'bun:sqlite';
import { beforeAll, expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { AbstractWallet, Database, Merkletree } from '@railgun-community/engine';
import type { Sql } from '@ender/sdk';

import type { CpuPool, CpuTask } from '../src/cpu-pool';
import { runTask } from '../src/cpu-tasks';
import { installFastTrees, useCpuPool } from '../src/fast-trees';
import { SqlStore, installSqlFastPaths } from '../src/sql-store';

const require = createRequire(import.meta.url);
const { initPoseidonPromise } = require(join(require.resolve('@railgun-community/engine'), '..', 'utils', 'poseidon.js')) as { initPoseidonPromise: Promise<void> };

const memorySql = (): Sql => {
  const db = new SQLite(':memory:');
  return {
    exec: async (s) => void db.exec(s),
    run: async (s, p = []) => void db.query(s).run(...(p as never[])),
    all: async (s, p = []) => db.query(s).all(...(p as never[])) as never,
    close: async () => db.close(),
  };
};

type Root = [tree: number, index: number, root: string];
type Tree = InstanceType<typeof Merkletree> & {
  getRoot(tree: number): Promise<string>;
  getMerkleProof(tree: number, index: number): Promise<{ elements: string[]; root: string; leaf: string }>;
  queueLeaves(tree: number, start: number, leaves: object[]): Promise<void>;
  updateTreesFromWriteQueue(): Promise<void>;
  getDataRange(tree: number, start: number, end: number): Promise<{ hash: string }[]>;
};

/** A tree as RAILGUN's two are: group size 10,000. `refuse` gives an invalid root for some questions. */
const treeOver = async (db: Database, asked: Root[], refuse: (index: number) => boolean = () => false): Promise<Tree> => {
  const Test = class extends (Merkletree as unknown as new (...a: unknown[]) => Tree) {
    merkletreePrefix = 'test-tree';
    merkletreeType = 'TEST';
    async newLeafRootTrigger() {}
    async validRootCallback() {}
    async invalidRootCallback() {}
  };
  const tree = new Test(db, { type: 0, id: 1 }, 'V2_PoseidonMerkle', async (_v: string, _c: object, t: number, index: number, root: string) => {
    asked.push([t, index, root]);
    return !refuse(index);
  }, 10_000);
  await (tree as unknown as { init(): Promise<void> }).init();
  return tree;
};

const leaf = (n: number) => ({ hash: (BigInt(n + 1) * 0x2545f4914f6cdd1dn * 0x9e3779b97f4a7c15n).toString(16).padStart(64, '0'), n });
const leaves = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => leaf(from + i));

// Partial groups, odd ends, a page's end, a block's end, and a write far from the start.
const STEPS = [[0, 1], [1, 2], [2, 255], [255, 257], [257, 700], [700, 6001], [6001, 6002], [6002, 12_289]] as const;
const PROOFS = [0, 1, 254, 255, 256, 511, 512, 699, 700, 4095, 6000, 6001, 6002, 12_287, 12_288];

const walk = async (make: () => Promise<Tree>) => {
  const out: unknown[] = [];
  for (const [from, to] of STEPS) {
    const t = await make();
    await t.queueLeaves(0, from, leaves(from, to));
    await t.updateTreesFromWriteQueue();
    out.push(await t.getRoot(0));
  }
  const t = await make();
  for (const i of PROOFS) out.push(await t.getMerkleProof(0, i));
  return out;
};

/** A whole tree and the start of the next one, as the TXID sync writes them: groups of 10,000, cut at the tree's end. */
const overTheEnd = async () => {
  const asked: Root[] = [];
  const t = await treeOver(new Database(new SqlStore(memorySql())), asked);
  const total = 65_536 + 3_000;
  for (let from = 0; from < total; ) {
    const to = Math.min(from + 10_000 - (from % 10_000), total, from < 65_536 ? 65_536 : total);
    await t.queueLeaves(from >> 16, from % 65_536, leaves(from, to));
    await t.updateTreesFromWriteQueue();
    from = to;
  }
  const proofs = [];
  for (const [tree, index] of [[0, 0], [0, 255], [0, 256], [0, 32_767], [0, 32_768], [0, 65_535], [1, 0], [1, 2_999]] as const) proofs.push(await t.getMerkleProof(tree, index));
  return { asked, proofs, lengths: [await t.getTreeLength(0), await t.getTreeLength(1)] };
};

let want: unknown[];
let wantOver: Awaited<ReturnType<typeof overTheEnd>>;
let wantRefused: { length: number; root: string };
const tasks: CpuTask[] = [];
const pool: CpuPool = { size: 1, run: async (t) => (tasks.push(...t), (await Promise.all(t.map(runTask))) as never), stop: () => {} };

/** The answer is invalid from a leaf on, as a node that is behind gives it. */
const refused = async () => {
  const t = await treeOver(new Database(new SqlStore(memorySql())), [], (index) => index > 5_432);
  for (let i = 0; i < 6_000; i++) await t.queueLeaves(0, i, [leaf(i)]);
  await t.updateTreesFromWriteQueue();
  return { length: await t.getTreeLength(0), root: await t.getRoot(0) };
};

beforeAll(async () => {
  await initPoseidonPromise;
  installSqlFastPaths(Database as never);
  const db = new Database(new SqlStore(memorySql()));
  want = await walk(() => treeOver(db, []));
  wantRefused = await refused();
  wantOver = await overTheEnd();
  installFastTrees({ Merkletree, AbstractWallet });
}, 300_000);

for (const [name, p] of [["on the engine's thread", null], ['with the workers', pool]] as const) {
  test(`the roots and the proofs are RAILGUN's, ${name}`, async () => {
    useCpuPool(p);
    tasks.length = 0;
    // One tree object for all the steps, and a new one for each step (a start of the app).
    const db = new Database(new SqlStore(memorySql()));
    expect(await walk(() => treeOver(db, []))).toEqual(want);
    const kept = await treeOver(new Database(new SqlStore(memorySql())), []);
    expect(await walk(async () => kept)).toEqual(want);
    expect(tasks.length > 0).toBe(p !== null);
    expect((await kept.getDataRange(0, 250, 260)).map((l) => l.hash)).toEqual(leaves(250, 261).map((l) => l.hash));
  }, 300_000);

  test(`the end of a full tree, ${name}`, async () => {
    useCpuPool(p);
    expect(await overTheEnd()).toEqual(wantOver);
  }, 300_000);

  test(`a source of roots that is behind stops at the same leaf, ${name}`, async () => {
    useCpuPool(p);
    expect(await refused()).toEqual(wantRefused);
    expect(wantRefused.length).toBe(5_433);
  }, 300_000);
}
