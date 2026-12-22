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

`apps/quicksync` runs every 5 minutes. It gets the Squid's rows after the cursor and up to the Squid's height minus 64 blocks, writes them in a new tail file (`tail/<cursor>.ndjson`), and seals the tail as a chunk when it is about 5 MB compressed (the tail's size × the `ratio` of the last seal, never less than 0.24: a chunk of spam compresses much more). It builds a chunk from the tail's text with no JSON parse, as a Worker has 128 MB. It writes `head.json` last, only if its ETag did not change, and deletes tail files older than 10 minutes. With no new rows, only the cursor moves. One run reads at most 50,000 blocks, so a run after a long stop stays inside 128 MB.

First runs: the first sealed chunk 0035 (5.1 MB, 12 s); a run with no rows moved the cursor; the deployed cron added 24 rows to a new tail. After them, `bun scripts/quicksync-check.ts` gave the same rows as the Squid.

## Custom domain

`sync.ender.money` serves the bucket (`ender.money` zone). A Cache Rule (phase `http_request_cache_settings`, host `sync.ender.money`) makes every file eligible for cache and keeps the files' own TTLs; Smart Tiered Cache is on. The `r2.dev` URL is off. The tails are `text/plain`, as Cloudflare compresses that (brotli) and not `application/x-ndjson`. A cold edge cache is slow: a first sync that misses fetches each chunk from R2 through the edge.

## Engine

`NETWORK=ethereum bun scripts/e2e-private.mjs` in `poc/extension` (Chrome for Testing 151, a new phrase, a fork at block 26532259) passed every check. In the offscreen document, the R2 load of the history from block 14737691 took 11.6 s. Ethereum's first scan took about 275 s, from its start to "done" (the run's `firstScan`, 315 s, includes Sepolia's scan first); with the Squid it took about 9 minutes. The run did not use the TXID path: a fork build has no proof-of-innocence checks, so the engine does not sync the TXIDs.

## Other networks (2026-12-02)

Sepolia (`sepolia/`, chain 11155111) and Arbitrum (`arb/`, chain 42161, finality 1,200 blocks) have copies too: Sepolia is 1 chunk (3.1 MB) and a tail, exported in 7 s; Arbitrum is 16 chunks (82 MB) and a tail. `bun scripts/quicksync-check.ts sepolia` and `... arbitrum 2000000` gave the same rows as the Squid for each kind, and `bun scripts/e2e-private.mjs` (a Sepolia fork) passed every check with the R2 load of Sepolia's history in 1.8 s. The Worker keeps them; its block cap for each run is set for each network (Arbitrum's blocks are many and nearly empty).

Polygon (`polygon/`, chain 137, finality 256 blocks) was added on 2026-12-13: 12 chunks and a tail (61 MB), 107,586 commitments to block 98960177. `bun scripts/quicksync-check.ts polygon 200000` gave the same rows as the Squid for each kind (269 commitments, 266 nullifiers, 117 unshields, 138 TXIDs), and the full history loaded from R2 in 6.8 s.

BNB Smart Chain (`bsc/`, chain 56, finality 256 blocks) was added on 2026-12-21: 8 chunks and a tail (36 MB), 85,206 commitments to block 140697032, exported in 69 s. `bun scripts/quicksync-check.ts bsc 3000000` gave the same rows as the Squid for each kind, every TXID row has its hashes, and RAILGUN's node accepts the root of the TXID tree. A review compared every row with the Squid, and the contract accepted the roots of both commitment trees. Its last chunk is mostly spam shields: 21 MB of text in 1 MB, a ratio of 0.05. The seal estimate therefore uses at least 0.24, or the tail would grow to about 100 MB before a seal.

## Base (2026-12-11)

RAILGUN's wallet SDK reads Base (chain 8453) from 11.3.5 on, from its own indexer (`base-indexer.railgun.org`) and not from a Squid. On 2026-12-11 that server had no certificate for its name and gave 404 on port 80: it was down for every client. So the copy (`base/`) comes from the logs of the RAILGUN contract, written in the shapes that RAILGUN's `projectBlocks` gives its V2 formatters. Base has few events: 605 commitments, 293 nullifiers and 146 unshields to block 68975048, in one tail and no chunk.

