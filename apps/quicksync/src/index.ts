/**
 * Keeps Ender's R2 copy of RAILGUN's history up to date: the files of `scripts/quicksync-export.mjs`,
 * which the engine reads in `packages/engine/src/quick-sync-r2.ts`. The source is RAILGUN's Squid, and
 * for Base the chain (`base.ts`). Each cron run, for each network: read `head.json`, get the source's
 * rows after the cursor and up to the source's height minus a finality depth, add them to a new tail
 * file (or seal the tail as a chunk when it is about 5 MB compressed), then write `head.json` only if
 * no other run changed it.
 */
import queries from '../queries.json';
import { finalBlock, logsOf, rowsOf } from './base';
import { txidHashes, type Txid } from './txid-hash';

interface Env {
  BUCKET: R2Bucket;
}
type Kind = 'commitments' | 'nullifiers' | 'unshields' | 'transactions';
type Part = { file: string; fromBlock: number; toBlock: number; bytes?: number; sha256?: string };
type Head = { cursor: number; ratio?: number; chunks: Part[]; tail: Part };
type Row = { id: string; blockNumber: string };

// maxBlocks: the most blocks that one run reads (days of rows), so a run after a long stop stays inside 128 MB.
const NETWORKS = [
  { dir: 'eth', squid: 'squid-railgun-ethereum-v2', finality: 64, maxBlocks: 50000 },
  { dir: 'sepolia', squid: 'squid-railgun-eth-sepolia-v2', finality: 64, maxBlocks: 50000 },
  { dir: 'arb', squid: 'squid-railgun-arbitrum-v2', finality: 1200, maxBlocks: 2000000 },
  { dir: 'polygon', squid: 'squid-railgun-polygon-v2', finality: 256, maxBlocks: 100000 },
  // A block in less than 1 s: 200,000 blocks are about a day. 256 blocks also cover a stop of fast finality.
  { dir: 'bsc', squid: 'squid-railgun-bsc-v2', finality: 256, maxBlocks: 200000 },
  // No Squid: from the chain, up to its final block.
  { dir: 'base', squid: null, finality: 0, maxBlocks: 10000 },
];
const KINDS: Kind[] = ['commitments', 'nullifiers', 'unshields', 'transactions'];
const PAGE = 10000;
const CHUNK_BYTES = 5 * 1024 * 1024; // compressed
/**
 * The lowest compression ratio for the seal estimate. A chunk of spam (BSC's 0007: 21 MB of near-equal
 * shields in 1 MB) gives a ratio near 0.05, and the tail would then seal only at about 100 MB of text.
 */
const MIN_RATIO = 0.24;
/** The most RAILGUN transactions that one run hashes, about 9 ms each. A wallet calculates the others. */
const MAX_HASHES = 100;
const OLD_TAIL_MS = 10 * 60 * 1000; // a client's cached head.json (60 s) can still name it
const IMMUTABLE = 'public, max-age=31536000, immutable';
// Cloudflare compresses text/plain for the client, not application/x-ndjson; a full tail is about 20 MB.
const TAIL_TYPE = 'text/plain; charset=utf-8';

const gql = async (url: string, query: string, variables: Record<string, string> = {}) => {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query, variables }) });
  const body = (await res.json()) as { data?: Record<string, unknown>; errors?: unknown };
  if (!res.ok || body.errors || !body.data) throw new Error(`Squid ${res.status}: ${JSON.stringify(body.errors)}`);
  return body.data;
};

/** The Squid's rows after `cursor` and up to `safe`, as tail lines in block order. */
const newLines = async (url: string, cursor: number, safe: number) => {
  const rows: { k: Kind; b: number; row: Row }[] = [];
  for (const k of KINDS) {
    const byId = k === 'transactions';
    // A TXID's ID starts with its block (32 bytes), so this ID is after every row of the cursor's block.
    let from = byId ? `0x${cursor.toString(16).padStart(64, '0')}${'f'.repeat(128)}` : String(cursor + 1);
    const seen = new Map<string, Row>();
    for (;;) {
      const page = (await gql(url, queries[k], byId ? { idLow: from } : { blockNumber: from }))[k] as Row[];
      for (const row of page) seen.set(row.id, row);
      if (page.length < PAGE || Number(page.at(-1)!.blockNumber) > safe) break;
      from = byId ? page.at(-1)!.id : page.at(-1)!.blockNumber;
    }
    let hashes = 0;
    for (const row of seen.values()) {
      if (Number(row.blockNumber) > safe) continue;
      if (byId && hashes++ < MAX_HASHES) Object.assign(row, txidHashes(row as unknown as Txid));
      rows.push({ k, b: Number(row.blockNumber), row });
    }
  }
  return rows.sort((a, b) => a.b - b.b).map((r) => JSON.stringify([r.k, r.row]));
};

