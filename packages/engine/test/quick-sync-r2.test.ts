// `bun test` in packages/engine. The copy's files, and the Squid for what fails.
import { afterEach, expect, spyOn, test } from 'bun:test';
import { gzipSync } from 'node:zlib';

import { poolSize } from '../src/cpu-pool';
import { copyCursors, distrustCopy, keepCopyEnd, r2EventsSdk, r2TxidsSdk } from '../src/quick-sync-r2';

const ETH = { type: 0, id: 1 };
const id = (block: number, n = 0) => `0x${block.toString(16).padStart(64, '0')}${n.toString(16).padStart(64, '0')}`;
const token = { tokenType: 'ERC20', tokenAddress: '0xAb', tokenSubID: '0x00' };

/** One transaction in each block: two commitments, and an unshield as the third. */
const rowsOf = (block: number) => ({
  commitments: [0, 1].map((i) => ({ id: id(block, i), blockNumber: String(block), treeNumber: 0, treePosition: block * 2 + i })),
  nullifiers: [{ id: id(block), blockNumber: String(block) }],
  unshields: [{ id: id(block), blockNumber: String(block), transactionHash: `0x${block}`, to: '0xCD', token, amount: '90', fee: '10' }],
  transactions: [{
    id: id(block), blockNumber: String(block), transactionHash: `0x${block}`, commitments: ['a', 'b', 'c'], utxoTreeOut: '0', utxoBatchStartPositionOut: String(block * 2),
    hasUnshield: true, unshieldToken: { ...token, tokenAddress: '0xab' }, unshieldToAddress: '0xcd', unshieldValue: '100', railgunTxid: `t${block}`, leafHash: `h${block}`,
  }],
});
type Rows = ReturnType<typeof rowsOf>;
const KINDS = ['commitments', 'nullifiers', 'unshields', 'transactions'] as const;
const between = (from: number, to: number): Rows => {
  const all = Array.from({ length: to - from + 1 }, (_, i) => rowsOf(from + i));
  return Object.fromEntries(KINDS.map((k) => [k, all.flatMap((r) => r[k] as object[])])) as Rows;
};

// Four chunks of 10 blocks, and a tail: blocks 10 to 59.
const part = (file: string, n: number) => ({ file, fromBlock: n * 10, toBlock: n * 10 + 9 });
const head = { cursor: 59, chunks: [1, 2, 3, 4].map((n) => part(`chunks/${n}`, n)), tail: part('tail/59', 5) };
const fileOf = (name: string): BodyInit => {
  if (name === 'head.json') return JSON.stringify(head);
  const p = [...head.chunks, head.tail].find((c) => c.file === name)!;
  const rows = between(p.fromBlock, p.toBlock);
  if (name.startsWith('chunks')) return gzipSync(JSON.stringify(rows));
  return KINDS.flatMap((k) => rows[k].map((r) => JSON.stringify([k, r]))).join('\n');
};

const real = { fetch: globalThis.fetch, setTimeout: globalThis.setTimeout };
afterEach(() => void Object.assign(globalThis, real));
spyOn(console, 'warn').mockImplementation(() => {});
spyOn(console, 'log').mockImplementation(() => {});

/** The CDN: `bad` files answer 500, `stalled` files give a part and then nothing. */
const cdn = ({ bad = [], stalled = [], files = fileOf }: { bad?: string[]; stalled?: string[]; files?: (name: string) => BodyInit } = {}) => {
  const asked: string[] = [];
  globalThis.fetch = (async (url: string) => {
    const name = String(url).split('/eth/')[1]!;
    asked.push(name);
    if (bad.includes(name)) return new Response('', { status: 500 });
    if (stalled.includes(name)) return new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array([1])) }));
    return new Response(files(name));
  }) as never;
  return asked;
};
/** The Squid: blocks 10 to 69, as RAILGUN's queries ask for them. It gives no hashes. */
const squid = () => {
  const asked: string[] = [];
  const all = between(10, 69);
  const events = (k: 'commitments' | 'nullifiers' | 'unshields') => async (v: Record<string, string>) => {
    asked.push(`${k} ${v.blockNumber}`);
    return { [k]: all[k].filter((r) => Number(r.blockNumber) >= Number(v.blockNumber)) };
  };
  const sdk = {
    Commitments: events('commitments'), Nullifiers: events('nullifiers'), Unshields: events('unshields'),
    GetRailgunTransactionsAfterGraphID: async (v: Record<string, string>) => {
      asked.push(`transactions ${parseInt(v.idLow!.slice(2, 66), 16)}`);
      return { transactions: all.transactions.filter((t) => t.id > v.idLow!).map(({ railgunTxid: _, leafHash: __, ...t }) => t) };
    },
  };
  return { asked, sdk: () => sdk as never };
};

