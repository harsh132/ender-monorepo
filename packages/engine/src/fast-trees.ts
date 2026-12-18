/**
 * RAILGUN's Merkle trees and note scan, faster. The results are RAILGUN's; only the storage of the
 * trees' nodes and the place of the calculations change:
 *
 * - Nodes are stored in pages, not one row for each node: a tree is 257 rows, not 131,071.
 * - A large group's nodes are calculated on the workers (`./cpu-pool.ts`).
 * - Notes are tried with the viewing key on the workers first; RAILGUN's code gets only the notes
 *   that open.
 * - A read of many leaves is one query.
 * - A group is up to a whole tree, not 10,000 leaves: each group's root is a question to the network.
 * - The nodes of a finished tree are calculated after the balance shows ("Finished trees" below).
 *
 * The methods are checked by name, so an engine update that moves them fails at start.
 */
import type { Database } from '@railgun-community/engine';

import type { CpuPool, SealedNote } from './cpu-pool';
import { distrustCopy } from './quick-sync-r2';
import { storeOf } from './sql-store';

const DEPTH = 16;
const LEAVES = 1 << DEPTH;
/** RAILGUN's largest group of leaves for one write (`CommitmentProcessingGroupSize.XXXXLarge`). */
const GROUP = 10_000;

let pool: CpuPool | null = null;
/** The workers for the document's one engine; with none, everything stays on the engine's thread. */
export const useCpuPool = (p: CpuPool | null): void => {
  pool = p;
};

type Leaf = { hash: string; railgunTxid?: string };
type Lock = Promise<void> | undefined;
type Tree = {
  db: Database;
  zeros: string[];
  treeLengths: number[];
  defaultCommitmentProcessingSize: number;
  getNodeHashDBPath(tree: number, level: number, index: number): string[];
  getDataDBPath(tree: number, index: number): string[];
  isCurrentLock(lock: Lock): boolean;
  waitForUpdatesLock(): Promise<void>;
  newLeafRootTrigger(tree: number, index: number, leaf: string, root: string): Promise<void>;
  updateStoredMerkletreesMetadata(tree: number): Promise<void>;
  getNodeHash(tree: number, level: number, index: number): Promise<string>;
  writeTreeToDB(tree: number, nodes: string[][], leaves: Leaf[]): Promise<void>;
};
type Lookup = (level: number, index: number) => Promise<string>;
type Fill = (group: string[][], tree: number, start: number, end: number, lookup: Lookup) => Promise<string[][]>;

// --- Pages of nodes ---------------------------------------------------------------------------

/**
 * A page is a subtree of 8 levels: page (0, p) has the levels 0 to 7 over the leaves p * 256 to
 * p * 256 + 255, and page (8, 0) has the levels 8 to 16. In a page, the node `i` of the level `l`
 * above the page's base is at (256 >> l) + i, as in a binary heap. 32 zero bytes: no node.
 */
const PAGE_NODES = 512;
const pageOf = (level: number, index: number): { base: number; page: number; at: number } => {
  if (level >= 8) return { base: 8, page: 0, at: (256 >> (level - 8)) + index };
  const width = 256 >> level;
  return { base: 0, page: Math.floor(index / width), at: width + (index % width) };
};

/**
 * At the end of a full tree, RAILGUN's loop also makes a node after the last one of each level. It has
 * no place in a page: it would go over another node.
 */
const inTree = (level: number, index: number): boolean => index < LEAVES >> level;

/** Pages in memory for each tree object, the latest last. One tree is 257 pages of 16 KB. */
const PAGES = 300;
const caches = new WeakMap<object, Map<string, Uint8Array>>();
const cacheOf = (t: object): Map<string, Uint8Array> => {
  let c = caches.get(t);
  if (!c) caches.set(t, (c = new Map()));
  return c;
};
const keep = (t: object, key: string, page: Uint8Array): void => {
  const c = cacheOf(t);
  c.delete(key);
  c.set(key, page);
  if (c.size > PAGES) c.delete(c.keys().next().value!);
};

