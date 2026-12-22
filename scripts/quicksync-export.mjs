// Copies a network's RAILGUN history from RAILGUN's Squid into QuickSync files for R2: sealed
// chunks (gzipped JSON, about 5 MB each), one tail (NDJSON) and `head.json`. The engine reads them
// instead of the Squid (`packages/engine/src/quick-sync-r2.ts`).
//
//   node scripts/quicksync-export.mjs [network] [outDir]        writes the files
//   node scripts/quicksync-export.mjs [network] [outDir] --upload <bucket>   and puts them in R2
//
// The rows are the Squid's rows as RAILGUN's own queries ask for them, so the engine formats them
// with RAILGUN's own code. Base has no Squid: its rows come from the RAILGUN contract's logs
// (`apps/quicksync/src/base.ts`), about 5,000 requests to free RPCs for the old blocks.
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const { print } = require('graphql');
const wallet = join(require.resolve('@railgun-community/wallet'), '..', 'services', 'railgun');
const events = require(join(wallet, 'quick-sync', 'V2', 'graphql', 'index.js'));
const txids = require(join(wallet, 'railgun-txids', 'graphql', 'index.js'));

const NETWORKS = {
  ethereum: { dir: 'eth', squid: 'squid-railgun-ethereum-v2', finality: 64 },
  sepolia: { dir: 'sepolia', squid: 'squid-railgun-eth-sepolia-v2', finality: 64 },
  arbitrum: { dir: 'arb', squid: 'squid-railgun-arbitrum-v2', finality: 1200 },
  polygon: { dir: 'polygon', squid: 'squid-railgun-polygon-v2', finality: 256 },
  bsc: { dir: 'bsc', squid: 'squid-railgun-bsc-v2', finality: 256 },
  base: { dir: 'base', fromBlock: 50224711 },
};
const PAGE = 10000;
const CHUNK_BYTES = 5 * 1024 * 1024; // compressed
const KINDS = ['commitments', 'nullifiers', 'unshields', 'transactions'];

const [name = 'ethereum', outRoot = 'quicksync-out'] = process.argv.slice(2).filter((a, i, all) => !a.startsWith('--') && all[i - 1] !== '--upload');
const bucket = process.argv.includes('--upload') ? process.argv[process.argv.indexOf('--upload') + 1] : undefined;
const net = NETWORKS[name];
if (!net) throw new Error(`unknown network ${name}: ${Object.keys(NETWORKS).join(', ')}`);
const url = `https://rail-squid.squids.live/${net.squid}/graphql`;

// RAILGUN's own Poseidon (WASM): about seven times faster than the Worker's.
const { poseidon, initPoseidonPromise } = require(join(require.resolve('@railgun-community/engine'), '..', 'utils', 'poseidon.js'));

const gql = async (query, variables) => {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query, variables }) });
      const body = await res.json();
      if (body.errors) throw new Error(JSON.stringify(body.errors));
      return body.data;
    } catch (err) {
      if (attempt === 5) throw err;
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
};

/** All rows of one query, as RAILGUN pages it: by block (`blockNumber_gte`) or by ID (`id_gt`). */
const fetchAll = async (doc, key, byId) => {
  const query = print(doc);
  const rows = new Map();
  let cursor = byId ? '0x00' : '0';
  for (;;) {
    const page = (await gql(query, byId ? { idLow: cursor } : { blockNumber: cursor }))[key];
    for (const row of page) rows.set(row.id, row);
    process.stdout.write(`\r${key}: ${rows.size}`);
    if (page.length < PAGE) break;
    cursor = byId ? page.at(-1).id : page.at(-1).blockNumber;
  }
  process.stdout.write('\n');
  return [...rows.values()];
};

const fromSquid = async () => {
  const { squidStatus } = await gql('{ squidStatus { height } }');
  const data = {
    commitments: await fetchAll(events.CommitmentsDocument, 'commitments'),
    nullifiers: await fetchAll(events.NullifiersDocument, 'nullifiers'),
    unshields: await fetchAll(events.UnshieldsDocument, 'unshields'),
    transactions: await fetchAll(txids.GetRailgunTransactionsAfterGraphIDDocument, 'transactions', true),
  };
  // Each transaction's ID and leaf in the TXID tree, so that a wallet does not calculate them.
  const { txidHashes } = await import('../apps/quicksync/src/txid-hash.ts');
  await initPoseidonPromise;
  for (const tx of data.transactions) Object.assign(tx, txidHashes(tx, poseidon));
  return { cursor: squidStatus.height - net.finality, all: KINDS.flatMap((k) => data[k].map((row) => ({ k, b: Number(row.blockNumber), row }))) };
};