type Event = { id: string; blockNumber: string; railgunTxid?: string };
const events = async (s: ReturnType<typeof squid>, from = 0) => {
  const sdk = await r2EventsSdk(ETH, from, s.sdk);
  const of = async (name: string, k: string) => (await sdk[name]!({ blockNumber: String(from) }))[k] as unknown as Event[];
  return { commitments: await of('Commitments', 'commitments'), nullifiers: await of('Nullifiers', 'nullifiers'), unshields: await of('Unshields', 'unshields') };
};
const txids = async (s: ReturnType<typeof squid>, low = '0x00') =>
  (await (await r2TxidsSdk(ETH, low, s.sdk)).GetRailgunTransactionsAfterGraphID!({ idLow: low })).transactions as unknown as (Event & { leafHash?: string })[];
const blocks = (rows: Event[]) => [...new Set(rows.map((r) => Number(r.blockNumber)))];
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

test('all from the copy: the links are on the events, and the TXID sync does not download again', async () => {
  const asked = cdn();
  const s = squid();
  const e = await events(s);
  expect(s.asked).toEqual([]);
  expect(blocks(e.commitments)).toEqual(range(10, 59));
  expect(e.commitments.every((c) => c.railgunTxid === `t${c.blockNumber}`)).toBe(true);
  expect(e.unshields.every((u) => u.railgunTxid === `t${u.blockNumber}`)).toBe(true);
  expect(asked).toHaveLength(6);

  const t = await txids(s);
  expect(asked).toHaveLength(6);
  expect(blocks(t)).toEqual(range(10, 69));
  // The Squid gives only what comes after the copy.
  expect(s.asked).toEqual(['transactions 59']);
  expect(t.filter((r) => r.leafHash).length).toBe(50);
});

for (const [why, files] of [['bad', { bad: ['chunks/2'] }], ['stalled', { stalled: ['chunks/2'] }]] as const) {
  test(`a ${why} file: two tries, then the Squid for its blocks only`, async () => {
    // The limit of 20 s, in 20 ms.
    globalThis.setTimeout = ((f: () => void, ms: number) => real.setTimeout(f, ms / 1000)) as never;
    const asked = cdn(files as never);
    const s = squid();
    const e = await events(s);
    expect(asked.filter((f) => f === 'chunks/2')).toHaveLength(2);
    expect(s.asked).toEqual(['commitments 20', 'nullifiers 20', 'unshields 20']);
    for (const rows of [e.commitments, e.nullifiers, e.unshields]) expect(blocks(rows)).toEqual(range(10, 59));
    expect(e.commitments).toHaveLength(100);
    expect(e.commitments.filter((c) => !c.railgunTxid).map((c) => Number(c.blockNumber))).toEqual(range(20, 29).flatMap((b) => [b, b]));

    // The TXIDs of those blocks come from the Squid too, with no row lost or double.
    s.asked.length = 0;
    const t = await txids(s);
    expect(s.asked).toEqual(['transactions 20', 'transactions 59']);
    expect(t.map((r) => Number(r.blockNumber))).toEqual(range(10, 69));
  });
}

test('a bad tail comes from the Squid, up to the cursor', async () => {
  cdn({ bad: ['tail/59'] });
  const s = squid();
  expect(blocks((await events(s)).commitments)).toEqual(range(10, 59));
  expect(s.asked[0]).toBe('commitments 50');
});