const readPage = async (t: Tree, tree: number, base: number, page: number): Promise<Uint8Array> => {
  const key = `${tree}:${base}:${page}`;
  const known = cacheOf(t).get(key);
  if (known) return known;
  let bytes: Uint8Array;
  try {
    bytes = (await t.db.get(t.getNodeHashDBPath(tree, base, page), 'binary' as never)) as unknown as Uint8Array;
  } catch {
    return new Uint8Array(PAGE_NODES * 32);
  }
  keep(t, key, bytes);
  return bytes;
};

const hexOf = (b: Uint8Array): string => {
  let s = '';
  for (let i = 0; i < b.length; i++) s += b[i]!.toString(16).padStart(2, '0');
  return s;
};
const putHex = (page: Uint8Array, at: number, hex: string): void => {
  const text = (hex.startsWith('0x') ? hex.slice(2) : hex).padStart(64, '0');
  for (let i = 0; i < 32; i++) page[at * 32 + i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
};

async function getNodeHash(this: Tree, tree: number, level: number, index: number): Promise<string> {
  if (!inTree(level, index)) return this.zeros[level]!;
  const { base, page, at } = pageOf(level, index);
  const node = (await readPage(this, tree, base, page)).subarray(at * 32, at * 32 + 32);
  return node.some((b) => b !== 0) ? hexOf(node) : this.zeros[level]!;
}

async function writeTreeToDB(this: Tree & Linked, tree: number, nodes: string[][], leaves: Leaf[], lock?: Lock): Promise<void> {
  const length = nodes[0]!.length;
  if (!this.isCurrentLock(lock)) await this.waitForUpdatesLock();
  const pages = new Map<string, { base: number; page: number; bytes: Uint8Array }>();
  for (const [level, row] of nodes.entries()) {
    if (!row) continue;
    // `forEach` skips the holes: a group far in the tree starts with many.
    const found: [number, string][] = [];
    row.forEach((node, index) => node != null && found.push([index, node]));
    for (const [index, node] of found) {
      if (!inTree(level, index)) continue;
      const { base, page, at } = pageOf(level, index);
      const key = `${tree}:${base}:${page}`;
      let p = pages.get(key);
      // A copy: a failed write must not change what the memory has.
      if (!p) pages.set(key, (p = { base, page, bytes: new Uint8Array(await readPage(this, tree, base, page)) }));
      putHex(p.bytes, at, node);
    }
  }
  const data: { type: 'put'; key: string; value: Leaf }[] = [];
  leaves.forEach((leaf, index) => leaf != null && data.push({ type: 'put', key: this.getDataDBPath(tree, index).join(':'), value: leaf }));
  await Promise.all([
    this.db.batch([...pages.values()].map((p) => ({ type: 'put', key: this.getNodeHashDBPath(tree, p.base, p.page).join(':'), value: p.bytes })) as never, 'binary' as never),
    this.db.batch(data as never, 'json'),
  ]);
  for (const [key, p] of pages) keep(this, key, p.bytes);
  await this.newLeafRootTrigger(tree, length - 1, nodes[0]![length - 1]!, nodes[DEPTH]?.[0] as string);
  this.treeLengths[tree] = length;
  await this.updateStoredMerkletreesMetadata(tree);
  const linked = (this.linked ??= new Map());
  leaves.forEach((leaf, index) => leaf?.railgunTxid && linked.set(tree * LEAVES + index, leaf.railgunTxid));
}

// --- The nodes of a group ---------------------------------------------------------------------

/** Leaves of one task: 511 hashes, about 50 ms. */
const BLOCK = 512;
/** Fewer leaves than this: not worth the start of the workers. */
const MIN_LEAVES = 4 * BLOCK;

const fillHashWriteGroup = (hash: (left: string, right: string) => string) =>
  async (group: string[][], _tree: number, start: number, end: number, lookup: Lookup): Promise<string[][]> => {
    const from = Math.ceil(start / BLOCK) * BLOCK;
    const to = Math.floor(end / BLOCK) * BLOCK;
    if (pool && to - from >= MIN_LEAVES) {
      const starts = Array.from({ length: (to - from) / BLOCK }, (_, i) => from + i * BLOCK).filter((s) => {
        for (let i = s; i < s + BLOCK; i++) if (!group[0]![i]) return false;
        return true;
      });
      const done = await pool.run(starts.map((s) => ({ kind: 'tree' as const, leaves: group[0]!.slice(s, s + BLOCK) }))).catch(workersFailed);
      done?.forEach((levels, n) => levels.forEach((nodes, i) => {
        const row = (group[i + 1] ??= []);
        nodes.forEach((node, j) => (row[(starts[n]! >> (i + 1)) + j] = node));
      }));
    }
    // RAILGUN's loop, without the nodes that the workers gave.
    const done = new Set(pool ? group.slice(1).flatMap((row, i) => Object.keys(row ?? []).map((k) => (i + 1) * LEAVES + Number(k))) : []);
    let [first, last] = [start, end];
    for (let level = 0; level < DEPTH; level++) {
      const row = (group[level] ??= []);
      const above = (group[level + 1] ??= []);
      for (let i = first; i <= last + 1; i += 2) {
        if (done.has((level + 1) * LEAVES + (i >> 1))) continue;
        const left = i & ~1;
        above[i >> 1] = hash(row[left] || (await lookup(level, left)), row[left + 1] || (await lookup(level, left + 1)));
      }
      first >>= 1;
      last >>= 1;
    }
    return group;
  };

const workersFailed = (err: unknown): null => {
  console.warn(`${String(err)}; the engine's thread does the work`);
  return null;
};

// --- The TXID sync's links --------------------------------------------------------------------

/**
 * What the QuickSync copy's load already linked to a RAILGUN transaction, and this session wrote
 * (`link` in `./quick-sync-r2.ts`). The TXID sync reads and writes each of them one by one; it skips
 * those that are here (the patches in `../build.mjs`).
 */
type Linked = { linked?: Map<number, string>; linkedUnshields?: Set<string> };

function isLinked(this: Linked, tree: number, position: number, railgunTxid: string): boolean {
  return this.linked?.get(tree * LEAVES + position) === railgunTxid;
}

type Unshield = { txid: string; eventLogIndex?: number; railgunTxid?: string };
type UtxoTree = Linked & Later & Tree & {
  isUnproven(tree: number): Promise<boolean>;
  getUnshieldEventsDBPath(txid?: string, eventLogIndex?: number, railgunTxid?: string): string[];
  getAllUnshieldEventsForTxid(txid: string): Promise<Unshield[]>;
};

// --- Finished trees ---------------------------------------------------------------------------

/**
 * A finished tree (the next one has leaves) that comes in one group is stored without its nodes: the
 * wallet decrypts its notes and shows the balance, and then `proveTrees` calculates the nodes and asks
 * the contract for the root (the patches in `../build.mjs`). Until then nothing proves that a note is
 * not missing, so each use of a node (a payment's proof) waits for it. A stored tree with no root is
 * such a tree, also after a restart.
 */
type Later = {
  writeQueue: (object[][] | undefined)[];
  txidVersion: string;
  chain: { type: number; id: number };
  merklerootValidator(version: string, chain: object, tree: number, index: number, root: string): Promise<boolean>;
  getTreeLength(tree: number): Promise<number>;
  latestTree(): Promise<number>;
  getDataRange(tree: number, start: number, end: number): Promise<Leaf[]>;
  insertLeaves(tree: number, start: number, leaves: Leaf[]): Promise<void>;
  /** The trees that are known to have a root, and the calculations that run. A clear removes both. */
  proven?: Set<number>;
  proofs?: Map<number, Promise<boolean>>;
  /** Set by an invalid root: from then on each root is checked before the tree is stored. */
  rootsFirst?: boolean;
};

async function isUnproven(this: UtxoTree, tree: number): Promise<boolean> {
  if (this.proven?.has(tree) || !(await this.getTreeLength(tree))) return false;
  const { base, page, at } = pageOf(DEPTH, 0);
  if (!(await readPage(this, tree, base, page)).subarray(at * 32, at * 32 + 32).some((b) => b !== 0)) return true;
  (this.proven ??= new Set()).add(tree);
  return false;
}

const prove = (t: UtxoTree, tree: number, fill: Fill): Promise<boolean> => {
  const proofs = (t.proofs ??= new Map());
  let proof = proofs.get(tree);
  if (!proof) {
    const run = async (): Promise<boolean> => {
      const length = await t.getTreeLength(tree);
      // From the store: the root must prove what the wallet's notes came from.
      const leaves = await t.getDataRange(tree, 0, length - 1);
      const nodes = await fill([leaves.map((l) => l.hash)], tree, 0, length, async (level) => t.zeros[level]!);
      const valid = leaves.length === length && (await t.merklerootValidator(t.txidVersion, t.chain, tree, length - 1, nodes[DEPTH]![0]!));
      if (t.proofs !== proofs) throw new Error(`Tree ${tree} was cleared during its check.`);
      if (valid) await t.writeTreeToDB(tree, nodes, []);
      return valid;
    };
    proofs.set(tree, (proof = run().finally(() => proofs.delete(tree))));
  }
  return proof;
};

/** False: the contract does not know the root of a tree, so a note is wrong or missing. All must be read again. */
const proveTrees = (fill: Fill) =>
  async function (this: UtxoTree): Promise<boolean> {
    try {
      const last = await this.latestTree();
      for (let tree = 0; tree <= last; tree++) {
        if (!(await this.isUnproven(tree))) continue;
        const started = Date.now();
        if (await prove(this, tree, fill)) {
          console.log(`Finished trees: chain ${this.chain.id}, tree ${tree} checked in ${Date.now() - started} ms`);
          continue;
        }
        console.warn(`The contract does not know the root of tree ${tree}: the notes are read again`);
        this.rootsFirst = true;
        distrustCopy(this.chain.id);
        return false;
      }
    } catch (err) {
      // No answer from the network, or the wallet locked: the next scan or payment does it.
      console.warn(`The check of the finished trees stopped: ${String(err)}`);
    }
    return true;
  };

type Scanner = {
  hasTXIDMerkletree(version: string, chain: object): boolean;
  clearTXIDMerkletreeData(version: string, chain: object): Promise<void>;
  clearUTXOMerkletreeAndLoadedWalletsAllTXIDVersions(chain: object): Promise<void>;
};

/**
 * Called at the end of each UTXO scan. True: the contract refused a tree, the network's private data is
 * cleared, and the caller scans again. Not RAILGUN's full rescan: that one fails before the session's
 * first TXID sync. The TXID tree goes first (it links to the notes): if it is in use, this fails with
 * nothing cleared, and the next scan comes here again.
 */
export const mustReadAgain = async (engine: Scanner, tree: UtxoTree & { isScanning: boolean; proveTrees(): Promise<boolean> }, version: string, chain: object): Promise<boolean> => {
  if ((await tree.proveTrees()) || tree.isScanning) return false;
  tree.isScanning = true;
  try {
    if (engine.hasTXIDMerkletree(version, chain)) await engine.clearTXIDMerkletreeData(version, chain);
    await engine.clearUTXOMerkletreeAndLoadedWalletsAllTXIDVersions(chain);
  } finally {
    tree.isScanning = false;
  }
  return true;
};

/** For `UTXOMerkletree`, which the engine does not export: called from its file (`../build.mjs`). */
export const patchUtxoTree = (Tree: { prototype: object }): void => {
  const fill: Fill = (...args) => (Tree as unknown as { fillHashWriteGroup: Fill }).fillHashWriteGroup(...args);
  const later = Tree.prototype as UtxoTree & { proveTrees(): Promise<boolean> };
  const insert = later.insertLeaves;
  if (!insert) throw new Error('RAILGUN Merkletree.insertLeaves is gone; update fast-trees.ts');
  later.insertLeaves = async function (tree, start, leaves) {
    if (this.rootsFirst || start !== 0 || !this.writeQueue[tree + 1]?.[0]) return insert.call(this, tree, start, leaves);
    return this.writeTreeToDB(tree, [new Array<string>(leaves.length)], leaves);
  };
  later.getNodeHash = async function (this: typeof later, tree, level, index) {
    if ((await this.isUnproven(tree)) && !(await prove(this, tree, fill))) {
      throw new Error(`The notes of tree ${tree} do not match the RAILGUN contract. The next scan reads them again.`);
    }
    return getNodeHash.call(this, tree, level, index);
  };
  later.isUnproven = isUnproven;
  later.proveTrees = proveTrees(fill);

  const proto = Tree.prototype as { addUnshieldEvents(u: Unshield[], replace?: boolean): Promise<void>; hasExistingUnshieldEvent(u: Unshield): Promise<boolean> };
  const add = proto.addUnshieldEvents;
  if (!add || !proto.hasExistingUnshieldEvent) throw new Error('RAILGUN UTXOMerkletree has changed; update fast-trees.ts');
  proto.addUnshieldEvents = async function (this: UtxoTree & typeof proto, unshields: Unshield[], replace = false) {
    // With no event in the store, none can exist: RAILGUN asks for each one.
    const empty = !replace && unshields.length > 100 && (await this.db.countNamespace(this.getUnshieldEventsDBPath())) === 0;
    await add.call(this, unshields, replace || empty);
    const linked = (this.linkedUnshields ??= new Set());
    for (const u of unshields) if (u.railgunTxid) linked.add(u.railgunTxid);
  };
  // An event that is stored with no RAILGUN transaction is written again when the copy has it.
  proto.hasExistingUnshieldEvent = async function (this: UtxoTree, unshield: Unshield) {
    const known = (await this.getAllUnshieldEventsForTxid(unshield.txid)).find((u) => u.eventLogIndex === unshield.eventLogIndex);
    return !!known && !(unshield.railgunTxid && !known.railgunTxid);
  };
};

type Transaction = { railgunTxid: string; hash: string };
type TxidData = { railgunTransaction: Transaction; currentMerkleProofForTree: { leaf: string } };

/**
 * For `TXIDMerkletree` (as above). The TXIDs and the leaves' hashes can come from Ender's QuickSync
 * copy. The tree's root proves the leaves, but not that a leaf is the hash of its transaction. So each
 * transaction that the wallet uses (a proof of innocence) is calculated here, before its use.
 */
export const patchTxidTree = (Tree: { prototype: object }, withHash: (t: Transaction) => Transaction): void => {
  const proto = Tree.prototype as { getRailgunTxidCurrentMerkletreeData(railgunTxid: string): Promise<TxidData> };
  const get = proto.getRailgunTxidCurrentMerkletreeData;
  if (!get) throw new Error('RAILGUN TXIDMerkletree has changed; update fast-trees.ts');
  proto.getRailgunTxidCurrentMerkletreeData = async function (railgunTxid) {
    const data = await get.call(this, railgunTxid);
    const real = withHash(data.railgunTransaction);
    const same = (a: string, b: string) => BigInt(`0x${a.replace(/^0x/, '')}`) === BigInt(`0x${b.replace(/^0x/, '')}`);
    if (!same(real.railgunTxid, railgunTxid) || !same(real.hash, data.currentMerkleProofForTree.leaf)) {
      throw new Error(`The RAILGUN transaction ${railgunTxid} does not match its leaf in the TXID tree.`);
    }
    return data;
  };
};

// --- The note scan ----------------------------------------------------------------------------

type Commitment = {
  commitmentType?: string;
  shieldKey?: string;
  encryptedBundle?: string[];
  ciphertext?: { ciphertext: { iv: string; tag: string; data: string[] }; blindedSenderViewingKey: string; blindedReceiverViewingKey: string; ephemeralKeys?: string[]; memo: string | string[] };
};

const NOTES = 100;

const sealed = (c: Commitment): SealedNote | null => {
  // RAILGUN's `CommitmentType`. As text: the engine loads this file while its own exports are not complete.
  if (c.commitmentType === 'ShieldCommitment') return { type: 'shield', point: c.shieldKey!, bundle: c.encryptedBundle! };
  const legacy = c.commitmentType === 'LegacyEncryptedCommitment';
  if (!legacy && c.commitmentType !== 'TransactCommitmentV2') return null;
  const { ciphertext, memo, blindedSenderViewingKey, blindedReceiverViewingKey, ephemeralKeys } = c.ciphertext!;
  const points = (legacy ? ephemeralKeys!.slice(0, 2) : [blindedSenderViewingKey, blindedReceiverViewingKey]) as [string, string];
  return { type: legacy ? 'legacy' : 'transact', points, iv: ciphertext.iv, tag: ciphertext.tag, data: ciphertext.data, memo };
};

/** The leaves that can be the wallet's, with null for the others. A kind that the workers do not know stays. */
export const ownLeaves = async <T extends object>(viewingKey: Uint8Array, leaves: (T | null | undefined)[]): Promise<(T | null | undefined)[]> => {
  if (!pool || leaves.length < NOTES * 2) return leaves;
  const tries = leaves.flatMap((leaf, i) => {
    const note = leaf && sealed(leaf as Commitment);
    return note ? [{ i, note }] : [];
  });
  const parts: (typeof tries)[] = [];
  for (let i = 0; i < tries.length; i += NOTES) parts.push(tries.slice(i, i + NOTES));
  const done = await pool.run(parts.map((p) => ({ kind: 'opens' as const, viewingKey, notes: p.map((t) => t.note) }))).catch(workersFailed);
  if (!done) return leaves;
  const out = [...leaves];
  parts.forEach((p, n) => p.forEach((t, j) => done[n]![j] || (out[t.i] = null)));
  return out;
};

// --- The installation -------------------------------------------------------------------------

type Engine = {
  Merkletree: unknown;
  AbstractWallet: unknown;
};

export const installFastTrees = ({ Merkletree, AbstractWallet }: Engine): void => {
  const Trees = Merkletree as { prototype: Record<string, unknown>; hashLeftRight(l: string, r: string): string } & Record<string, unknown>;
  const wallet = (AbstractWallet as { prototype: Record<string, unknown> }).prototype;
  const proto = Trees.prototype;
  for (const name of ['getNodeHash', 'writeTreeToDB', 'getDataRange', 'clearAllNodeHashes', 'clearDataForMerkletree', 'processWriteQueueForTree']) {
    if (typeof proto[name] !== 'function') throw new Error(`RAILGUN Merkletree.${name} is gone; update fast-trees.ts`);
  }
  if (typeof Trees.fillHashWriteGroup !== 'function' || typeof Trees.nextProcessingGroupSize !== 'function' || typeof wallet.scanLeaves !== 'function') throw new Error('RAILGUN has changed; update fast-trees.ts');

  proto.getNodeHash = getNodeHash;
  proto.writeTreeToDB = writeTreeToDB;
  proto.isLinked = isLinked;
  Trees.fillHashWriteGroup = fillHashWriteGroup((l, r) => Trees.hashLeftRight(l, r));
  for (const name of ['clearAllNodeHashes', 'clearDataForMerkletree']) {
    const clear = proto[name] as (...a: unknown[]) => Promise<void>;
    proto[name] = async function (this: Tree & UtxoTree, ...args: unknown[]) {
      // A check that runs must not store its tree after the clear: it sees that its map is gone, and ends.
      const proofs = this.proofs;
      this.proofs = undefined;
      await Promise.allSettled(proofs?.values() ?? []);
      await clear.apply(this, args);
      caches.delete(this);
      this.linked = undefined;
      this.linkedUnshields = undefined;
      this.proven = undefined;
    };
  }
  const process = proto.processWriteQueueForTree as (tree: number) => Promise<void>;
  proto.processWriteQueueForTree = function (this: Tree, tree: number) {
    if (this.defaultCommitmentProcessingSize === GROUP) this.defaultCommitmentProcessingSize = LEAVES;
    return process.call(this, tree);
  };
  // After an invalid root: RAILGUN's sizes, from its largest down to one leaf.
  const smaller = Trees.nextProcessingGroupSize as (size: number) => number | undefined;
  Trees.nextProcessingGroupSize = (size: number) => (size > GROUP ? GROUP : smaller(size));
  const range = proto.getDataRange as (tree: number, start: number, end: number) => Promise<unknown[]>;
  proto.getDataRange = async function (this: Tree, tree: number, start: number, end: number) {
    const store = storeOf(this.db);
    if (!store) return range.call(this, tree, start, end);
    const rows = await store.values(this.getDataDBPath(tree, start).join(':'), this.getDataDBPath(tree, end).join(':'));
    return rows.map((r) => JSON.parse(r) as unknown);
  };

  const scan = wallet.scanLeaves as (version: string, leaves: object[], ...rest: unknown[]) => Promise<void>;
  wallet.scanLeaves = async function (this: { getViewingKeyPair(): { privateKey: Uint8Array } }, version: string, leaves: object[], ...rest: unknown[]) {
    return scan.call(this, version, (await ownLeaves(this.getViewingKeyPair().privateKey, leaves)) as object[], ...rest);
  };
};
