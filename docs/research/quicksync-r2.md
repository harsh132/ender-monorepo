# QuickSync from R2 (spike, 2026-12-01)

Question: can Ender serve RAILGUN's QuickSync data from its own copy in Cloudflare R2, and is a first sync faster?

## Design

- `scripts/quicksync-export.mjs` copies a network's history from RAILGUN's Squid with RAILGUN's own queries (commitments, nullifiers, unshields, TXID transactions), up to the Squid's height minus a finality depth (64 blocks on Ethereum). It writes sealed chunks (gzipped JSON, about 5 MB each, cut at a block boundary), one tail (NDJSON, one `[kind, row]` on each line) and `head.json` (the cursor, and each part's file, block range, size and SHA-256). With `--upload <bucket>`, it puts the data files first and `head.json` last.
- `packages/engine/src/quick-sync-r2.ts` stands in for the Squid's GraphQL SDK inside RAILGUN's `quickSyncEventsGraphV2` and `quickSyncRailgunTransactionsV2` (two build patches, `packages/engine/build.mjs`). RAILGUN's code still pages, removes duplicates and formats the rows. The reader checks that the parts join with no gap, sends a block after the cursor and the TXIDs after the copy to the Squid, and uses the Squid when anything fails.
- Bucket: `ender-quicksync`, public on `https://sync.ender.money` (a custom domain, so the Cloudflare cache serves it; `r2.dev` stays on), CORS GET from any origin. Chunks and tails: `public, max-age=31536000, immutable`; `head.json`: `public, max-age=60`.

## Results (Ethereum)

| | |
|---|---|
| Rows to block 26531827 | 319,060 commitments, with the nullifiers, unshields and TXIDs: 35 chunks and a tail of 23,056 rows |
| Size | 182 MB compressed (the estimate before the spike was 100 MB); tail 21 MB uncompressed |
| Download of the full history from the Squid (export script, no delays between pages) | 271 s |
| Load of the full history from R2 (`r2.dev`, uncached, on a desktop link) | 15 s |
| The same from `sync.ender.money`, on a desktop link | 138 s with the edge cache empty (before Smart Tiered Cache), 21 s and then 14 s with it full |
| R2 against the Squid for the newest 200,000 blocks (`bun scripts/quicksync-check.ts`) | the same row IDs for each kind |

## Cron Worker

`apps/quicksync` runs every 5 minutes. It gets the Squid's rows after the cursor and up to the Squid's height minus 64 blocks, writes them in a new tail file (`tail/<cursor>.ndjson`), and seals the tail as a chunk when it is about 5 MB compressed (the tail's size × the `ratio` of the last seal). It builds a chunk from the tail's text with no JSON parse, as a Worker has 128 MB. It writes `head.json` last, only if its ETag did not change, and deletes tail files older than 10 minutes. With no new rows, only the cursor moves. One run reads at most 50,000 blocks, so a run after a long stop stays inside 128 MB.

First runs: the first sealed chunk 0035 (5.1 MB, 12 s); a run with no rows moved the cursor; the deployed cron added 24 rows to a new tail. After them, `bun scripts/quicksync-check.ts` gave the same rows as the Squid.

## Custom domain

`sync.ender.money` serves the bucket (`ender.money` zone). A Cache Rule (phase `http_request_cache_settings`, host `sync.ender.money`) makes every file eligible for cache and keeps the files' own TTLs; Smart Tiered Cache is on. The `r2.dev` URL is off. The tails are `text/plain`, as Cloudflare compresses that (brotli) and not `application/x-ndjson`. A cold edge cache is slow: a first sync that misses fetches each chunk from R2 through the edge.

## Engine

`NETWORK=ethereum bun scripts/e2e-private.mjs` in `poc/extension` (Chrome for Testing 151, a new phrase, a fork at block 26532259) passed every check. In the offscreen document, the R2 load of the history from block 14737691 took 11.6 s. Ethereum's first scan took about 275 s, from its start to "done" (the run's `firstScan`, 315 s, includes Sepolia's scan first); with the Squid it took about 9 minutes. The run did not use the TXID path: a fork build has no proof-of-innocence checks, so the engine does not sync the TXIDs.

## Other networks (2026-12-02)

Sepolia (`sepolia/`, chain 11155111) and Arbitrum (`arb/`, chain 42161, finality 1,200 blocks) have copies too: Sepolia is 1 chunk (3.1 MB) and a tail, exported in 7 s; Arbitrum is 16 chunks (82 MB) and a tail. `bun scripts/quicksync-check.ts sepolia` and `... arbitrum 2000000` gave the same rows as the Squid for each kind, and `bun scripts/e2e-private.mjs` (a Sepolia fork) passed every check with the R2 load of Sepolia's history in 1.8 s. The Worker keeps all three; its block cap for each run is set for each network (Arbitrum's blocks are many and nearly empty).

## Not tested

- The TXID path in the engine (a run on a real network). The engine asks for the next TXID page only after a full page of 10,000, so the reader fills a short R2 page with the Squid's rows after the copy.
- A phone: 182 MB of JSON parsed in the WebView.
