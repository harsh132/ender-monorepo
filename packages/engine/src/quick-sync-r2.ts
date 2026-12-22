/**
 * QuickSync from Ender's copy of RAILGUN's Squid in R2 (`scripts/quicksync-export.mjs`): sealed
 * chunks, one tail and `head.json`, on a CDN. It stands in for the Squid's GraphQL SDK inside
 * RAILGUN's own QuickSync functions (the build patches them, `../build.mjs`), so RAILGUN's code
 * still pages, removes duplicates and formats the rows. A file that fails comes from the Squid, for its
 * blocks only; when too many fail, or `head.json`, everything comes from the Squid. Base has no
 * Squid: its copy comes from the chain (`apps/quicksync/src/base.ts`).
 */

type Row = { id: string; blockNumber: string } & Record<string, unknown>;
type Kind = 'commitments' | 'nullifiers' | 'unshields' | 'transactions';
type Part = { file: string; fromBlock: number; toBlock: number };
type Head = { cursor: number; chunks: Part[]; tail: Part };
type Sdk = Record<string, (vars: Record<string, string>) => Promise<Record<string, Row[]>>>;

const HOST = process.env.QUICKSYNC_URL || 'https://sync.ender.money';
/** The R2 folder of each chain ID. A chain that is not here uses the Squid. */
const BASES: Record<number, string> = {
  1: `${HOST}/eth`,
  11155111: `${HOST}/sepolia`,
  42161: `${HOST}/arb`,
  137: `${HOST}/polygon`,
  56: `${HOST}/bsc`,
  8453: `${HOST}/base`,
};
/** Networks whose copy has no TXID rows: RAILGUN has no TXID source for Base. */
const NO_TXIDS = [8453];
const PAGE = 10000;
const EVENT_KINDS: (keyof typeof QUERIES)[] = ['commitments', 'nullifiers', 'unshields'];

const base = (chain: { type: number; id: number }) => (chain.type === 0 ? BASES[chain.id] : undefined);

/** The contract refused a tree that the copy's notes make: until the next start, RAILGUN's own source gives everything. */
export const distrustCopy = (chainId: number): void => {
  delete BASES[chainId];
  if (txids?.chainId === chainId) txids = undefined;
  copyEnds.delete(chainId);
};

/** The last block of a QuickSync whose events all came from the copy, by chain ID, until `keepCopyEnd` takes it. */
const copyEnds = new Map<number, number>();

type Engine = {
  getLastSyncedBlock(version: string, chain: object): Promise<number | undefined>;
  setLastSyncedBlock(version: string, chain: object, block: number): Promise<void>;
};
type Tree = { getFirstInvalidMerklerootTree(): number | undefined; hasPendingWrites(): boolean };

/**
 * At the end of the engine's QuickSync, with its events written: the scan over the RPC starts after the
 * copy. RAILGUN starts it at the last private transaction, which can be hours old: more requests, and
 * on BNB Smart Chain older logs than a free RPC keeps. The engine's own rule holds: no block is saved
 * while a tree is invalid or a note is not written. Not on a fork: the copy soon passes the fork's block.
 */
export const keepCopyEnd = async (engine: Engine, tree: Tree, version: string, chain: { id: number }): Promise<void> => {
  const end = copyEnds.get(chain.id);
  copyEnds.delete(chain.id);
  if (end === undefined || process.env.ENDER_FORK === '1' || tree.getFirstInvalidMerklerootTree() != null || tree.hasPendingWrites()) return;
  if (end > ((await engine.getLastSyncedBlock(version, chain)) ?? 0)) await engine.setLastSyncedBlock(version, chain, end);
};

/** A response that gives no byte for this long is stopped. */
const IDLE_MS = 20_000;
const TRIES = 2;
/** This many failed files: the copy is not usable, and the Squid gives everything. */
const MAX_FAILED = 3;
/** Files that download at the same time. */
const PARALLEL = 6;

