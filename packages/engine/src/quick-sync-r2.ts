/**
 * QuickSync from Ender's copy of RAILGUN's Squid in R2 (`scripts/quicksync-export.mjs`): sealed
 * chunks, one tail and `head.json`, on a CDN. It stands in for the Squid's GraphQL SDK inside
 * RAILGUN's own QuickSync functions (the build patches them, `../build.mjs`), so RAILGUN's code
 * still pages, removes duplicates and formats the rows. Anything that fails goes to the Squid.
 * Base has no Squid: its copy comes from the chain (`apps/quicksync/src/base.ts`).
 */

type Row = { id: string; blockNumber: string } & Record<string, unknown>;
type Kind = 'commitments' | 'nullifiers' | 'unshields' | 'transactions';
type Part = { file: string; fromBlock: number; toBlock: number };
type Head = { cursor: number; chunks: Part[]; tail: Part };
type Sdk = Record<string, (vars: Record<string, string>) => Promise<Record<string, Row[]>>>;

/** The R2 folder of each chain ID. A chain that is not here uses the Squid. */
const BASES: Record<number, string> = {
  1: 'https://sync.ender.money/eth',
  11155111: 'https://sync.ender.money/sepolia',
  42161: 'https://sync.ender.money/arb',
  137: 'https://sync.ender.money/polygon',
  8453: 'https://sync.ender.money/base',
};
/** Networks whose copy has no TXID rows: RAILGUN has no TXID source for Base. */
const NO_TXIDS = [8453];
const PAGE = 10000;
const EVENT_KINDS: Kind[] = ['commitments', 'nullifiers', 'unshields'];

const base = (chain: { type: number; id: number }) => (chain.type === 0 ? BASES[chain.id] : undefined);

const get = async (url: string) => {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`QuickSync R2: ${res.status} for ${url}`);
  return res;
};

/** The rows of `kinds` from `fromBlock` to the copy's cursor. */
const load = async (root: string, fromBlock: number, kinds: Kind[]) => {
  const head: Head = await (await get(`${root}/head.json`)).json();
  // The parts must join with no gap, or the engine would miss events and not know it.
  let next = head.chunks[0]?.fromBlock ?? head.tail.fromBlock;
  for (const part of [...head.chunks, head.tail]) {
    if (part.fromBlock !== next) throw new Error(`QuickSync R2: gap before ${part.file}`);
    next = part.toBlock + 1;
  }
  const chunks = head.chunks.filter((c) => c.toBlock >= fromBlock);
  const [tail, ...bodies] = await Promise.all([
    get(`${root}/${head.tail.file}`).then((r) => r.text()),
    ...chunks.map(async (c) => {
      const gz = (await get(`${root}/${c.file}`)).body!.pipeThrough(new DecompressionStream('gzip'));
      return JSON.parse(await new Response(gz).text()) as Record<Kind, Row[]>;
    }),
  ]);
  const rows = Object.fromEntries(kinds.map((k) => [k, [] as Row[]])) as Record<Kind, Row[]>;
  const keep = (k: Kind, row: Row) => {
    if (rows[k] && Number(row.blockNumber) >= fromBlock) rows[k].push(row);
  };
  for (const body of bodies) for (const k of kinds) for (const row of body[k]) keep(k, row);
  for (const line of tail.split('\n')) {
    if (!line) continue;
    const [k, row] = JSON.parse(line) as [Kind, Row];
    keep(k, row);
  }
  return { cursor: head.cursor, rows };
};

/** For `quickSyncEventsGraphV2`: the events from R2, and the Squid for blocks after the copy. */
export const r2EventsSdk = async (chain: { type: number; id: number }, startingBlock: number, squid: () => Sdk): Promise<Sdk> => {
  const root = base(chain);
  if (!root) return squid();
  try {
    const started = Date.now();
    const { cursor, rows } = await load(root, startingBlock, EVENT_KINDS);
    console.log(`QuickSync R2: chain ${chain.id} from block ${startingBlock} to ${cursor} in ${Date.now() - started} ms`);
    // RAILGUN asks again from the last row's block only when a page has exactly PAGE rows: then
    // it gets the same rows again and removes them as duplicates.
    const query = (k: Kind, name: string) => async (vars: Record<string, string>) => {
      const from = Number(vars.blockNumber);
      if (from > cursor) return squid()[name]!(vars);
      return { [k]: rows[k].filter((r) => Number(r.blockNumber) >= from) };
    };
    return { Commitments: query('commitments', 'Commitments'), Nullifiers: query('nullifiers', 'Nullifiers'), Unshields: query('unshields', 'Unshields') };
  } catch (err) {
    console.warn(`QuickSync R2 failed, using the Squid: ${String(err)}`);
    return squid();
  }
};

/**
 * For `quickSyncEventsRainderV2` (Base, from wallet SDK 11.3.5 on): the events from R2, in the shapes
 * of RAILGUN's `projectBlocks`. `indexer` asks RAILGUN's own Base indexer.
 */
export const r2BaseEvents = async (startingBlock: number, indexer: () => Promise<Record<string, Row[]>>): Promise<Record<string, Row[]>> => {
  try {
    const started = Date.now();
    const { cursor, rows } = await load(BASES[8453]!, startingBlock, EVENT_KINDS);
    console.log(`QuickSync R2: chain 8453 from block ${startingBlock} to ${cursor} in ${Date.now() - started} ms`);
    return rows;
  } catch (err) {
    console.warn(`QuickSync R2 failed, using RAILGUN's Base indexer: ${String(err)}`);
    return indexer();
  }
};

/** The TXID rows of the latest load, kept while the engine pages through them. */
let txids: { chainId: number; fromBlock: number; rows: Row[] } | undefined;

/** The block of a RAILGUN transaction's graph ID: its first 32 bytes. */
const blockOfGraphId = (id: string) => (id.length >= 66 ? parseInt(id.slice(2, 66), 16) : 0);

/** For `quickSyncRailgunTransactionsV2`: pages of PAGE rows from R2, then the Squid. */
export const r2TxidsSdk = async (chain: { type: number; id: number }, idLow: string | undefined, squid: () => Sdk): Promise<Sdk> => {
  const root = base(chain);
  if (!root || NO_TXIDS.includes(chain.id)) return squid();
  const fromBlock = blockOfGraphId(idLow ?? '0x00');
  try {
    if (!txids || txids.chainId !== chain.id || fromBlock < txids.fromBlock) {
      const { rows } = await load(root, fromBlock, ['transactions']);
      // RAILGUN's query orders by ID; an ID starts with the block, so this is block order too.
      txids = { chainId: chain.id, fromBlock, rows: rows.transactions.sort((a, b) => (a.id < b.id ? -1 : 1)) };
    }
  } catch (err) {
    console.warn(`QuickSync R2 (TXIDs) failed, using the Squid: ${String(err)}`);
    txids = undefined;
    return squid();
  }
  const rows = txids.rows;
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