const fromChain = async () => {
  const { RPCS, finalBlock, logsOf, rowsOf } = await import('../apps/quicksync/src/base.ts');
  const cursor = await finalBlock();
  // One RPC for each range here (the cron takes two): `quicksync-check.ts base` compares the result with the contract.
  const parts = [];
  for (let f = net.fromBlock; f <= cursor; ) {
    const old = f < cursor - 13_000_000; // the first RPC does not keep these
    const to = Math.min(f + (old ? 1000 : 50000) - 1, cursor);
    parts.push({ from: f, to, rpcs: old ? RPCS.slice(1) : RPCS });
    f = to + 1;
  }
  let done = 0;
  const queue = parts.values();
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (const p of queue) {
      for (let attempt = 1; !p.logs; attempt++) {
        p.logs = await logsOf(p.from, p.to, 1, p.rpcs).catch((err) => { if (attempt === 20) throw err; });
      }
      if (++done % 100 === 0) console.log(`${done} of ${parts.length} block ranges`);
    }
  }));
  return { cursor, all: rowsOf(parts.flatMap((p) => p.logs)) };
};

const started = Date.now();
const { cursor, all } = await (net.squid ? fromSquid() : fromChain());
console.log(`download: ${((Date.now() - started) / 1000).toFixed(0)} s, ${all.length} rows, cursor ${cursor}`);

// Every row up to the cursor, in block order. A sort is stable, so each kind keeps the Squid's order.
const rows = all
  .filter((r) => r.b <= cursor)
  .sort((a, b) => a.b - b.b);

const out = join(outRoot, net.dir);
mkdirSync(join(out, 'chunks'), { recursive: true });
mkdirSync(join(out, 'tail'), { recursive: true });

const chunks = [];
let ratio = 0.4; // compressed / raw, measured again at each seal
let open = { fromBlock: net.fromBlock ?? rows[0].b, rows: [], bytes: 0 };
const seal = (toBlock) => {
  const body = { fromBlock: open.fromBlock, toBlock };
  for (const k of KINDS) body[k] = [];
  for (const r of open.rows) body[r.k].push(r.row);
  const raw = Buffer.from(JSON.stringify(body));
  const gz = gzipSync(raw, { level: 9 });
  ratio = gz.length / raw.length;
  const sha256 = createHash('sha256').update(gz).digest('hex');
  const file = `chunks/${String(chunks.length).padStart(4, '0')}-${sha256.slice(0, 16)}.json.gz`;
  writeFileSync(join(out, file), gz);
  chunks.push({ file, fromBlock: open.fromBlock, toBlock, bytes: gz.length, sha256 });
  console.log(`${file}: blocks ${open.fromBlock}-${toBlock}, ${open.rows.length} rows, ${(gz.length / 1e6).toFixed(1)} MB`);
  open = { fromBlock: toBlock + 1, rows: [], bytes: 0 };
};
for (let i = 0; i < rows.length; i++) {
  open.rows.push(rows[i]);
  open.bytes += JSON.stringify(rows[i].row).length;
  const blockEnds = i + 1 === rows.length || rows[i + 1].b !== rows[i].b;
  if (blockEnds && open.bytes * Math.max(ratio, 0.24) >= CHUNK_BYTES) seal(rows[i].b); // MIN_RATIO in the Worker
}

// What is left is the tail: one row on each line, so the cron can add rows with a string join.
const tailFile = `tail/${cursor}.ndjson`;
writeFileSync(join(out, tailFile), open.rows.map((r) => JSON.stringify([r.k, r.row])).join('\n'));
// `ratio` (compressed / raw, of the last seal) lets the cron estimate when the tail is full.
const head = { cursor, ratio, chunks, tail: { file: tailFile, fromBlock: open.fromBlock, toBlock: cursor } };
writeFileSync(join(out, 'head.json'), JSON.stringify(head, null, 1));
console.log(`tail: ${open.rows.length} rows; ${chunks.length} chunks, ${(chunks.reduce((s, c) => s + c.bytes, 0) / 1e6).toFixed(1)} MB`);

if (bucket) {
  // Data files first and head.json last, so that head.json never names a file that is not there.
  // The shell splits the arguments, so the values with spaces are quoted.
  const put = (file, type, cache) =>
    execFileSync('bunx', ['wrangler', 'r2', 'object', 'put', `${bucket}/${net.dir}/${file}`, '--file', join(out, file), '--content-type', `"${type}"`, '--cache-control', `"${cache}"`, '--remote'], { stdio: 'inherit', shell: true });
  const immutable = 'public, max-age=31536000, immutable';
  for (const c of chunks) put(c.file, 'application/gzip', immutable);
  put(tailFile, 'text/plain; charset=utf-8', immutable); // Cloudflare compresses text/plain, not x-ndjson
  put('head.json', 'application/json', 'public, max-age=60');
  console.log(`uploaded to ${bucket}/${net.dir}`);
}