/** A whole file, stopped only when no byte comes for `IDLE_MS`. */
export const getOnce = async (url: string): Promise<Blob> => {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Not only the abort: the race ends the wait even when the stalled read does not see the abort.
  let stalled!: (err: Error) => void;
  const stall = new Promise<never>((_, reject) => (stalled = reject));
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      stalled(new Error(`no data for ${IDLE_MS / 1000} s from ${url}`));
      stop.abort();
    }, IDLE_MS);
  };
  alive();
  try {
    const res = await Promise.race([fetch(url, { signal: stop.signal }), stall]);
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} for ${url}`);
    const reader = res.body.getReader();
    const parts: BlobPart[] = [];
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), stall]);
      if (done) return new Blob(parts);
      parts.push(value as BlobPart);
      alive();
    }
  } finally {
    clearTimeout(timer);
  }
};

/**
 * A whole file. A response can stop with no error (seen on 2026-12-16, in two first scans of
 * Ethereum: 37 of 38 files came, and the scan waited with no end), so each read has a limit, and a
 * file gets a second try before the caller's fallback.
 */
const get = async (url: string): Promise<Blob> => {
  for (let i = 1; ; i++) {
    try {
      return await getOnce(url);
    } catch (err) {
      if (i === TRIES) throw err;
      console.warn(`${String(err)}; trying again`);
    }
  }
};

/** `work` on each item, `PARALLEL` at a time. The results are in the items' order. */
const pooled = async <T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> => {
  const out = new Array<R>(items.length);
  const queue = items.entries();
  let failed = false;
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (const [i, item] of queue) {
      if (failed) return; // the caller has its error: no more downloads
      try {
        out[i] = await work(item);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  }));
  return out;
};

type Rows = Partial<Record<Kind, Row[]>>;

/**
 * The rows of `kinds` from `fromBlock` to the copy's cursor. `other` gives the rows of one file's
 * blocks from another source, when the file fails. A kind that it does not give is in `missing`.
 */
const load = async (root: string, fromBlock: number, kinds: Kind[], other?: (part: Part) => Promise<Rows>) => {
  const head: Head = JSON.parse(await (await get(`${root}/head.json`)).text());
  // The parts must join with no gap, or the engine would miss events and not know it.
  const first = head.chunks[0]?.fromBlock ?? head.tail.fromBlock;
  let next = first;
  for (const part of [...head.chunks, head.tail]) {
    if (part.fromBlock !== next) throw new Error(`QuickSync R2: gap before ${part.file}`);
    next = part.toBlock + 1;
  }
  if (head.cursor !== next - 1) throw new Error(`QuickSync R2: the files end at ${next - 1}, not at the cursor ${head.cursor}`);
  const readChunk = async (part: Part): Promise<Rows> => {
    const gz = (await get(`${root}/${part.file}`)).stream().pipeThrough(new DecompressionStream('gzip'));
    return JSON.parse(await new Response(gz).text()) as Rows;
  };
  const readTail = async (part: Part): Promise<Rows> => {
    const rows: Rows = { commitments: [], nullifiers: [], unshields: [], transactions: [] };
    for (const line of (await (await get(`${root}/${part.file}`)).text()).split('\n')) {
      if (!line) continue;
      const [k, row] = JSON.parse(line) as [Kind, Row];
      rows[k]?.push(row);
    }
    return rows;
  };
  let failed = 0;
  const parts = [...head.chunks.filter((c) => c.toBlock >= fromBlock), head.tail];
  const bodies = await pooled(parts, async (part) => {
    try {
      return await (part === head.tail ? readTail(part) : readChunk(part));
    } catch (err) {
      if (!other || ++failed >= MAX_FAILED) throw err;
      console.warn(`${String(err)}; blocks ${part.fromBlock} to ${part.toBlock} come from the Squid`);
      return other(part);
    }
  });
  const rows = Object.fromEntries(kinds.map((k) => [k, [] as Row[]])) as Record<Kind, Row[]>;
  const missing = new Set<Kind>();
  for (const body of bodies) {
    for (const k of kinds) {
      if (!body[k]) missing.add(k);
      for (const row of body[k] ?? []) if (Number(row.blockNumber) >= fromBlock) rows[k].push(row);
    }
  }
  // All from the copy: the Squid can be behind the file's blocks, and its answer does not say so.
  const complete = failed === 0 && !kinds.some((k) => k !== 'transactions' && missing.has(k));
  return { cursor: head.cursor, rows, missing, whole: fromBlock <= first, complete };
};

/** The Squid's rows of one kind in a part's blocks, in pages as RAILGUN asks for them. `from`: the query's start, for the first page and after a row. */
const squidRows = async (part: Part, page: (from: string) => Promise<Row[]>, from: (row?: Row) => string): Promise<Row[]> => {
  const rows = new Map<string, Row>();
  for (let start = from(); ; ) {
    const got = await page(start);
    for (const row of got) if (Number(row.blockNumber) <= part.toBlock) rows.set(row.id, row);
    if (got.length < PAGE || Number(got.at(-1)!.blockNumber) > part.toBlock) return [...rows.values()];
    start = from(got.at(-1));
  }
};

const QUERIES = { commitments: 'Commitments', nullifiers: 'Nullifiers', unshields: 'Unshields' } as const;

/** The fields of the copy's TXID rows that give their links. */
type TxidRow = Row & {
  transactionHash: string;
  commitments: string[];
  utxoTreeOut: string | number;
  utxoBatchStartPositionOut: string | number;
  hasUnshield: boolean;
  unshieldToken: { tokenType: string; tokenAddress: string; tokenSubID: string };
  unshieldToAddress: string;
  unshieldValue: string;
  railgunTxid?: string;
};
type UnshieldRow = Row & { transactionHash: string; to: string; token: TxidRow['unshieldToken']; amount: string; fee: string; railgunTxid?: string };

/**
 * Writes each RAILGUN transaction's ID on its commitments and its unshield. The engine's TXID sync does
 * this later, with a read and a write for each one; it skips those that are written here
 * (`./fast-trees.ts`). The same rules as in the engine's `handleNewRailgunTransactionsV2`.
 */
const link = (rows: Record<Kind, Row[]>): void => {
  const at = (tree: unknown, position: unknown) => Number(tree) * 65536 + Number(position);
  const commitments = new Map(rows.commitments.map((c) => [at(c.treeNumber, c.treePosition), c]));
  const unshields = new Map<string, UnshieldRow[]>();
  for (const u of rows.unshields as UnshieldRow[]) {
    const of = unshields.get(u.transactionHash);
    if (of) of.push(u);
    else unshields.set(u.transactionHash, [u]);
  }
  for (const tx of rows.transactions as TxidRow[]) {
    const { railgunTxid } = tx;
    if (!railgunTxid) continue;
    // The last commitment of a transaction with an unshield is the unshield: it is not in the tree.
    const count = tx.commitments.length - (tx.hasUnshield ? 1 : 0);
    for (let i = 0; i < count; i++) {
      const c = commitments.get(at(tx.utxoTreeOut, tx.utxoBatchStartPositionOut) + i);
      if (c) c.railgunTxid = railgunTxid;
    }
    if (!tx.hasUnshield) continue;
    const token = tx.unshieldToken;
    const event = unshields.get(tx.transactionHash)?.find((u) =>
      !u.railgunTxid &&
      u.token.tokenType === token.tokenType &&
      u.token.tokenAddress.toLowerCase() === token.tokenAddress.toLowerCase() &&
      BigInt(u.token.tokenSubID) === BigInt(token.tokenSubID) &&
      u.to.toLowerCase() === tx.unshieldToAddress.toLowerCase() &&
      BigInt(u.amount) + BigInt(u.fee) === BigInt(tx.unshieldValue));
    if (event) event.railgunTxid = railgunTxid;
  }
};

/** The TXID rows of the latest load, kept while the engine pages through them. */
let txids: { chainId: number; fromBlock: number; rows: Row[] } | undefined;
/** RAILGUN's query orders by ID; an ID starts with the block, so this is block order too. */
const keepTxids = (chainId: number, fromBlock: number, rows: Row[]): void => {
  txids = { chainId, fromBlock, rows: rows.sort((a, b) => (a.id < b.id ? -1 : 1)) };
};

/** For `quickSyncEventsGraphV2`: the events from R2, and the Squid for blocks after the copy. */
export const r2EventsSdk = async (chain: { type: number; id: number }, startingBlock: number, squid: () => Sdk): Promise<Sdk> => {
  const root = base(chain);
  copyEnds.delete(chain.id);
  if (!root) return squid();
  try {
    const started = Date.now();
    const eventsOf = async (part: Part): Promise<Rows> => {
      const sdk = squid();
      const of = (k: keyof typeof QUERIES) =>
        squidRows(part, async (blockNumber) => (await sdk[QUERIES[k]]!({ blockNumber }))[k]!, (row) => String(row?.blockNumber ?? part.fromBlock));
      return { commitments: await of('commitments'), nullifiers: await of('nullifiers'), unshields: await of('unshields') };
    };
    // The TXIDs with the events: they are in the same files, and the events need their links.
    const withTxids = !NO_TXIDS.includes(chain.id);
    const { cursor, rows, missing, whole, complete } = await load(root, startingBlock, withTxids ? [...EVENT_KINDS, 'transactions'] : EVENT_KINDS, eventsOf);
    if (withTxids) {
      link(rows);
      // With a gap, the TXID sync loads them again, and has its own Squid for a file that fails.
      if (missing.has('transactions')) txids = undefined;
      else keepTxids(chain.id, whole ? 0 : startingBlock, rows.transactions);
    }
    if (complete) copyEnds.set(chain.id, cursor);
    console.log(`QuickSync R2: chain ${chain.id} from block ${startingBlock} to ${cursor} in ${Date.now() - started} ms`);
    // RAILGUN asks again from the last row's block only when a page has exactly PAGE rows: then
    // it gets the same rows again and removes them as duplicates.
    const query = (k: Kind, name: string) => async (vars: Record<string, string>) => {
      const from = Number(vars.blockNumber);
      if (from > cursor) return squid()[name]!(vars);
      return { [k]: rows[k].filter((r) => Number(r.blockNumber) >= from) };
    };
    return Object.fromEntries(EVENT_KINDS.map((k) => [QUERIES[k], query(k, QUERIES[k])]));
  } catch (err) {
    console.warn(`QuickSync R2 failed, using the Squid: ${String(err)}`);
    return squid();
  }
};

/**
 * A phrase is at most 10 minutes old when the wallet opens (`NEW_PHRASE_MS` in the extension), and by
 * then another device can have it and a note. The copy of Arbitrum is 5 minutes behind the chain and
 * Polygon's 8, so its cursor alone can be newer than the phrase. No network makes more than 10 blocks in a second: these
 * are 20 minutes at that speed. On a slower network they are some more notes to try.
 */
const PHRASE_BLOCKS = 12_000;
/**
 * RAILGUN keeps these blocks in an array with the chain ID as the index, in the wallet's encrypted
 * row. With Sepolia's ID (11155111) that row had 11 MB, and each read of it stopped the wallet's page
 * for 4 to 8 s. So Sepolia has no creation block: its whole history is short.
 */
const MAX_CHAIN_ID = 100_000;

/**
 * A block of each network, by RAILGUN's network name, that is older than a phrase made now: the last
 * one of its copy less `PHRASE_BLOCKS`. A network that does not answer is not there.
 */
export const copyCursors = async (networks: { name: string; chain: { type: number; id: number } }[]): Promise<Record<string, number>> => {
  const found = await Promise.all(networks.map(async ({ name, chain }) => {
    const root = base(chain);
    if (!root || chain.id > MAX_CHAIN_ID) return [];
    try {
      const { cursor } = JSON.parse(await (await getOnce(`${root}/head.json`)).text()) as Head;
      return Number.isSafeInteger(cursor) && cursor > PHRASE_BLOCKS ? [[name, cursor - PHRASE_BLOCKS] as const] : [];
    } catch (err) {
      console.warn(`QuickSync R2: no creation block for ${name}: ${String(err)}`);
      return [];
    }
  }));
  return Object.fromEntries(found.flat());
};

/**
 * For `quickSyncEventsRainderV2` (Base, from wallet SDK 11.3.5 on): the events from R2, in the shapes
 * of RAILGUN's `projectBlocks`. `indexer` asks RAILGUN's own Base indexer.
 */
export const r2BaseEvents = async (startingBlock: number, indexer: () => Promise<Record<string, Row[]>>): Promise<Record<string, Row[]>> => {
  copyEnds.delete(8453);
  if (!BASES[8453]) return indexer();
  try {
    const started = Date.now();
    const { cursor, rows, complete } = await load(BASES[8453], startingBlock, EVENT_KINDS);
    if (complete) copyEnds.set(8453, cursor);
    console.log(`QuickSync R2: chain 8453 from block ${startingBlock} to ${cursor} in ${Date.now() - started} ms`);
    return rows;
  } catch (err) {
    console.warn(`QuickSync R2 failed, using RAILGUN's Base indexer: ${String(err)}`);
    return indexer();
  }
};