/** The tail lines as a sealed chunk, in the export's format, built from the text with no parse. */
const seal = async (lines: string[], fromBlock: number, toBlock: number) => {
  const parts = Object.fromEntries(KINDS.map((k) => [k, [] as string[]])) as Record<Kind, string[]>;
  for (const line of lines) {
    const k = KINDS.find((kind) => line.startsWith(`["${kind}",`));
    if (!k) throw new Error(`bad tail line: ${line.slice(0, 40)}`);
    parts[k].push(line.slice(k.length + 4, -1));
  }
  const json = `{"fromBlock":${fromBlock},"toBlock":${toBlock},${KINDS.map((k) => `"${k}":[${parts[k].join(',')}]`).join(',')}}`;
  const gz = await new Response(new Blob([json]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
  const sha256 = [...new Uint8Array(await crypto.subtle.digest('SHA-256', gz))].map((x) => x.toString(16).padStart(2, '0')).join('');
  return { gz, sha256, ratio: gz.byteLength / json.length };
};

const sync = async (env: Env, net: (typeof NETWORKS)[number]) => {
  const url = net.squid && `https://rail-squid.squids.live/${net.squid}/graphql`;
  const headObj = await env.BUCKET.get(`${net.dir}/head.json`);
  if (!headObj) throw new Error(`${net.dir}: no head.json; run scripts/quicksync-export.mjs first`);
  const head = (await headObj.json()) as Head;
  const height = url ? ((await gql(url, '{ squidStatus { height } }')) as { squidStatus: { height: number } }).squidStatus.height : await finalBlock();
  const safe = Math.min(height - net.finality, head.cursor + net.maxBlocks);
  if (safe <= head.cursor) return `${net.dir}: at ${head.cursor}, source safe block ${safe}`;

  const lines = url
    ? await newLines(url, head.cursor, safe)
    : rowsOf(await logsOf(head.cursor + 1, safe)).map((r) => JSON.stringify([r.k, r.row]));
  // No new rows: the tail stays as it is, and only its end moves.
  const next: Head = { ...head, cursor: safe, tail: { ...head.tail, toBlock: safe } };
  let note = 'no new rows';
  if (lines.length) {
    const old = await (await env.BUCKET.get(`${net.dir}/${head.tail.file}`))?.text();
    if (old === undefined) throw new Error(`${net.dir}: ${head.tail.file} is missing`);
    // The Worker has 128 MB, and a full tail is about 20 MB: keep few copies of it.
    const added = lines.join('\n');
    const tailFile = `tail/${safe}.ndjson`;
    if ((old.length + added.length) * Math.max(head.ratio ?? 0.25, MIN_RATIO) >= CHUNK_BYTES) {
      const { gz, sha256, ratio } = await seal(old ? [...old.split('\n'), ...lines] : lines, head.tail.fromBlock, safe);
      const file = `chunks/${String(head.chunks.length).padStart(4, '0')}-${sha256.slice(0, 16)}.json.gz`;
      await env.BUCKET.put(`${net.dir}/${file}`, gz, { httpMetadata: { contentType: 'application/gzip', cacheControl: IMMUTABLE } });
      await env.BUCKET.put(`${net.dir}/${tailFile}`, '', { httpMetadata: { contentType: TAIL_TYPE, cacheControl: IMMUTABLE } });
      next.ratio = ratio;
      next.chunks = [...head.chunks, { file, fromBlock: head.tail.fromBlock, toBlock: safe, bytes: gz.byteLength, sha256 }];
      next.tail = { file: tailFile, fromBlock: safe + 1, toBlock: safe };
      note = `${lines.length} rows; sealed ${file} (${(gz.byteLength / 1e6).toFixed(1)} MB)`;
    } else {
      await env.BUCKET.put(`${net.dir}/${tailFile}`, old ? `${old}\n${added}` : added, { httpMetadata: { contentType: TAIL_TYPE, cacheControl: IMMUTABLE } });
      next.tail = { file: tailFile, fromBlock: head.tail.fromBlock, toBlock: safe };
      note = `${lines.length} rows; tail ${((old.length + added.length) / 1e6).toFixed(1)} MB`;
    }
  }
  // Last, and only if no other run wrote head.json since this run read it.
  const written = await env.BUCKET.put(`${net.dir}/head.json`, JSON.stringify(next, null, 1), {
    onlyIf: { etagMatches: headObj.etag },
    httpMetadata: { contentType: 'application/json', cacheControl: 'public, max-age=60' },
  });
  if (!written) return `${net.dir}: head.json changed during the run; nothing moved`;

  const tails = await env.BUCKET.list({ prefix: `${net.dir}/tail/` });
  const stale = tails.objects.filter((o) => o.key !== `${net.dir}/${next.tail.file}` && Date.now() - o.uploaded.getTime() > OLD_TAIL_MS);
  if (stale.length) await env.BUCKET.delete(stale.map((o) => o.key));
  return `${net.dir}: ${head.cursor} -> ${safe}, ${note}`;
};

export default {
  // Awaited, not waitUntil(): a cron run may take minutes, and waitUntil() work stops 30 s after the handler.
  async scheduled(_event, env) {
    await Promise.all(
      NETWORKS.map((net) =>
        sync(env, net).then(console.log, (err) => console.error(`${net.dir}: ${err instanceof Error ? err.stack : String(err)}`)),
      ),
    );
  },
} satisfies ExportedHandler<Env>;