test('three bad files, a bad head, or a gap: the Squid for everything', async () => {
  const gap = (name: string) => (name === 'head.json' ? JSON.stringify({ ...head, chunks: head.chunks.filter((_, i) => i !== 1) }) : fileOf(name));
  for (const broken of [{ bad: ['chunks/1', 'chunks/3', 'chunks/4'] }, { bad: ['head.json'] }, { files: gap }]) {
    cdn(broken);
    const s = squid();
    const e = await events(s);
    expect(blocks(e.commitments)).toEqual(range(10, 69));
    expect(s.asked).toContain('commitments 0');
  }
});

test('a later sync from a block asks only for the files after it', async () => {
  const asked = cdn();
  expect(blocks((await events(squid(), 45)).commitments)).toEqual(range(45, 59));
  expect(asked).toEqual(['head.json', 'chunks/4', 'tail/59']);
});

// A block that is saved and not read hides a payment.
test('the RPC scan starts after the copy, only when each event up to there is written', async () => {
  const saved = async (o: { files?: object; last?: number; invalid?: number; pending?: boolean } = {}) => {
    cdn(o.files);
    await events(squid());
    let block = o.last;
    const engine = { getLastSyncedBlock: async () => block, setLastSyncedBlock: async (_v: string, _c: object, b: number) => void (block = b) };
    const tree = { getFirstInvalidMerklerootTree: () => o.invalid, hasPendingWrites: () => o.pending ?? false };
    await keepCopyEnd(engine, tree, 'V2', ETH);
    const first = block;
    // One QuickSync gives one block: the next one has its own.
    block = undefined;
    await keepCopyEnd(engine, tree, 'V2', ETH);
    expect(block).toBeUndefined();
    return first;
  };
  expect(await saved()).toBe(59);
  // The Squid gave a file's blocks: it can be behind them.
  expect(await saved({ files: { bad: ['chunks/2'] } })).toBeUndefined();
  expect(await saved({ files: { bad: ['tail/59'] } })).toBeUndefined();
  // A cursor after the last file.
  expect(await saved({ files: { files: (name: string) => (name === 'head.json' ? JSON.stringify({ ...head, cursor: 100 }) : fileOf(name)) } })).toBeUndefined();
  expect(await saved({ last: 40 })).toBe(59);
  expect(await saved({ last: 80 })).toBe(80);
  expect(await saved({ invalid: 0 })).toBeUndefined();
  expect(await saved({ pending: true })).toBeUndefined();
  expect(await saved({ files: { bad: ['head.json'] } })).toBeUndefined();
  const noNullifiers = (name: string) => (name === 'chunks/2' ? gzipSync(JSON.stringify({ ...between(20, 29), nullifiers: undefined })) : fileOf(name));
  expect(await saved({ files: { files: noNullifiers } })).toBeUndefined();
});

// None for Sepolia: RAILGUN would store an array with 11 million places. None for a chain with no copy.
test('a new wallet gets a block well before the cursor as its creation block, and none when the copy does not answer', async () => {
  const networks = [{ name: 'Ethereum', chain: ETH }, { name: 'BNBChain', chain: { type: 0, id: 56 } }, { name: 'Hardhat', chain: { type: 0, id: 31337 } }, { name: 'Ethereum_Sepolia', chain: { type: 0, id: 11155111 } }];
  cdn({ files: () => JSON.stringify({ ...head, cursor: 112_000 }) });
  expect(await copyCursors(networks)).toEqual({ Ethereum: 100_000, BNBChain: 100_000 });
  cdn();
  expect(await copyCursors(networks)).toEqual({});
  cdn({ bad: ['head.json'] });
  expect(await copyCursors(networks)).toEqual({});
});

test('after a root that the contract refused: the Squid for everything, and no creation block', async () => {
  const asked = cdn();
  const s = squid();
  distrustCopy(1);
  expect(blocks((await events(s)).commitments)).toEqual(range(10, 69));
  expect((await txids(s)).length).toBe(60);
  expect(await copyCursors([{ name: 'Ethereum', chain: ETH }])).toEqual({});
  expect(asked).toEqual([]);
});

test('the number of workers: the threads minus 2, from 1 to 8', () => {
  expect([undefined, 1, 2, 3, 4, 10, 12, 32].map(poolSize)).toEqual([1, 1, 1, 1, 2, 8, 8, 8]);
});