/** The block of a RAILGUN transaction's graph ID: its first 32 bytes. */
const blockOfGraphId = (id: string) => (id.length >= 66 ? parseInt(id.slice(2, 66), 16) : 0);

/** For `quickSyncRailgunTransactionsV2`: pages of PAGE rows from R2, then the Squid. */
export const r2TxidsSdk = async (chain: { type: number; id: number }, idLow: string | undefined, squid: () => Sdk): Promise<Sdk> => {
  const root = base(chain);
  if (!root || NO_TXIDS.includes(chain.id)) return squid();
  const fromBlock = blockOfGraphId(idLow ?? '0x00');
  try {
    if (!txids || txids.chainId !== chain.id || fromBlock < txids.fromBlock) {
      const txidsOf = async (part: Part): Promise<Rows> => {
        const sdk = squid();
        // An ID is longer than its block's 32 bytes, so every ID of the first block is after them.
        const start = `0x${part.fromBlock.toString(16).padStart(64, '0')}`;
        return { transactions: await squidRows(part, async (idLow) => (await sdk.GetRailgunTransactionsAfterGraphID!({ idLow })).transactions!, (row) => row?.id ?? start) };
      };
      const { rows } = await load(root, fromBlock, ['transactions'], txidsOf);
      keepTxids(chain.id, fromBlock, rows.transactions);
    }
  } catch (err) {
    console.warn(`QuickSync R2 (TXIDs) failed, using the Squid: ${String(err)}`);
    txids = undefined;
    return squid();
  }
  const rows = txids!.rows;
  return {
    GetRailgunTransactionsAfterGraphID: async (vars) => {
      const low = vars.idLow ?? '0x00';
      let i = 0;
      while (i < rows.length && rows[i]!.id <= low) i++;
      const page = rows.slice(i, i + PAGE);
      if (page.length === PAGE) return { transactions: page };
      // The engine asks for the next page only after a full one, so fill a short R2 page from
      // the Squid, after the copy's last row.
      txids = undefined; // past the copy: free the rows
      const after = page.length ? { ...vars, idLow: page.at(-1)!.id } : vars;
      const more = (await squid().GetRailgunTransactionsAfterGraphID!(after)).transactions ?? [];
      return { transactions: [...page, ...more].slice(0, PAGE) };
    },
  };
};