Checks of the copy:

- The merkle root and the number of leaves are the contract's at the cursor's block (`bun scripts/quicksync-check.ts base`).
- RAILGUN's QuickSync formatters on these rows gave the same events as the engine's own log decoder on the same logs: 358 commitment batches, 293 nullifiers, 146 unshields, no difference but the timestamp, which the log decoder does not have.
- It is not compared with RAILGUN's indexer, which was down.

Free RPCs refuse many requests from Cloudflare's addresses (publicnode and drpc gave "rate limit"), so the Worker has six, and takes the first two that answer.

## Sotto's first read on Sepolia (2026-12-11)

Sotto's `scripts/wallet-e2e.mjs` with `SCAN=1` (a new wallet, real Sepolia, SDK 11.3.5, through Nox): the R2 load took 2.2 s and the first balance read was done 46 s and 55 s after the script's start, in two runs. With the Squid it was 273 s.

The TXID path ran there for the first time. The TXID rows from R2 are the Squid's, field by field and in the same order (5,374 rows). The engine stopped at row 4,188: the verification hash that RAILGUN's Squid gives for it (block 11816741) does not follow from the row before. The Squid's own rows have that break, so a read without R2 stops there too.

## A faster first scan (2026-12-16)

The real extension build, Chrome for Testing, an empty wallet, a 12-thread desktop, through Nox. Before: the live copy. After: a copy with the TXID hashes on a local server, so its download is faster than a real one. One scan of Ethereum with the new code and the live copy (no hashes) had its balance ready in 121 s.

| Seconds | Before | After, an imported phrase | After, a new wallet |
|---|---|---|---|
| Ethereum, balance ready | 355 | 131 to 134 | 93 |
| Ethereum, then the TXIDs | 568 to 610 | 56 to 57 | 58 |
| Arbitrum, balance ready | 159 | 68 | 52 |
| Arbitrum, then the TXIDs | 255 | 27 | 29 |
| Polygon, balance ready | 116 | 48 | 32 |
| Polygon, then the TXIDs | not measured | not measured | 22 |

- The engine's store for the three networks: 5.2 GB before, 3.7 GB after.
- The copy: the hashes add about 11 MB to Ethereum's sealed files (192 MB, then 203 MB).
- CPU while the notes are decrypted: 66 to 79% of the computer for about 45 s. A timer in another program was at most 58 ms late.
- The node accepted the roots of every TXID tree that the new hashes make: 163,907, 75,199 and 56,385 transactions.
- The hashes of Ethereum's five full trees were 8 s of the 93 s. After these measurements they moved behind the balance (below).
- `bun scripts/e2e-private.mjs sponsor` passed, with the workers on for each scan.

### The finished trees after the balance

The same build with and without the change, two times each, one after the other, with a new wallet on Ethereum. The computer was slower than for the table above, and the local copy was some hours old, so compare the two columns only.

| Seconds | Trees first | Balance first |
|---|---|---|
| From the copy's load to the balance | 120, 120 | 101, 102 |
| Then the check of the five finished trees | (before the balance) | 19 to 20 |
| Balance and TXIDs ready, from the start of the scan | 200, 217 | 199, 218 |

Finished trees in R2 are not built: about 11 MB more download on Ethereum, and the root of a ready-made tree does not prove that the copy has each note.

A copy with one wrong note hash in Ethereum's first tree: the check found it 4 to 5 s after the balance showed. The wallet cleared the network's data (40 to 55 s) and read the notes again. With a second good copy as the source, the balance was right again 3 minutes after the check, and the TXID sync passed. From the Squid the same read took about 10 minutes in one run; in another run the Squid answered 502 and then failed, and the scan ended with an error until the next try. The network shows as "done" while the notes are read again.

Base's copy is 17 to 24 minutes behind the chain's tip. That is the age of Base's final block, which the Worker waits for. An earlier note of "3.6 hours" was wrong: it counted 2 s for each block, and Base makes about five blocks in a second.

## Not tested

- An old wallet with real notes on a mainnet, with the workers (the notes in the tests come from RAILGUN's own encryption, and from a fork of Sepolia).
- A computer with few threads or little memory. The TXID rows now load together with the events.

- A phone: 182 MB of JSON parsed in the WebView.
