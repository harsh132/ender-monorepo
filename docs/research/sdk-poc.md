# SDK proof of concept (2026-11-10)

One SDK service, `balances`, ran unchanged in two hosts: Hermes on Android (`poc/mobile`), with the engine in a WebView, and a Chrome extension's offscreen document (`poc/extension`), with the engine in the same document. The test wallet is the Sepolia wallet from Canon's e2e profile. Both hosts showed the same 0zk address and the same balances.

## Mobile

Device: Xiaomi 2107113SI, Android 14, arm64. A debug build, with the JavaScript from Metro over `adb reverse`. The run was by hand through adb (`input`, `logcat`, `run-as`); it is not a script in the repo.

| Check | Result |
|---|---|
| Runtime | Hermes (`HermesInternal` is set), shown on the screen |
| Engine WebAssembly | Poseidon 0.19 ms/hash in the WebView |
| First open, new install | Ready in 76 s, including the quick sync of Sepolia. The 0zk address matches the wallet file. |
| Wallet database on the device | `files/SQLite/wallet.db`, 20,480 bytes: no `SQLite format 3` header, no `CREATE TABLE`, no table name |
| Restart, wrong phrase | `file is not a database` |
| Then the right phrase, on the same screen | Cached balances (4 rows) at 43 ms, the engine's first balances at 3.9 s, ready at 9.7 s. This also exercises the new-connection fix: a cached expo-sqlite connection keeps the key that it got first. |
| Engine store | Not read on the device. Since 2026-11-11 it is on encrypted SQLite: see the last section. |

### Release build

The same checks with `assembleRelease` (signed with the debug key), Metro stopped and `adb reverse` removed. The app is not debuggable (`run-as` refuses it). The APK's `assets/index.android.bundle` starts with `c6 1f bc 03 c1 03 19 1f`, the Hermes bytecode magic number, so Hermes ran precompiled bytecode.

| Check | Result |
|---|---|
| Runtime | Hermes; Poseidon 0.18 ms/hash in the WebView |
| First open, cleared data | Ready in 106 s, with the same 0zk address and balances |
| Restart, wrong phrase | `file is not a database` |
| Then the right phrase | Cached balances (4 rows) at 22 ms, the engine's first balances at 3.2 s, ready at 9.1 s |
| Database file | Not read: `run-as` needs a debuggable app. The native SQLCipher code is the same as in the debug build. |

## Extension

Run with `poc/extension/scripts/e2e.mjs` in headless Chromium 1223 (Playwright build). Each row below is an assertion: the script exits 1 when one fails. A negative control (the same build without `PRAGMA hexkey`) failed it as it should, with the SQLite header, the table name and the address found in `/wallet.db` and its journal.

| Check | Result |
|---|---|
| Engine WebAssembly | Poseidon 0.09 ms/hash |
| First open, new profile | Ready in 39 s, including the quick sync of Sepolia. The 0zk address matches the wallet file. |
| UI page closed and opened again | The new page had the full state in 62 ms. The core kept it. |
| The page renders the core's state | At the first open, after the reopen, and at the end of the restart, the core is `ready` with the engine's balances, and the page's address, phase, source and balance rows equal the core's own state (read from the offscreen document) |
| Wrong phrase | `file is not a database`. The right phrase then opened the file. |
| Restart, right phrase | Cached balances (5 rows) at 167 ms, the engine's first balances at 2.6 s, ready at 5.8 s |
| The page shows the cache | A watcher in the side panel page records each state as it renders. In one run: cached balances at 116 ms, engine balances at 3.1 s, then `ready` with the engine's balances. The page followed the core's log within 1 to 4 ms. The run asserts that order, and that the cache rendered before the core's first engine report, which the core stamps when its state changes. |
| Wallet database on disk | The OPFS pool file has no `SQLite format 3` header, no table name and no phrase |
| Engine store | On 2026-11-10: `level-js-railgun.db` in IndexedDB (62,621 records). No phrase, but one record held the 0zk address as plaintext, also on disk in a `.ldb` file, and the engine source shows that it writes the wallet's decrypted commitments as plain MessagePack. Since 2026-11-11 it is on encrypted SQLite: see the last section. |

### Encrypted SQLite in a browser

The build is `@journeyapps/wa-sqlite` 2.0.10 (PowerSync's fork), file `dist/mc-wa-sqlite.mjs`: SQLite3 Multiple Ciphers, ChaCha20 by default. The VFS is `AccessHandlePoolVFS` (OPFS sync access handles, in a dedicated worker), the family that expo-sqlite uses on web. Two things were needed:

1. **The cipher VFS layer.** Multiple Ciphers encrypts in a VFS of its own. A JS VFS registered through wa-sqlite has none, so `PRAGMA hexkey` failed with "Encryption is not supported by the VFS". The fix is `sqlite3mc_vfs_create('ender', 1)` after `vfs_register`: it wraps the OPFS VFS as `multipleciphers-ender` and makes it the default.
2. **The key before any statement.** The first version ran `SELECT sqlite3mc_version()` on the wallet database before the key, to check the build. On a new file this works. On an existing file, preparing any statement loads the schema, which reads page 1 without the key, so every reopen failed with `file is not a database`. The build check now runs on a `:memory:` connection, and the wallet database gets `PRAGMA hexkey` first.

One run left a 16 KB rollback journal in the pool, because `browser.close()` stopped a balance write. A later run did not, and that open recovered nothing; a hot-journal recovery is not yet tested.

## Encrypted engine store (2026-11-11)

The RAILGUN engine's store moved from `level-js` (IndexedDB) to `packages/engine/src/sql-store.ts`: an `abstract-leveldown` back end over the same encrypted SQLite, in one table, `engine_kv`. The engine host opens it as `railgun.db` with a key from the phrase, and deletes the old IndexedDB store first. `bun test` in `packages/engine` drives the store through RAILGUN's own `Database` class.

### Speed

Extension, first open with a new profile (the full Sepolia scan):

| Store | First open | Restart |
|---|---|---|
| `level-js` (IndexedDB, plaintext) | 39 to 46 s | 5.5 to 6.6 s |
| SQL store, one transaction for each engine batch | 96 to 109 s | 6.6 s |
| SQL store, group commit (at most one commit a second) | **32 s** | **5.1 s** |

What the slow version spent, timed inside the worker over 92 s: INSERT statements 47 s (8,445 calls, about 5.6 ms each), COMMIT 15 s (2,537 calls). Reads and range reads took less than 3 s. Each of the engine's small batches journaled, encrypted and wrote the same tree pages again. With group commit the INSERTs took 2 s in all, and there were 28 commits.

Two other costs were found on the way and fixed: `countNamespace` and `getNamespaceKeys` walked every key of a tree level through the worker (IndexedDB has native `count()` and `getAllKeys()` for them), and the iterator read 500 rows a page. They now take one query each, and a page is 2,000 rows.

Phone (Xiaomi, Android 14, release build), on the data of the earlier build:

| Check | Result |
|---|---|
| First open | Cached balances at 69 ms, engine balances at 28 s, ready at 67.5 s. Before: 76 s (debug) and 106 s (release) on IndexedDB. |
| Migration | The engine log says `IndexedDB holds []`: the old plaintext store is gone. The engine had no wallet in the new store, logged "Key not found", and the SDK created the wallet again, as it does for any lost engine data. |
| Restart | Cached balances at 74 ms, engine balances at 4.1 s, ready at 8.4 s |

The first run on the phone failed with `Failed to construct 'URL': Invalid URL`. The WebView's SQL worker comes from a blob URL, and the Emscripten loader builds the WebAssembly file's URL against `import.meta.url` unless it has a `locateFile`, even when it gets the bytes. The worker now always passes one.

### What is on disk now (extension)

- `/railgun.db` in the OPFS pool: 100 MB on Sepolia, no plaintext of the searched markers (the 0zk address, the phrase, the SQLite header, the table names).
- The 0zk address is nowhere in the profile. On 2026-11-10 it was in IndexedDB.
- A plaintext IndexedDB store planted before the first open is deleted as a database. Its bytes stay in Chrome's IndexedDB LevelDB log (`000003.log`) after the run: Chrome removes them when it compacts, and a page cannot force that. The run reports this; it does not fail on it.

## Vault (2026-11-11)

The vault (`packages/sdk/src/vault.ts`) on both hosts, with a test password. `bun test` in `packages/sdk` covers its operations and the keystore format.

| Check | Phone (release build) | Extension (headless Chromium) |
|---|---|---|
| Create (scrypt N = 2^17) | 981 ms, native scrypt | About 0.4 s, sync scrypt |
| Restart | The keystore is still there: `locked` | The same |
| Wrong password | `Incorrect password.`; the balances stay `locked` | The same |
| Wrong key on the wallet database | Not tested on the phone | `file is not a database` |
| Unlock, right password | 870 ms; cached balances 17 ms later; ready at 8.2 s | 391 to 456 ms; restart ready at 5.6 to 6.1 s |
| Password and phrase on disk | Not readable (the app is not debuggable) | Neither is anywhere in the profile |

Two findings:

- **Timers in the offscreen document.** ethers' async scrypt pauses on a timer to report progress. Chrome slows timers in hidden documents, and an unlock took about 30 s. The extension now registers ethers' sync scrypt for the async one.
- **A temporary file in plaintext.** One run found a pool file that held a table name, unencrypted, with no SQLite header. SQLite3 Multiple Ciphers encrypts the database and its journal, not temporary files, and it cannot encrypt a savepoint journal ([its VFS notes](https://utelle.github.io/SQLite3MultipleCiphers/docs/architecture/arch_vfs)). The engine store's batch savepoints copied page 1, which holds the schema, into one, and the browser closed before the file was cleared. Every database now has `PRAGMA temp_store = MEMORY`, which keeps statement and savepoint journals in memory ([SQLite check-in](https://www.sqlite.org/src/info/38f8c5a14cd221af)). The finding came after many passing runs: it needs the browser to close during a write. Two runs after the fix passed.

## Quick unlock (2026-11-11)

Quick unlock on both hosts: the vault password behind biometrics on the phone, and behind a passkey's PRF output in the extension. `bun test` in `packages/sdk` covers the vault's side: the password check before a copy is kept, cancel, a voided or out-of-date copy, a password change, a destroy, a copy that refuses its delete, and a lock during the check.

| Check | Phone (release build, power-button fingerprint sensor) | Extension (headless Chromium, virtual authenticator with PRF) |
|---|---|---|
| Turn on with a wrong password | Not tested on the phone | `Incorrect password.`; nothing is sealed, and no passkey is made |
| Turn on | The fingerprint prompt shows after the password check; on after the touch | On; the sealed record holds no password text |
| Unlock after a lock | Not measured yet: it needs a person to touch the sensor | 398 to 519 ms in the core; 425 to 617 ms from the click |
| Cancel at the prompt | `cancelled`: the vault stays `locked`, quick unlock stays on, no error | The same, with a failed user check |
| Password on disk | Not readable (the app is not debuggable) | Not anywhere in the profile, with quick unlock on |

Findings:

- **WebAuthn works in an extension page.** The RP ID is the extension's ID. Chromium 148 reports `extension:prf` in `getClientCapabilities()`, and the virtual authenticator gives the PRF output already at create, and the same 32 bytes at each sign-in.
- **The virtual authenticator blocks its user check after one failure**, as a CTAP 2.1 authenticator does after failed attempts, so the cancel step runs last.
- **Chrome's code cache holds the extension's scripts.** After a second run, `Default/Code Cache` held the table names, because the scripts contain the SQL text. The disk scan now skips the table-name check in the code cache only.

## Address book and session (2026-11-12)

The session opens the wallet database at each unlock and gives it to the address book and the balances. A lock closes them. `bun test` in `packages/sdk` covers the address book (indexes, archive, two creates at once, a failed write, a close during the open), the session (one connection for the services, a lock during the open, a failed open), and the balances' close.

| Check | Phone (release build) | Extension (headless Chromium) |
|---|---|---|
| New address | Index 0, `0x8ec2…a4d4`: the address that MetaMask's path gives for the test phrase | The same address |
| Lock | `Session: locked · Addresses: locked`; no address and no balances on the screen | The same; the page shows no wallet data |
| Unlock after the lock | The same address and label | The same, after a browser restart |
| Cached balances after the unlock | 104 ms; ready 8.6 s later | 65 ms; ready 4.8 s later |
| Address label on disk | Not readable (the app is not debuggable) | Not anywhere in the profile |

The cached balances show about 90 ms later on the phone than before the session (17 ms, see the vault table). The probable cause, not measured: the address book derives its HD node (BIP-39's PBKDF2) at each unlock, on the JavaScript thread.

## Network list (2026-11-12)

The network list on both hosts. The phone opens the app database at start, with a random key from the Keystore; the extension's session opens it at each unlock, with a key from the phrase. `bun test` in `packages/sdk` covers the list (the choice and the added networks after a close, the checks on a new network, a failed write, host RPCs, a damaged row), the app database's key, and the session's app database.

| Check | Phone (release build) | Extension (headless Chromium) |
|---|---|---|
| Before the unlock | `sepolia · ready · 4 networks`: the list opens at start | The built-ins only (`closed`): the list opens at the unlock |
| Add Base Sepolia | `custom-84532` active, 5 networks | The same |
| After a restart | `custom-84532` still active, before the unlock | `custom-84532` still active after the unlock |
| Remove the active network | `sepolia` active, 4 networks | The same |
| After a lock | No change: the list does not need the wallet | `sepolia · closed · 4 networks` |
| App database on disk | Not readable (the app is not debuggable) | The file holds 24 KB of data, none of it in plaintext |

## Reset (2026-11-12)

`session.reset()` deletes the wallet database, an app database that the session opens, and the engine's store, then the vault; the host then restarts the engine's document. `bun test` in `packages/sdk` covers the order, a reset while locked, a failed delete (the vault stays, and the reset runs again), an unlock during the reset, and the balances' reset.

| Check | Extension (headless Chromium) |
|---|---|
| Reset from the lock screen | `reset done`; the offscreen document reloads and shows `Vault: none` |
| The OPFS pool after the reset | No file holds a wallet, engine or app database: the pool VFS truncates a deleted file to its header |
| An old plaintext engine store in IndexedDB, planted before the reset | Deleted by the reset, before any unlock |
| A wallet from another phrase, same profile | Opens and reaches `ready`; its address book shows index 0 of the new phrase; Sepolia is active |
| The first wallet on disk | Its phrase, password, 0zk address and address label are nowhere in the profile |

Before this change, a wallet from another phrase could not open the old wallet database, and the engine refused a second store key until the app restarted.


## Engine restart at each lock (2026-11-12)

At each lock the engine stops (it unloads the wallet, and commits and closes its store), and a new engine document replaces it: the phone mounts a new WebView; the extension makes a new engine frame. Messages from an earlier document are dropped. `bun test` in `packages/sdk` covers the stop and restart, a lock before any engine command, a stop that does not answer (5 s), a fatal error that holds until the restart, and the channel's restart.

| Check | Phone (release build) | Extension (headless Chromium) |
|---|---|---|
| New engine document after a lock | `engine ready` 1.7 s after the lock | `engine ready` after each lock |
| Unlock after a lock: cached balances | 32 ms after the unlock | The same order: cache first |
| Unlock after a lock: ready | 6.5 s after the unlock (password) | 4.2 s after the click (passkey) |
| First unlock after the app starts | 25 ms to the cache, 8.1 s to ready | Unchanged (restart 5.1 s to ready) |

The phone also passed the reset on 2026-11-12: from the lock screen, `reset done` and `Vault: none`; a wallet from a new random phrase reached `ready` in 56 s (a full scan: the engine's store was gone) with a new 0zk address; the test wallet was then restored from its phrase with the same 0zk address and balances. The reset turned quick unlock off.

## Public balances and send (2026-11-12)

`bun test` in `packages/sdk` runs these on `anvil` with a test token: the live read, then the cached amounts with an error when the RPC is down (never a 0), null for a wallet that was never read, a new read for a new address and a new active network, no read and no preview before the network list is ready, a native and a token send (recorded at once, confirmed by the receipt watch, an EIP-1559 transaction with the preview's gas limit and fees), a lock while a send runs (the close ends after the record and the broadcast), a pending transaction whose network comes into the list after the unlock (watched then), a record that fails (nothing is broadcast: the nonce stays 0), a broadcast that the node refuses for a reason in the transaction (the record goes), an accepted broadcast while `eth_blockNumber` fails, and two RPCs where one refuses and the other accepts later (the record stays), a chain with no base fee (`anvil --hardfork berlin`: a legacy transaction at the preview's gas price), and the preview's refusals (a bad address, the paying address, a bad amount, too many decimals, an unknown token, a transfer above the token balance, no room for the fee).

| Check | Extension (headless Chromium) | Phone (release build) |
|---|---|---|
| Public balances of index 0 on Sepolia | ETH, WETH and USDC, read live through the public RPC, with no error | The same amounts, live 0.5 s after the unlock |
| Send preview on Sepolia | Shows; the lock clears it | 0.0001 ETH to address 1: fee at most 0.000000000023393686 ETH |
| A real send on Sepolia (approved by the user) | Not run | 0.0001 ETH from address 0 to address 1, [`0xbb0114ec…2c8c`](https://sepolia.etherscan.io/tx/0xbb0114ecb4e3b0706504f305a2dcd42d7e1c68c8bf767ee01598371e17b12c8c): `pending` before the broadcast ended (0.3 s), `confirmed` 25.6 s later. On the chain: type 2, nonce 11, the preview's gas limit (248,869) and maximum fee (94 wei). The refreshed balance is lower by 0.0001 ETH and the fee paid (0.000000000014322 ETH). |
| Send 0.5 ETH on a local anvil chain | Preview (fee at most 0.0000756 ETH), then `pending` at once and `confirmed` 4 s later (the first receipt poll). The recipient has 0.5 ETH; the refreshed balance is 3 ETH less 0.5 and the fee. | Not run: a release build refuses plain HTTP, so the phone cannot reach anvil |
| The record after a restart | The same transaction, `confirmed`, from the wallet database | After a lock and an unlock: the same transaction, `confirmed` |
| The transaction's hash on disk | Nowhere in the profile | Not readable (the app is not debuggable) |
| A lock | No public balance, no transaction and no preview stays on the page | The same, and the send form is empty after the unlock |

A plain ETH transfer costs 21,000 gas, but the Sepolia send used 204,600. Address 1 was an empty account (no balance, no nonce): on Sepolia today a transfer that creates an account costs about 186,000 gas more (`eth_estimateGas` gives 21,000 to address 1 after the send, and 207,391 to a new random address). The preview's estimate included it. Neither address has code.

## Public balances on every network (2026-11-13)

`bun test` in `packages/sdk` adds these on `anvil`: every network read at once, in the list's order, where a network whose RPC answers 1.5 s late holds back no other and a dead one keeps its cache with an error; hidden testnets are not read and not listed; a change reads again only the networks that it changes (the slow network's RPC gets no request when the testnets hide and show again), and a refresh reads every network; nothing is read and no preview is made (also of the native currency) before the token list is open; a token added by its address (symbol, name and decimals read on its chain), read by the balances and found by the send's preview, kept after a lock, and removed with its cached balances, also when a balance read ends while the remove waits (this failed before the fix); a row and a preview mark an added token whose symbol copies a built-in one; the add refuses a bad address, an address with no token, a token already in the list and an unknown network, and the remove refuses a built-in token; the send's draft names its network, and a legacy chain next to the anvil chain gets the transaction; the testnet setting starts at the host default, and the user's choice stays in the app database.

| Check | Extension (headless Chromium) | Phone (release build) |
|---|---|---|
| Public balances of index 0 on every network | 25 rows: 6 on Ethereum, 8 on Arbitrum, 8 on Polygon, 3 on Sepolia; each read live through the built-in RPCs (Sepolia through its keyed RPC), with no error | The same 25 rows, live 2 s after the unlock, with no error |
| Hide and show the testnets | The Sepolia rows go, then come back | The same |
| Add LINK on Sepolia by its address | `LINK`, 18 decimals, from the chain; its row shows. After the restart it is there, and a remove takes it away | The same. With Ethereum selected, the same address is refused: "That address is not an ERC-20 token on Ethereum." |
| Send preview, with the network from the asset | Anvil: 0.5 ETH sent and confirmed. Sepolia: the preview shows; the lock clears it | Sepolia: 0.0001 ETH to address 1, fee at most 0.0000000000008064 ETH (not sent) |

The first version read every network again at each change. In the e2e, four changes within about 1 s (testnets off, testnets on, a token added, a network added) gave 34 HTTP 429 answers from the free RPCs. With one read for each network, the same run gave 1.

## Private balances on every network (2026-11-13)

`bun test` in `packages/sdk` adds these, with a fake engine: the networks scan one at a time (never two scans at once), the active network first, then the networks with cached balances; a dead RPC is the error of its network only, and a refresh retries it with no second provider load; a testnet that shows later joins the queue, and one that hides takes its rows away with no engine command; the scans start when the network list opens, and a list that fails puts the service in error; a network is `done` only at RAILGUN's `Complete`, after balances that come after the scan's command, also after a 10-minute scan, and also while the command still runs (the next scan waits for the command); a `Complete` that never comes is the network's error 60 s after the command; a retry after an error waits for a scan that still runs, also a second retry during the first one's wait; a token that the list does not have is learned once, and then shows its symbol. On `anvil`: `tokens.learn` reads the token on its chain, keeps it as found, returns a token that is in the list already, and the token can be removed. Each fix from the review has a test that fails without it.

| Check | Extension (headless Chromium) |
|---|---|
| The networks of the private balances | Ethereum, Arbitrum, Polygon and Sepolia, in list order |
| First open, new profile | Sepolia (the active network) is done in 19 s, with 4 rows (USDC and WETH, in two buckets). Then Ethereum starts. |
| Restart, right password | The cached rows show in 0.66 s; Sepolia is done in 2.9 s. The active network is Base Sepolia then, which has no RAILGUN: Sepolia goes first because it holds the cached balances. |
| Quick unlock after a lock | Sepolia is done 2.2 s after the click |
| Hide and show the testnets | Sepolia's private rows and scan go, then come back, with no new scan |
| A wallet from another phrase | Sepolia is done; the mainnets wait in the queue |

After a restart, Sepolia is done at RAILGUN's `Complete`, 2.9 s after the unlock. The scan's command ends later, after RAILGUN's sync of transaction IDs: earlier versions marked Sepolia done at the command's end (5.4 s and 8.3 s in two runs).

The mainnets with the free RPCs (no keyed RPC in the build), in two separate runs of a new wallet, unlocked the whole time:

| Step of Ethereum's first scan (second run) | Time |
|---|---|
| Download of the whole history from RAILGUN's Squid, from block 14737691 (progress 10%): 110,701 unshields, 267,444 nullifiers, 197,616 commitments | about 5 min |
| The 5 merkletrees built from the commitments | about 1.2 min |
| The newest 33 blocks through the free RPC, and the merkleroots: valid | under 2 s |
| The wallet's scan of every leaf (progress 70% to 97%) | about 2.5 min |
| `Complete`, with the balances | about 9.5 min after the start |
| RAILGUN's sync of 151,088 transaction IDs, in the same command | still running at 15 min |

In the first run, the download did not end in 18 minutes (no error). RAILGUN writes nothing before its download ends (`performQuickSync`), so a lock during a mainnet's first scan loses that work, and the next unlock starts it again. With auto-lock, a mainnet's first scan needs an unlocked time longer than its download. The free RPC served the 33 newest blocks: the 499-block limit matters when the Squid is far behind, or for a network with no Squid data. Arbitrum and Polygon did not start in either run. The first version showed the progress of `Complete` (0%) and kept Ethereum "not checked yet" until the command's end; both are fixed.

Not measured yet: a mainnet scan to its end with keyed RPCs, and the phone (its lock screen asked for a PIN during this work).

## Make private on a fork of Sepolia (2026-11-13)

`bun test` in `packages/sdk` adds these on `anvil` with Sepolia's chain ID and a fake engine: a token gets an `approve` of exactly the amount, then the shield with the engine's call, recorded as `approve` and `shield`; the engine gets the wallet's 0zk address and the key from the public address's signature of `RAILGUN_SHIELD`; the native currency is the value of the call, with no approve; RAILGUN's fee is 0.25% of the amount; an allowance that is left gets a new approve of the amount, and a token that refuses to change one non-zero allowance to another (as USDT) gets an approve of 0 first; the preview refuses a network with no RAILGUN, a bad amount, a token that is not in the list, and a private balance that is not open, with no command to the engine, and refuses too little of the token or of ETH after the engine has built the call; `balances.loadNetwork` loads a provider once in an engine document, shared with the scan, and again after a failed load.

`bun scripts/e2e-shield.mjs` (extension, headless Chromium, anvil fork of Sepolia at block 12127498):

| Check | Result |
|---|---|
| Sepolia's first scan on the fork | done in 21 s |
| Make 0.01 ETH private | "Make 0.01 ETH private as WETH · RAILGUN fee 0.000025 · fee at most 0.001045 ETH", one transaction; the private WETH grows by 0.009975 seven seconds after the confirmation |
| Make 0.02 WETH private | "Approve 0.02 WETH for RAILGUN 0xeCFC…3fea", confirmed; the next preview gives the shield (fee at most 0.00092 ETH); the private WETH grows by 0.01995, at most 21 s after the shield's confirmation |
| On the fork after the shields | The address holds 0.03 WETH of 0.05, and the allowance is 0 |
| The records | `shield`, `approve` and `shield`, each confirmed |

In the first run, the engine polled for new events every 5 minutes, and the service asked for a refresh at each confirmed shield. The refresh waited in the queue behind Ethereum's first scan, and both shields showed only at the next poll, 5 minutes later. With a poll every 30 s, they showed 7 s and at most 21 s after their confirmations, while Ethereum's first scan ran.

A shield on the real Sepolia, from the phone: in the next section.

## Make public and private send, on a fork and on Sepolia (2026-11-14)

`bun test` in `packages/sdk` adds these on `anvil` with Sepolia's chain ID and a fake engine: make public checks the spendable bucket only (a pending note does not count), sends the native currency's wrapped token and pays out the native currency, gets RAILGUN's estimate and fee, and at the send proves, then signs the proved call with the preview's gas limit; a private send takes a 0zk address; the preview refuses an address of the wrong kind, too little that is spendable, and a network with no RAILGUN; a new spend waits while the last one is pending, and after its confirmation until the engine gives the balances again; a lock during the proof signs nothing, and one proof runs at a time.

`bun scripts/e2e-private.mjs` (extension, headless Chromium, anvil fork of Sepolia, no POI checks), after the two shields:

| Spend | Result | From the confirm to the confirmation |
|---|---|---|
| Make 0.005 WETH public as ETH, to a new address | The address gets 0.0049875 ETH; the private WETH goes down by 0.005 | 8.7 s (proof 4.3 s, with the artifacts' first download) |
| Send 0.003 WETH privately to another 0zk address | The private WETH goes down by 0.003 | 6.6 s (proof 2.1 s) |
| Make 0.002 WETH public as WETH | The address gets 0.001995 WETH | 5.4 s (proof 1.3 s) |

The engine frame of the extension allows blob workers, so snarkjs proves on several threads there.

On the real Sepolia, from the phone (release build, the user's approval for Sepolia tests):

| Check | Result |
|---|---|
| The private balances after an unlock | The cached rows in 0.25 s; Sepolia done in 4.4 s; then Ethereum scans |
| Make 0.001 ETH private | Confirmed 8 s after the send; in the private balance (`ShieldPending`, 0.0009975 WETH) 22 s after the confirmation |
| Make 0.0005 WETH public to index 0 | Proof 4.6 s, sent after 5.0 s, confirmed 8 s later (status 1, 1,481,907 gas); index 0 got 0.00049875 WETH; the private WETH went down by 0.0005 |
| Send 0.0003 WETH privately to another 0zk address | Proof 3.5 s, sent after 4.1 s, confirmed 8 s later |

A shield on Sepolia became `Spendable` some time after it was made: the proof-of-innocence service accepts Sepolia shields. A new extension profile showed the same note as `ShieldPending` right after its first scan, because RAILGUN asks the service for the notes' status after the scan; so its preview refused it ("There is not enough spendable WETH").

## Private swap, on a fork and on Sepolia (2026-11-14)

`bun test` in `packages/sdk` adds these on `anvil` with a stand-in quoter and a fake engine: the native currency for USDC (RAILGUN's 0.25% off before the swap, the best quote, then `unwrapBase`, the router's V4 swap with the exact amount and the minimum, `wrapBase`, and a shield of USDC and WETH back); USDC for the native currency through Permit2, each approval for exactly the amount and the deadline; a quote again when RAILGUN's fee is not 0.25%; the refusals (another token, too little that is spendable, a network with no swap); a quote older than 15 minutes is not sent; a lock during the estimate fails the preview.

Uniswap v4 on each RAILGUN network, read on 2026-11-14 (code at the router, the quoter and Permit2, and a quote of 0.01 of the native currency for USDC):

| Network | 0.05% pool | 0.3% pool |
|---|---|---|
| Ethereum | 19.369 USDC | 19.309 USDC |
| Arbitrum | 19.368 USDC | 19.314 USDC |
| Polygon (POL) | 0.000864 USDC | 0.000857 USDC |
| Sepolia | 282.19 USDC | 281.20 USDC |

`bun scripts/e2e-private.mjs`, after the spends:

| Swap | Review | Result | From the confirm to the confirmation |
|---|---|---|---|
| 0.002 WETH for USDC | "quote 56.327333, at least 55.764059 · RAILGUN fee 0.000005 ETH, and 0.25% of what comes back" | The private USDC grows by more than the least less 0.25%; the private WETH goes down by exactly 0.002 | 5.0 s (proof 0.7 s) |
| 10 USDC for ETH | "quote 0.00035298, at least 0.00034945 · RAILGUN fee 0.025 USDC" | The private WETH grows by more than the least less 0.25% | 6.5 s |

More on the real Sepolia, from the phone (2026-11-14, release build):

| Check | Result |
|---|---|
| Make 0.001 WETH public as ETH to a new address (RAILGUN's 7702 path, after the review's fix) | Proof 2.8 s, sent after 4.2 s, confirmed 4 s later: a type 4 transaction with 1 authorization, status 1, 1,633,196 gas; the address got 0.0009975 ETH |
| A new shield of 0.004 ETH | `Spendable` about 20 minutes after it was made |
| The change of a spend | `MissingExternalPOI`, and it stays so (Sepolia's TXID data, below) |
| Ethereum's first scan with the free RPCs, on the phone | done about 12 minutes after the unlock, while Sepolia was done in 4 s |

A swap on the real Sepolia, from the phone (release build, after the review's `SWEEP` fix), from the 0.00399 WETH of the new shield:

| Check | Result |
|---|---|
| The review | "Swap 0.001 ETH privately for USDC: quote 28.165556, at least 27.8839 · RAILGUN fee 0.0000025 ETH, and 0.25% of what comes back" |
| The send | Proof and send 3.6 s after the confirm; confirmed 8.7 s later (status 1, 2,311,367 gas, to the relay contract) |
| The transaction's transfers | RAILGUN unshields 0.0009975 WETH to the relay contract; the router sends 0.0009975 ETH to the pool, which gives 28.165556 USDC, the exact quote; the relay contract shields 28.095143 USDC back (RAILGUN keeps 0.070413); the router holds no ETH after it |
| The private balances | USDC grew by 28.095143, as `ShieldPending`; the 0.00299 WETH of change went to `MissingExternalPOI` |

Not tested: a swap on a mainnet. A swap's output is a shield from RAILGUN's relay contract: the proof-of-innocence node holds such a shield until the swap's unshield has its proof. On Sepolia, that proof needs the TXID data from RAILGUN's Squid, which breaks at index 4188 (Canon's `docs/research/railgun-poi.md`). So the swap's USDC can stay `ShieldPending` there, as the change of the phone's spends stays `MissingExternalPOI`.

## Gas from Ender's sponsor (2026-11-14)

`bun test` in `packages/sdk` adds three tests with a stand-in sponsor that sends the call on `anvil`: a sponsored make public (broadcaster mode in the estimate and the proof, the relay request, the record with `source = 'sponsor'` and the 0zk address, the confirmation, and no transaction from the user's address); the refusals (no sponsor for the network, no wei for the fee note, the sponsor's "Would revert", 429 and a bad hash, with nothing recorded); a sponsored swap whose receipt has the relay contract's `CallError` is failed.

On the real Sepolia, from the phone (release build), with Canon's hosted sponsor `0x254d…3141`; each transaction is from the sponsor, at 32 wei:

| Spend | Transaction | Result | From the confirm to the confirmation |
|---|---|---|---|
| Make 0.001 WETH public as ETH, to a new address | Type 4 to RAILGUN's one-time 7702 address, 1 authorization; status 1, 1,665,759 gas | The address got 0.0009975 ETH | 19.9 s (proof and relay 11.7 s) |
| Send 0.0005 WETH privately to another 0zk address | Type 0 to the RAILGUN proxy; status 1, 1,300,576 gas | Confirmed | 11.8 s (proof and relay 7.5 s) |
| Swap 0.001 ETH for USDC | Type 0 to the relay contract; status 1, 2,414,697 gas, no `CallError` | The pool gave 28.161777 USDC, the exact quote; 28.091373 came back to the private balance | 16.0 s (proof and relay 7.5 s) |

The review says "gas from Ender's sponsor: no address of yours sends it · fee at most 0.0".

## When pending notes clear (2026-11-14)

`bun test` in `packages/sdk` adds one test with a fake engine: a new shield on Sepolia gives its block time and 12 minutes ("Spendable in about 11 min" a minute after the shield); a note of a spend gives "Clearing proof of innocence"; no pending note gives no time and no read of the notes; a `txidStall` during a scan, with the local TXID tree behind the node's, pauses the network, and its next scan, with the tree caught up, clears that.

On the real Sepolia, from the phone (release build), with the notes of the swap above:

| Check | Result |
|---|---|
| The scan line after an unlock | "sepolia: done · Clearing proof of innocence · proof sync paused" |
| `readyAt` | The swap's USDC shield at 1794599258 s, and 12 minutes. The swap's block has 1794599244: RAILGUN's live listener stamps a note when the event comes (`Date.now()`), here 14 s after its block, so a time can be late by one poll at most |
| The pause | RAILGUN stopped the TXID queue during Sepolia's scan, and the local tree is behind the node's (Sepolia's TXID data, above) |

## A public address for each site (2026-11-14)

`bun test` in `packages/sdk` adds five tests: the site key (`siteKey`) of hosts, ports, `http`, IPFS and path gateways; three of Canon's own site addresses for anvil's phrase (made with Canon's `dappKeyFor`, `appPath` and `dappPurposeId`); a known site keeps its address after a disconnect and a lock, and the address book does not list it; an address that a row has already is not given again; refusals, and two first contacts at once.

| Check | Extension (e2e, Sepolia build) | Phone (release build) |
|---|---|---|
| The test wallet's address for app.uniswap.org | `0xd5ad6bdc803fdafe0974afb777a9a122e29b741c`, the address that Canon's code gives | The same |
| After a lock and an unlock | The same row | The same row; no row while locked |
| On disk | The address is in no file of the profile in the clear | Not checked |

## Every RPC request through Nox (2026-11-14)

`bun test` in `packages/sdk` adds two tests with a fake engine document on `anvil`: in `nox` mode every ethers request of the SDK goes to the engine (`rpcFetch`), a chain on the device goes direct, `direct` mode is saved in the app database and goes straight, a new engine document hears the saved mode at its `ready`; and a worker that cannot start fails the reads, with none direct.

| Check | Extension (e2e, Sepolia build) | Phone (release build) |
|---|---|---|
| The worker's start | Ready in 3.2 s, in the manifest sandbox page | Ready in 3.5 s, in the harness's inline frame |
| After Sepolia's first scan | 17 SDK and 33 engine requests through Nox, none direct; every e2e check passes | 13 SDK and 35 engine requests through Nox, none direct |
| The mainnets | Not waited for | The public balances of every network read through Nox; Ethereum's private scan runs through it |

The first phone build loaded an empty document: with the worker's code in it (twice, as esbuild puts a `define` at each use), the engine document was 18 MB, and the WebView loaded nothing. The old document of 13.4 MB loads, and one of 15.25 MB does not. So on mobile the app sends the worker's code to the document after its load, and the document stays at 13.49 MB.

Nox's specifier on Sepolia names worker 0.5.0 (`workerHash()` `0x86e3…1cf1`) on 2026-11-14. Canon pins 0.4.1, whose hash no longer matches, so Canon refuses to start Nox until it updates.

## The sponsor through Nox (2026-11-14)

`bun test` in `packages/sdk` adds one test: `transport.fetch`, the SDK's own HTTP requests (the sponsor's), goes to the engine (`rpcFetch`) in `nox` mode, and straight for a server on the device and in direct mode.

On the real Sepolia, from the phone (release build, `nox` mode): a sponsored private send of 0.0005 WETH. Tx `0x42fba70ecbf2132266f2275b24ae02e50e3fca9378bdeca64fbebb190436642f`, from the sponsor `0x254d…3141` to the RAILGUN proxy, status 1; proof and relay 10.6 s after the confirm, confirmed 10.5 s later. The RPC line went from 14 to 17 SDK requests through Nox, none direct: the fees, the relay request and the receipt.

In one of four extension e2e runs through Nox, RAILGUN logged "Failed to validate V2 merkleroot" 26 s into Sepolia's first scan, and the scan then moved from 50% to 51% in 15 minutes, past the e2e's wait. The next run, a few minutes later on the same build, passed every check, with the first scan done in 34 s. A scan has no time cap (`balances.ts`), so such a scan holds the queue until the next lock.

## The private flows on a fork of Ethereum (2026-11-14)

`NETWORK=ethereum bun scripts/e2e-private.mjs` (extension, headless Chromium, `anvil` fork of Ethereum at block 26409281, its upstream a public RPC, no POI checks): every check passes, with RAILGUN's Ethereum contracts and Uniswap v4's Ethereum pools.

| Step | Result | From the confirm to the result |
|---|---|---|
| Ethereum's first private scan | Done | 552 s after the start |
| Make 0.01 ETH private, and 0.02 WETH (an approve, then the shield) | Both in the private balance, less 0.25% | 32 s and 30 s |
| Make 0.005 WETH public as ETH | The receiver got 0.0049875 ETH | 20 s |
| Send 0.003 WETH privately | Out of the private balance | 6 s |
| Make 0.002 WETH public as WETH | The receiver got 0.001995 WETH | 17 s |
| Swap 0.002 ETH for USDC ("quote 3.822933, at least 3.784703") | 3.813376 USDC in the private balance | 14 s |
| Swap 2 USDC for ETH ("quote 0.00103982, at least 0.00102942") | The private WETH grew by more than the least less 0.25% | 6 s |

## The private flows on forks of Arbitrum and Polygon (2026-11-14)

`NETWORK=arbitrum` and `NETWORK=polygon bun scripts/e2e-private.mjs`: every check passes on both, with RAILGUN's contracts and Uniswap v4's pools of each network. On Polygon the native currency is POL, wrapped as WPOL, and the swap back sells 0.0001 USDC.

| Step | Arbitrum (fork at block 524009800) | Polygon (fork at block 97273764) |
|---|---|---|
| The network's first private scan | 208 s after the start | 153 s |
| Make 0.01 of the native currency private, and 0.02 of the wrapped token | 16 s and 26 s | 8 s and 30 s |
| Make 0.005 public as the native currency | The receiver got 0.0049875; 7 s | The same; 8 s |
| Send 0.003 privately | 5 s | 5 s |
| Make 0.002 public as the wrapped token | The receiver got 0.001995; 6 s | The same; 6 s |
| Swap 0.002 of the native currency for USDC | 3.842867 USDC; 6 s | 0.000168 USDC; 5 s |
| Swap USDC back (2 on Arbitrum, 0.0001 on Polygon) | 6 s | 5 s |

The first Arbitrum runs failed, for the upstream, not for the wallet:

| Upstream | Failure |
|---|---|
| PublicNode | "Archive requests require a personal token": with four blocks a second, the fork's block was too old for it within minutes, and the provider's load failed ("RPC connection error") |
| Blast's public endpoint (keeps old state) | Its `eth_getLogs` of 499 blocks took 2 min 39 s; RAILGUN's scan stopped ("Failed to scan V2 events") |
| `scripts/split-rpc.mjs`: logs and blocks from arb1.arbitrum.io (1 s for 499 blocks), state from Blast | Passed |

For Polygon the proxy took logs from PublicNode and state from dRPC. While the fork waited for Ethereum's scan (8 minutes with a free RPC), RAILGUN's history passed the fork's block; the fork build now gives the other mainnets a closed port, so the forked network scans right after Sepolia.

## A site's provider requests (2026-11-14)

`bun test` in `packages/sdk` adds six tests on `anvil`: a connect waits for the user, then the site has its address (and a refusal gives 4001, a revoke disconnects and keeps the address); a `personal_sign` and an `eth_signTypedData_v4` wait, and their signatures recover to the site's address; an `eth_sendTransaction` waits, is signed by the site's address on its network, and is recorded with `source = 'site'`; the refusals (`eth_sign`, a delegation, another address or network, an unknown method, no site), a switch to a network in the list and to an unknown one (4902), and a lock that ends a waiting request (4100). After the review: what is signed is what the request showed, though the site changes its parameters while it waits; typed data for another network and bad numbers, addresses or data are -32602; the request's `fee` is the gas limit × the most per gas, and the site's gas, fees and nonce are the ones sent; a revert in the estimate and in a read gives the RPC's code and data (3, `0xdeadbeef`); a lock during an approval stops it before the broadcast (4100, nothing sent, nothing recorded), and a lock during a signature or during a transaction's estimate (then a new unlock) gives 4100 too; two approvals at once take nonces 0 and 1 (without the queue, the second failed with "nonce has already been used"); through an RPC proxy whose pending count is always 0, a site nonce 0 then automatic ones give 1, 2 and (after a lock and an unlock) 3, and a count that goes up to 4 and back to 0 gives 4 and 5; a site keeps its network when the active one changes.

Extension e2e on the real Sepolia (`bun scripts/e2e.mjs`): the sample site's `personal_sign` of "hello" showed as "sign app.uniswap.org hello", waited, and after the approval its signature recovered to the site's address; every other check passed.

## Recipients and names (2026-11-14)

`bun test` in `packages/sdk` adds five offline tests: an address with its checksum or none (one changed case is refused); scanned codes (a WalletConnect URI in either case, EIP-681 with and without a chain, a token `transfer` code, malformed codes, a function other than `transfer` and a name in a payment code refused, a 0zk address in lower and upper case, mixed case refused); what is a name; and a name's route (another name asks for both records at once, a name of Ender's for its 0zk alone; a failed 0zk lookup throws).

Live reads on Ethereum's RPCs (no transactions), compared with viem 2.55 (Ender's library): `vitalik.eth` gives `0xd8dA…6045` on Ethereum and nothing on Arbitrum (no Arbitrum record, and no ENSIP-19 default); `jesse.base.eth`, through CCIP-Read to Base's resolver, gives `0x2211…7DA9` for Base (8453) and Ethereum, and nothing for Arbitrum; a name that nobody holds gives nothing. ethers and viem agree on each. After the review, with the record calls in `recipients.ts` (a revert throws), the same names give the same answers, and a Base name that nobody holds (`nobody-zz-ender-test.base.eth`) gives nothing, not an error; a fifth test reads the records through a resolver in memory (a reverting 0zk record throws, also through a wildcard resolver; chain 60 asks for coin type 0x8000003c; a zero record falls back to the default; a record that is no EVM address throws). `polite-map-238.ender.my` (the example name in Ender's code) gives nothing: it is not a name that the backend gave.
## WalletConnect (2026-11-14)

`bun test` in `packages/sdk` with `WC_PROJECT_ID`: a dapp's `SignClient` and the wallet's `createWalletConnect` on WalletConnect's real relay, with `anvil` for the chain. The proposal was a connect of `app.example.org` that waited for the user, on the site's own address; the session's account was that address on chain 31337; `eth_chainId` came back as `0x7a69` with no question; a `personal_sign` waited and its signature recovered to the site's address; a refusal reached the dapp as 4001; an `eth_sendTransaction` sent while Ender was locked waited, came as a request at the next unlock, and was sent from the site's address; a disconnect ended the session and the site kept its address. About 16 s. After the review: a `wallet_switchEthereumChain` to a network of the session reached the dapp as `chainChanged` (`0x9`, `eip155:9`), and one to a network outside it gave 4902; a request sent while locked waited while WalletConnect and the site requests opened before the sites, and came as a request once the sites opened (this found that `sites` showed `ready` one change before its list), and it still waited while the network list was opening. A question whose `signal` ends (WalletConnect's expiry) goes from the list and its request fails.

Extension e2e on the real Sepolia (`bun scripts/e2e.mjs`, build and script with `WC_PROJECT_ID`): the pairing from the script's client gave "connect wc.example.org 0xf031…2f1b", the address of Canon's path for that site; after the approval the session row showed it, and the session's `personal_sign` of "hello" recovered to it. WalletKit ran in the offscreen document with its default store (IndexedDB). Every other check passed.

On the phone (release build, Hermes, `nox` mode), with AsyncStorage and a global `Buffer` added to the host: the screen showed `WalletConnect: ready` after the unlock; the pairing URI from `scripts/wc-dapp.mjs` gave "connect wc.example.org 0xf031…2f1b" (the same address as in the extension, from the same phrase); after the approval the session row showed it, the session's `personal_sign` of "hello" showed as "sign wc.example.org hello", and after the approval its signature recovered to the session's address. The dapp's disconnect removed the session row. The URI field needs `keyboardType="visible-password"`: Gboard's suggestions turned `expiryTimestamp` into `expiry timestamp`. Again after the review fixes (release build): the same flow passed, with the connect row `UNKNOWN · known` (the site from the first run), and a code that is not a real pairing (`wc:00@2?…`) showed `Pairing failed: Subscribing to 00 failed, please try again` under the field after about 30 s (WalletKit's own deadline).
## The dapp browser's engine (2026-11-14)

`bun test` in `packages/sdk` adds five tests: the address bar (a host becomes https, `http:` becomes `https:`, another scheme and words become a search, a homograph host is `confusable`); the page's messages (only the bridge's tag, a string ID and a method); the injected provider, run in a window of the test (EIP-6963's announcement, a connect that sets `selectedAddress` and sends `accountsChanged`, an answer with `</script>` and U+2028 that stays one expression, a revert with its code and data, a switch that sends `chainChanged`, the WebView's URL and `BROWSER` for each request, a second injection that keeps the first provider, a connect through permissions that also sends the accounts); the history and bookmarks on SQLite (a visit within a minute updates its row, a page that is not https is not kept, a site's history cleared, bookmarks in the user's order, two visits of a page at once make one row, two bookmarks at once take two positions, all gone at a lock and back at the next unlock); and a lock during a slow visit, which waits for it before the database closes.

## The dapp browser on the phone (2026-11-14)

Release build, Hermes, `nox` mode, MetaMask's test dapp (`metamask.github.io/test-dapp/`) in the test host's WebView. The page loaded with `Site: metamask.github.io` and went into the history. Its **Connect** gave "connect metamask.github.io 0x233f…805f · BROWSER" (the site's own address); after the approval the page showed that address and chain `0xaa36a7`. Its **Personal Sign** showed as "sign metamask.github.io Example `personal_sign` message", and after the approval the page's signature recovered (with ethers) to `0x233f…805f`. Its **Sign Typed Data V4** first failed after the approval with "ambiguous primary types or unused types: Group, Mail": the data has a type (`Group`) that `Mail` does not use, which ethers refuses and EIP-712 v4 leaves out. With `siteRequests` signing from `primaryType` (the reached types only), the page's own **Verify** (eth-sig-util, in the page) recovered `0x233f…805f`. A test signs EIP-712's example with an unused type and gets the spec's digest (`0xbe60…7bd2`).

Found on the way: in the screen's ScrollView, Android gives the page's swipes to the ScrollView (`nestedScrollEnabled` on the WebView); and on Android every frame can post to the WebView in the page's name, so each message now carries a token from the provider's closure. After the review, the test host gives each site its own WebView and token, answers only the WebView and site that asked, sends every scheme to the https check (`originWhitelist={['*']}`), and the type pruning keeps a type named `constructor`; the connect and the personal sign passed again on the phone.

## Sites' icons (2026-11-14)

`bun test` in `packages/sdk` adds three tests: an https image becomes a `data:` URL, fetched once, and nothing else does (another type, more than 256 KB, a 404, `http:`, `javascript:`, `data:text/html`); a lock forgets the icons, and an answer that comes after it is not shown; and the transport's `fetchBytes` asks the engine for a base64 body in `nox` mode and in `direct` mode. Hosts with a final dot (`localhost.`, `a.localhost.`, `printer.local.`) are refused as the same hosts.

Extension e2e on the real Sepolia (`nox` mode, WalletConnect): the dapp's icon (`https://avatars.githubusercontent.com/u/37784886`, a PNG) came through Nox and showed on the connect row as `data:image/png;base64,…`; every other check passed.

## RAILGUN broadcasters (2026-11-14)

Waku discovery from Node (`@railgun-community/waku-broadcaster-client-node` 10.0.1, no transaction): 4 broadcasters on Sepolia, 7 on Ethereum, 9 on Arbitrum and 2 on Polygon, each found in about 3 s. `bun test` in `packages/sdk` adds two tests with the scripted engine: a private send through a broadcaster (its fee in WETH in the preview, the proof for it, the send over Waku, a record with `source = 'broadcaster'`), and the refusals (none online, ETH made public, not enough WETH for its fee, a broadcaster that refuses: nothing is recorded). With the Waku client inside, the engine document was 15.4 MB, and the phone's WebView loaded nothing (no `engine ready`); the client is now a bundle of its own (2.55 MB), sent after the load, and the document is 13.5 MB again. Broadcasters' rates on Waku (wrapped native token, times the gas's cost): Sepolia 0.86 to 1.05, Ethereum 0.8 to 1.12, Arbitrum 0.96 to 1.2, Polygon 1.2 to 1.25; their quotes last about 170 to 600 s.

On the phone (the release build, the POC's "Find a Sepolia broadcaster" check, no transaction): the first build said "Cannot connect to Broadcaster network. (Timed out waiting for a remote peer.)", though the phone reached the three peers' port 8000. The engine document's CSP allowed `connect-src https:` only, and Waku's peers are `wss://`; with `wss:` added, the phone found a Sepolia broadcaster in 10.1 s (rate 0.86, a quote for 298 s). The extension's pages have no `connect-src` limit. A private send through a broadcaster on Sepolia waited for RAILGUN's proof-of-innocence node for Sepolia, which had stopped (its TXID index stayed at 5100 and its shield queue was empty, `latestShield: null`): a new shield of 0.005 ETH (0x4f27ac88…5e81) stayed `ShieldPending` for hours. By 14:47 the node had moved on (TXID index 5112), and the shield was `Spendable`. Then, on the phone (release build of the branch of #49, `nox` mode): with the gas from a broadcaster, the preview of a private send of 0.00193 WETH to the wallet's own 0zk address found a broadcaster and its fee, 0.000000000023614177 WETH (Sepolia's gas price is 16 wei); the confirm proved the spend and the broadcaster sent it in 11.6 s: [`0x3b2b3fba…d52c`](https://sepolia.etherscan.io/tx/0x3b2b3fbadad1dfd8cfb6ef4baf741674da53acca400ae0eb3f3130b41535d52c), status 1, from the broadcaster's own address `0xa233…d7c8` to RAILGUN's contract (a type 1 transaction, 1,308,313 gas). No address of the wallet's sent it or paid for it. The wallet recorded it (`transfer confirmed 0.00193 WETH`), and after the next scan the private WETH was less by the broadcaster's fee only (0.0385675 to 0.038567499976385823).

## The preview of a site's transaction (2026-11-14)

`bun test` in `packages/sdk`, on `anvil` 1.7 (it has `eth_simulateV1` with `traceTransfers`): a send of 0.01 ETH shows "Send 0.01 ETH to 0x…" and "−0.01 ETH"; a token's `transfer` shows its line with the token's symbol and decimals; a contract that emits `Transfer(caller, to, 1500000)` gives "−1500000 0x…" (no symbol, no decimals); a call with its own gas that would revert gives `ok: false` and a danger warning. After the review: the token's change is its balance's (`−1.5 TST (unverified 0x…)`, though it logs no event), a contract that only emits a Transfer gives no change, a storage write with 25,000 gas and a contract that reverts when GASPRICE is not 0 both preview as failing (the transaction's own gas and fees), two calls whose second fails keep the first's `−0.01 ETH` and name `Call 2`, and an `approve` on a contract with no decimals reads as an NFT's approval. A first version read the balances before the calls in the same block; a read runs the contract's code, and here it wrote the storage that the call then found (so the reads before now run alone). Live, reads only: an unlimited USDC `approve` on Sepolia (PublicNode, 172 ms) and on Ethereum (dRPC, 428 ms) gives "Allow 0x0000…dEaD to spend unlimited USDC" and the danger warning "Unlimited USDC allowance to 0x0000…dEaD" (about 0.7 s and 1 s with the three simulations). After the second review: an RPC proxy that mines a block (100 TST to the sender) before each simulation after the first gave `+99 TST` for a transfer of 1 TST with the earlier code, and `−1 TST` now (one block for every run). A test NFT whose `balanceOf` gives the token back to its caller: the earlier code showed no change for its transfer, and now shows `−token (unverified 0x…) #7`; its burn (`ownerOf` reverts after it) shows the same loss; its `approve` gives the danger warning "0x… can move token (unverified 0x…) #7". Live, reads only, both on 2026-11-14: an unlimited USDC `approve` and a WETH deposit of 0.001 ETH from 0x…dEaD give "−0.001 ETH", "+0.001 WETH" and "Unlimited USDC allowance to 0x1111…1111" on Sepolia (769 ms) and on Ethereum (790 ms): their RPCs take the state override. After the third review: each preview's probe is a new random address, checked with `eth_getCode` at the preview's block (a test proxy saw two previews use two addresses), and a replay whose calls differ from the first run (the proxy removed their logs) gives "Could not simulate: the simulations do not agree". Live again, reads only: the same lines on Sepolia (576 ms) and Ethereum (1295 ms), so the two runs of a real RPC give the same logs.

## The private activity (2026-11-14)

`bun test` in `packages/sdk` adds two tests with a scripted engine: the history is read after the engine's first balances of a network (not before), with the symbols and amounts of the token list, a sender's memo without hidden characters and cut at 280 characters, an unknown token as its address until the list learns it, and the newest first (an item with no time first); the same update reads nothing again; an update during a read reads once more after it, and its answer wins; a failed read keeps the items with an error, and the next read clears it; a network that no longer shows takes its items away; a lock clears everything, an answer after it shows nothing, and no update reads until the next unlock. After the review, a third test: undated items after the dated ones, by the networks' order and then newest block; a read that never answers ends with an error at its deadline, and the next update reads again; an answer of a read from before a lock and a new unlock is not shown.

On the phone (release build, the wallet of the e2e): 32 items on Sepolia, 17 s after the unlock (the first balances of the scan). The newest was the shield of 0.005 ETH of 10:23 (`+0.0049875 WETH`), then the earlier private sends to the wallet's own 0zk (`−0.0005 WETH`), the swaps (`other`: WETH made public to RAILGUN's relay contract and USDC back, with the sponsor's 1 wei fee note), and the earlier shields.

## The wallet's name (2026-11-14)

`bun test` in `packages/sdk` adds two tests: a name is one line without hidden characters, at most 24 characters (newlines and tabs become spaces first); the name stays in the app database for the next service that opens it; two renames end with the second; a failed write keeps the name; an empty name, and `clear`, remove it; a lock forgets it. After the review, two more: 23 letters and an emoji keep the whole emoji, and a name of U+061C, U+200F, U+2066, U+00AD, U+3164 or U+FEFF alone is no name; a close drops an open whose read waits, and a close while the first of two renames waits ends after both, with the second on disk.

On the phone (release build): "Account 1" before a name; "Phone  test wallet" became "Phone test wallet"; after a restart of the app the locked screen showed it, before the unlock. The extension e2e renames the wallet ("  E2E   wallet " shows as "E2E wallet") and finds the same name after the browser's restart; every check passed.

## The RPC check and the chain directory (2026-11-14)

`bun test` in `packages/sdk` adds two tests. `probeRpc` against local servers: the right chain ID passes; another chain gives "… is an RPC of chain ID 1, not 84532."; HTTP 500, a page that is not JSON-RPC, and a closed port each give their own message. `networks.add` with one RPC of the chain and one of another adds nothing, and with the right one alone adds the network. `verifyRpcs` keeps the first that answer for the chain, one at a time, and tries at most `stopAfter`. `mergeChainDirectory` on sample lists: chainlist's RPCs first with their labels, no `${…}` template and no `http:`, no deprecated chain, no chain without a usable RPC, with bad decimals or a chain ID that is not a number; a hidden character goes from a name; an EIP-3091 explorer first; a faucet makes a testnet; `redFlags` stay. `searchChainDirectory` puts an exact chain ID first. After the review: a lock and another wallet's open during a waiting check, and the add refuses ("not open") with nothing in the new wallet; a draft changed during the check saves the checked one; a server that answers in 2 s fails a 0.1 s check in time; a 429 is asked once; a 100 KB chain ID and a 17-digit one each give a short message; list entries that are `null`, numbers, strings or arrays are left out.

Live from the computer, with no transport: 2,617 chains in 1 s (1,045 testnets, 32 with warnings); Base Sepolia has 11 RPCs, and `verifyRpcs` kept 2 (Tenderly's and dRPC's) after 1 failure. Through Nox: the extension e2e read the directory in 11.4 s, with 2 of Base Sepolia's RPCs that answered, and added Base Sepolia after the check; every other check passed. On the phone (release build, Hermes): 2,617 chains in 13.6 s with 2 RPCs that answered, and "Add Base Sepolia" made it active after the check.

## Token discovery (2026-11-14)

`bun test` in `packages/sdk` adds three tests on `anvil`: a token sent to the wallet's index 0 is learned ("Good Coin", not built in); a token named "Visit claim-good.com", an NFT's Transfer (4 topics) and a token sent 30 blocks before a window of 20 are not; the cursor is the newest block read, and the next scan finds a token sent after it; a lock stops the scans. A first RPC that answers a log query with "Please specify an address" gives way to the next one; with only that RPC, the network's error says that no RPC answered. `looksLikeAd` takes URLs, domains and the ad words, and leaves "USD Coin", "USDC.e", "Compound cUSDC" and "proclaim". After the review, a fourth test: of seven tokens, five are tried in the first scan (one read fails and waits), the rest in the next; a transfer in a block at or below the saved one (as after a reorg) is read again; an address archived while a token came to it gets that block when it comes back; a network that starts to show is scanned with no unlock. After the second review, a fifth: an RPC that answers each `eth_call` with JSON-RPC error -32005 ("Rate limit exceeded") leaves the tokens waiting, none learned and none dropped; with room for 3 and one learned a scan, a block range with 4 tokens is not marked read until the fourth has a place, and all four are learned in five scans (before the fix, the tokens already learned filled the list again at each read of the range, and the fourth never came). After the third review (with more than 1,000 refusals in a range that was not done, the oldest went from the list, waited again and filled it, and the range never ended: 1,200 ads before a real token, 501 scans, and the token never tried), a sixth test: seven ads and a real token, their eight transfers in one block, with room for 3 and two learned a scan. The cursor stays before that block until the real token is learned (in at most 6 scans), the seven ads are kept as refused, and they go from the list at the second scan after 5 new blocks (the first still reads the block again). The rate limit test now checks the cursor exactly: the block before the fourth token's, which did not fit.

Live, from the computer, reads only, the test wallet's index 0 on the built-in networks, 4.7 s: Arbitrum (its own RPC) and Polygon (Tenderly) answered, with no token found (index 0 holds none there); Ethereum: dRPC and 1RPC refused (1RPC: "eth_getLogs is limited to 0 - 50 blocks range"); Sepolia: PublicNode refused ("Please specify an address in your request"). So on Sepolia and on Ethereum the scan needs an RPC of the user's that answers such a query.

## The public swap (2026-11-14)

`bun test` in `packages/sdk` adds two tests. Offline, on `anvil` with Sepolia's chain ID: a network with no Uniswap venue, another token, no USDC at the address, no quote (no quoter on that chain), and a send of an old or of another preview are refused. With `SWAP_FORK_RPC`, on an `anvil` fork of Sepolia, through the real router, Permit2 and USDC: 0.01 ETH gave 282.076968 USDC (the quote; at least 279.256198); half of it came back in three transactions (an approve of Permit2, Permit2's approve of the router, the swap: 0.004997 ETH), each recorded with its kind. With the first check of Permit2's expiration, previews 1.5 s apart gave a third approve instead of the swap; the test now waits 1.5 s there, and fails with that check. After the review: a larger approve first, then a smaller swap, sets the ERC-20 allowance again to the smaller amount; the swap's deadline is Permit2's allowance's end; and after the swap the ERC-20 allowance to Permit2 is 0.

Live on Sepolia, from the test wallet's index 0, through the SDK's services: 0.001 ETH for 28.228565 USDC (the quote, at least 27.946279; 142,826 gas, [`0xeaa51477…2173`](https://sepolia.etherscan.io/tx/0xeaa514770a81d654238575f01a1cb56c9ba23bd877b043cc18eb83434fe12173)); then 14.114282 USDC back: the approve of Permit2 ([`0x3a706516…166a`](https://sepolia.etherscan.io/tx/0x3a70651699a47a59ee95bc0c4e95c4068436551471bbe43985f9c110bf6c166a)), Permit2's approve ([`0x1d2378e6…0cf7`](https://sepolia.etherscan.io/tx/0x1d2378e6b4bef55a0eabee2b31412b2455e9184e9e0f06229e42854cc9ff0cf7)), a third approve that the first check asked for ([`0x8a8f6b60…126e`](https://sepolia.etherscan.io/tx/0x8a8f6b601ab921ab05f85eff5e3dd21ed3138324c01f56dd52e23bd286b1126e)), and after the fix the swap ([`0x894376eb…514a`](https://sepolia.etherscan.io/tx/0x894376eb75bd4524654f50cad18cdcba980153590fdd428f8f73725a019d514a)), which gave exactly its quote, 0.000499516875623663 ETH. On the phone (release build, `nox` mode): the preview of 0.0005 ETH quoted 14.113807 USDC; the first confirm failed before any broadcast ("The tunnel exit refused seq 1: UpstreamClosed": Nox; nothing was sent, the nonce stayed), and the second sent [`0xea6a2f4b…59f0`](https://sepolia.etherscan.io/tx/0xea6a2f4bea1e15afc7fb836ba51af20b2bdf3637763a7cfffc084e0b8ba859f0) in 1.6 s, confirmed (142,802 gas).

## A broadcaster on a fork of Sepolia (2026-11-14)

The fork e2e (`e2e-private.mjs`, on `anvil --fork-url` Sepolia, with `ENDER_FORK=1`) adds a private send of 0.001 WETH with the gas from a RAILGUN broadcaster: the side panel's "gas from a RAILGUN broadcaster" (the private swap's button is off while it is on). Sepolia's real broadcasters answer on Waku: the preview found one in 14.1 s, with its fee in the review (0.001202460804073823 WETH from the private balance); the proof took 1.3 s; the request went over Waku, and the broadcaster answered with an error in 3.8 s ("Received response error from broadcaster.": it simulates on the real Sepolia, where the fork's notes are not). The wallet showed "The broadcaster did not send the spend (…). Nothing was sent, or it shows in the private balance after the next scan.", recorded nothing, and the private WETH stayed the same.

Found on the way: the next step, a make public of WETH with the gas from index 0, failed with "Cannot mix BigInt and other types". The engine's estimate was a bigint (1,152,038), but the SDK got it as text: RAILGUN's broadcaster client had given BigInt a `toJSON` at its send, and the channel's `JSON.stringify` then turned each bigint into a string before its replacer could tag it. After the fix (the replacer reads the raw value), the whole fork e2e passes: the broadcaster's refusal, then the make public, the private swaps both ways, and every other step. `bun test` adds three tests of the channel's JSON, with and without that `toJSON`, and a bigint that an object's own `toJSON` gives; the old `encode` fails the second. After the review, the e2e step needs the broadcaster's own refusal ("Received response error from broadcaster."), not any error, and in the side panel a change of the gas's route clears the preview shown and any preview on its way (`draft-clear`), so that an earlier preview cannot be confirmed through the route that was given up.

## Batches through EIP-7702 (2026-11-14)

`bun test` in `packages/sdk` adds two tests on `anvil --hardfork prague`, with Simple7702Account's code from Sepolia at its address: an address with no code sends two payments in one type 4 transaction, with one authorization to Simple7702Account at the nonce after the transaction's; its code is then the delegation (`ours`), and the next batch is a type 2 transaction with no authorization; both are recorded as `batch`. A batch with a call that reverts gets no preview, and nothing moves; no calls, a bad address, more than the balance, another delegation and contract code are refused.

Live on Sepolia, from the test wallet's index 7 (funded with 0.003 ETH from index 0, [`0x0abf608d…b11c`](https://sepolia.etherscan.io/tx/0x0abf608d00dee436df53809284ebf0c5e5bb594396ed9278dd0cd8517d6bb11c)): the first batch of two payments (to index 8 and 9) was type 4 with one authorization, confirmed, and index 7's code became the delegation ([`0x60a2275f…e12a`](https://sepolia.etherscan.io/tx/0x60a2275f5a03d5d0eec28c93e1573c79b0ca8a212551489b6253311dce1ae12a), 453,296 gas of a 527,656 limit: two new accounts and the authorization); the second was type 2 ([`0xf3236380…8b18`](https://sepolia.etherscan.io/tx/0xf32363809811e5d6bddc318a597739fd6297a0a61447c740510f2b84af578b18), 43,090 gas). PublicNode took the estimate's state override. After the review, each batch has a new authorization: one more test sets the address's code back to none after a preview (the batch's authorization sets it again, and the calls run), and another delegation after a preview (the send refuses, the nonce stays); a chain with no code at Simple7702Account's address, and an RPC proxy that drops the state override (skipped for the next RPC; alone, refused), are refused; so is one that drops the override for an estimate only (its gas limit would have been 62,088 against 145,159, and the batch reverted on `anvil` in the review). Live again from index 7, already delegated: a type 4 batch of two payments ([`0xbb7e165c…495f`](https://sepolia.etherscan.io/tx/0xbb7e165c0c9195c89e8047bef98fc314c441576de943c3fe61ca3142f8dd495f), 47,994 gas: the authorization of an address that exists costs less).



A small first batch ran out of gas on Sepolia. A test site's new address sent two payments of 1 and 2 wei to addresses that exist, with `wallet_sendCalls`. Its limit was 84,324 (an estimate of 45,270 with the code as an override, plus 25,000, plus 20%), and it used all of it: status 0 ([`0x2806d5dc…d797`](https://sepolia.etherscan.io/tx/0x2806d5dc0db216a057b3165498436f72dc25c8ad8497c8839330baca2954d797)). The delegation was still set, and the fee was paid. The same signed transaction on an anvil fork of the block before it succeeded with 56,106 gas: anvil prices it with EIP-7702's numbers. Sepolia's blocks now have `blockAccessListHash` and `slotNumber` (a newer fork), and its estimates differ: an empty call from an address to itself estimates 15,206, not 21,000. Estimated as sent (type 4, an authorization signed by a throwaway key, at a nonce that a nonce override makes valid), the same batch from a new address needs 88,787; with two new accounts as the targets, 457,976 against 414,629 with the code override (the authorization: about 43,000). An authorization whose nonce does not match is not applied: that estimate gives 37,196. The batch now takes the larger of the two estimates. From index 10 (new, funded from index 7, [`0x58d088ea…60af`](https://sepolia.etherscan.io/tx/0x58d088eac62c10710129c736581d38b7df37fb6f8005638adc558810465660af)), the same two payments: limit 106,544, 86,012 used, status 1, type 4, index 10 then delegates ([`0xe9d513d6…3023`](https://sepolia.etherscan.io/tx/0xe9d513d64927cf77881029ee5fec3298764d0c473cd829d98780e384b38c3023)). A test with a proxy RPC whose type 4 estimate is 10,000,000 checks that its estimate is taken, and that the authorization is the address's own, to Simple7702Account, on the chain, at the nonce after the override's, which is above 2^62. After the review, the same test has two more RPCs, each before a good one and then alone: one refuses the type 4 estimate, and one drops its nonce override (anvil then does not apply the authorization: on 2026-11-14 the override estimate was 59,975, the type 4 one 84,975, and with no nonce override 47,260). Before the good RPC, each gives way to it, with the same gas limit; alone, the preview is refused. Before the fix, such an RPC gave the fixed 25,000 again: 84,324 for the batch that ran out of gas. The second review found that the check "above the estimate with the override" is not enough for a cheap batch: one payment of 1 wei to an address that exists estimated 34,975 with the override, and 47,260 as type 4 with the authorization skipped (its own base gas). So the RPC must also show that it runs the authorization: the same type 4 estimate of a call to code that reverts (set by a state override at a random address) must fail. The test now has three batches for each bad RPC: to a new address, to one that exists, and a call with no value. Live from index 12 (new, [funded](https://sepolia.etherscan.io/tx/0x0a006866590c2217b52db3d90980aebaf588dfa9bd9ec641b903a53b90fdde01)): the RPC passed the check, and the small first batch had a limit of 106,544 and used 86,012, status 1 ([`0x951bf334…be10`](https://sepolia.etherscan.io/tx/0x951bf334a6fad17b045d9c7b7465a23d34e17bd114f2cddfd3180f2cbac1be10)).

## A public swap of USDC in one transaction (2026-11-14)

`bun test` in `packages/sdk` adds a refusal (one transaction with no batch service) and, with `SWAP_FORK_RPC`, a test on an anvil fork of Sepolia: index 0 buys USDC with 0.01 ETH, then sells half of it with `oneTransaction`. There is no approve first: one preview, kind `public-swap`, whose call goes to the address itself with the delegation to Simple7702Account, and whose calls are USDC's `approve` of Permit2, Permit2's `approve` of the router and the router's swap (and, after the review, both approves again for 0: five calls). It is a type 4 transaction; the USDC goes down by the amount, the ETH comes, the address's code is the delegation, and both allowances are 0 after it. A buy with ETH from the delegated address then works too (the router's SWEEP and TAKE send ETH to the account's code). The test reads the receipt in a loop: ethers' `waitForTransaction` waited for good on anvil when the receipt was not there at its first ask (it waits for the next block, and anvil mines none).

Live on Sepolia, from the test wallet's index 7 (already delegated), through the SDK's services and the built-in RPC: 0.0003 ETH for 9.650078 USDC ([`0xa6189fad…1d35`](https://sepolia.etherscan.io/tx/0xa6189fad71a37e6b440cec563427c17a4c3634bbf08191b2c78e507790a31d35)), then all of it back in one transaction ([`0x93ec4d9d…17f4`](https://sepolia.etherscan.io/tx/0x93ec4d9dc94c602c1e91d0e3b93a5ac9f3db41c869e2edcde4545d8fa06617f4), type 4, 272,498 gas of a 502,748 limit; the quote was 0.000305918911031301 ETH). After it: no USDC, nothing allowed to Permit2 or in it, and 0.002997918891440635 ETH.

With #48's gas fix, from a new address, so that the first delegation is in the swap's batch: index 11, funded from index 7 ([`0x8516bc83…31d9`](https://sepolia.etherscan.io/tx/0x8516bc8343ac87abea19b646b80c16166ace30785f2a08c004af349519ec31d9)), bought 9.648186 USDC with 0.0003 ETH ([`0xe9f4fe23…5925`](https://sepolia.etherscan.io/tx/0xe9f4fe23484f30bbc6b9c1bad096e83f65bee70eb8a4103d2f7e415fff1c5925)), then sold all of it in one transaction ([`0x7979d198…cc38`](https://sepolia.etherscan.io/tx/0x7979d19832e46cdfc4efa1382e6855ea673536e32f14d427db9944272800cc38), type 4, 307,688 gas of a 524,247 limit). After it: no USDC, nothing allowed to Permit2 or in it, and index 11 delegates to Simple7702Account.

After the review (a partial fill takes less than the amount, so both allowances could stay above 0), the batch sets both to 0 after the swap: five calls. The fork test checks the five calls, both approves for 0, and both allowances at 0 after it. Live from index 11, now delegated: 9.647781 USDC for 0.0003 ETH ([`0xe97a2433…d0cd`](https://sepolia.etherscan.io/tx/0xe97a24336cf68f1c7eeed1b397b7141ca41f8894d274f0a6a09451bc2fe2d0cd)), then all of it back in one transaction of five calls ([`0xe9efda3f…2d5a`](https://sepolia.etherscan.io/tx/0xe9efda3fd7c6196aee2ae29995fbed713b7be9851433b17e792e4dfc690c2d5a), type 4, 186,591 gas of a 385,190 limit): no USDC after it, and nothing allowed to Permit2 or in it.

## A site's calls through EIP-5792 (2026-11-14)

`bun test` in `packages/sdk` adds a test on `anvil --hardfork prague`, with Simple7702Account's code at its address. Refused with no question: version 1.0 (-32602), another network (5710), a capability that is not optional on the request or on a call (5700), 21 calls (5740), no calls, a call with no `to`, a call to the site's own address, another sender (-32602), and a site that is not connected (4100). Two payments (0.01 and 0.02 ETH) in one transaction, with an optional capability: the question is `calls`, with both calls and `delegates: true`, and its preview ends; after the user's yes the site gets a new 32-byte ID, and `wallet_getCallsStatus` gives 200 with one receipt. The transaction is type 4, to the site's address; both payments arrived, the address delegates to Simple7702Account, and the history has it as the site's, with the amount of both. Another site gets 5730 for that ID, and so does an unknown one; the same ID again is 5720. The next calls, with the site's own ID (`mine-1`), have `delegates: false`, and the site gets that ID back. The user's no is 4001. A call that reverts gets the RPC's own error (3) with no question, and nothing moves. Another delegation at the address is 5760. After a lock and an unlock, the ID is unknown (5730). `wallet_getCapabilities` gives `ready` on the four built-in networks and `unsupported` on the site's own (31337).

After the review, more checks. A question with no delegation, then the delegation cleared on the chain: the approval refuses (5760), sends nothing, and the code stays empty. Another connected site may use the same ID (`mine-1`), and gets 5730 for this site's. With an RPC whose pending count is late (always 0), a batch at nonce 6 takes 6 and 7 (its authorization's), and the next transaction is 8. An approval that waits on its broadcast across a lock and an unlock, and then fails (the RPC sends it and answers "request timed out"), does not remove the new unlock's calls of the same ID. Found on the way: anvil's pool then kept the new transaction (nonce 2) waiting, as if for a nonce 1 that the old one's authorization had used; the account's nonce was 2. A node reads the account's nonce again at each block. The POC's question line now shows each call (`to`, value, data) from the start, before the preview ends; the e2e checks it.

The extension's e2e (`bun run e2e`) adds a step on its local anvil chain (`--hardfork prague`, with Simple7702Account's code set): the site `app.uniswap.org` switches to the chain and sends two payments (1 and 2 wei) with `wallet_sendCalls` through the core's own port, as the side panel's buttons do. The side panel's question says "2 calls in one transaction (the address delegates to Simple7702Account, for good)" with its fee and preview; after Approve, the site gets an ID, `wallet_getCallsStatus` gives 200, both addresses have their wei, the site's address delegates, and the history has `site confirmed 0.000000000000000003 ETH` with the hash, which is still there after the restart. All checks passed (147 s).

Live on Sepolia, through the SDK's services and the built-in RPC: a test site's new address, funded from index 7, sent two payments (1 and 2 wei, to index 8 and 9) with `wallet_sendCalls`. The first run found the batch's gas bug: the transaction ran out of gas at 84,324 ([`0x2806d5dc…d797`](https://sepolia.etherscan.io/tx/0x2806d5dc0db216a057b3165498436f72dc25c8ad8497c8839330baca2954d797), status 500; see the batches section). With the fix, from another new site address ([funded](https://sepolia.etherscan.io/tx/0x16efa197674eeb9a130cfd83100ffe340702a57696ef9b03eb9045528bc0ab6d)): the question had `delegates: true`, a most fee of 3,409,408 wei, and a preview of both payments; the status was 200, type 4, 86,012 gas ([`0x35b954bd…44a9`](https://sepolia.etherscan.io/tx/0x35b954bd56aa496044df6b535a277714d16bd79a6f4c91d1494a380e62f544a9)), and the address then delegates.

On the phone (an Android 14 phone, release build of 52124e6), over WalletConnect's relay: the dapp's script (`CALLS=1`) paired, and the session had `wallet_sendCalls` and `wallet_getCallsStatus` among its methods. Its address (`wc.example.org`, funded from index 7, [`0xc322f91d…94a0`](https://sepolia.etherscan.io/tx/0xc322f91dd25a804795007a6ee68a1e25b89509d9ff0b616d33394664f55894a0)) asked for two payments (1 and 2 wei, to index 8 and 9). The question showed both calls with their recipients, values and data, "the address delegates to Simple7702Account, for good", the fee (3,409,408 wei) and the preview. After Approve, `wallet_getCallsStatus` gave 200 ([`0x6f2a9f73…6930`](https://sepolia.etherscan.io/tx/0x6f2a9f730b45a5141b58da1663c918edd97930b6cc43a13bffd9ac4a492a6930)).

## One wiring for both hosts (2026-11-14)

`createWallet` builds and wires every service from the host's ports, and both test hosts now call it in place of their own wiring. `bun test` in `packages/sdk` adds two tests. One wallet with a scripted engine and `bun:sqlite`: each wallet service is `locked`; there is no WalletConnect without its options; `app` is the network list, the transport and the wallet's name; batches and the public swap are there. After `vault.create`, the session opens, and the address book, the sites, the token list, the send, the site requests, the spend and the browser are `ready` (the balances and the public balances are not `locked`); with no `appKey`, the network list stays closed, as the host opens it. After `vault.lock()`, each one is `locked` again. With WalletConnect's options, WalletConnect is there (`off` until an unlock). The extension's e2e (it passes `appKey`) passed: all checks, 172 s. The fork e2e of the private flows failed twice at the broadcaster step, with no answer from a broadcaster ("Request timed out.", after about 336 s; on a pass, the refusal comes in about 4 s); the same step passed on `main` in between (341 s), and the third run of this branch passed (233 s): RAILGUN's Waku broadcasters did not answer for a time. On the phone (a release build of 34f643f), the app database opened at start through `app` (the wallet's name, "Phone test wallet", and the network list, Sepolia, ready), the session opened, the four RAILGUN networks scanned (33 private activity items), and every request went through Nox (the SDK's 29, the engine's 136, none direct).

## Expo SDK 58 on the phone (2026-11-14)

`npx expo install expo@~58.0.25`, then `npx expo install --fix`: `expo` 58.0.25, React Native 0.88.1, React 19.3.0, `expo-secure-store` 58.0.3, `expo-sqlite` 58.0.17, `expo-status-bar` 58.0.5 (its config plugin is now in `app.json`), `react-native-webview` 14.0.1 (from 13.16.1) and `@types/react` 19.3.0. The typecheck then failed in `src/browser.tsx` and `src/engine.tsx`: `react-native-webview` 14.0.1 declares `class WebView<P = undefined> extends Component<WebViewProps & P>` (13.16.1: `P = {}`), and `WebViewProps & undefined` is `never`, so every prop was refused. With `WebView<object>` (the element and the refs), every package typechecks.

`expo prebuild --platform android --clean` (the OpenSSL plugin still applies), then the release build: 719 s for this first native build, and the engine document is 13.50 MB (under the WebView's limit of about 14). Installed over the SDK 57 build (the same signature; the app's data stays). On an Android 14 phone: the unlock with the password worked; the session opened with the wallet's name from the app database; WalletConnect was ready; the four RAILGUN networks scanned (33 private activity items); every request went through Nox (the SDK's 30, the engine's 66, none direct); Poseidon took 0.19 ms a hash.

The dapp browser on `react-native-webview` 14.0.1 (the release build of 221a6ea): MetaMask's test dapp (`metamask.github.io/test-dapp/`) opened, and its injected provider gave chain `0xaa36a7` and the site's address (`0x233f…805f`, connected before the upgrade). Its `personal_sign` showed in the app as a `sign` request; after Approve, the dapp got a signature that recovers to that address.

## An authorization with a zero byte (2026-11-14)

The full SDK suite once failed in the EIP-5792 test: anvil refused the batch's type 4 transaction with -32602, "Failed to decode transaction"; isolated, the test passed. ethers 6.14.3's `formatAuthorizationList` puts `a.signature.r` and `a.signature.s` into the RLP as 32-byte strings, where the transaction's own signature goes through `toBeArray` (minimal bytes): an `r` or `s` that starts with 0x00 makes a non-canonical integer, which a strict decoder refuses. ethers 6.17.0 writes `toBeArray(a.signature.r)` and `toBeArray(a.signature._s)`. A test now finds the nonce at which the address's authorization has such an `r` or `s` (it signs for each nonce in turn), sets the address's nonce to it on anvil, and sends a batch: with 6.14.3 it failed, and the wallet said "The network did not answer. The transaction can still arrive: it shows as pending."; with the patch it is confirmed and the address delegates. Moving to ethers 6.17.0 instead put a second ethers (6.14.3) under RAILGUN's three packages, which pin it. A second test has two RPCs that refuse the broadcast with anvil's words and with geth's (`rlp: non-canonical integer (leading zero bytes) for *big.Int, decoding into (types.SetCodeTx).AuthList`): the send now ends as a refusal, with no record; before, it said that the network did not answer.


## NFTs with no indexer (2026-11-15)

The tests (`test/nfts.test.ts`, on anvil, with test contracts compiled with solc 0.8.24) cover the parts that a live chain cannot set up on demand. An ERC-721 with on-chain (`data:`) and `ipfs://` metadata, an ERC-1155 with an `https://…/{id}.json` template, minted with `TransferSingle` and `TransferBatch`, and an ERC-721 whose collection name is an ad: the scan found the five NFTs, in the order of their logs. It refused the ad, with its block, and dropped an NFT that came and went on before the scan. An NFT minted 30 blocks before a window of 20 was not found; `add` added it. An `http` image is not kept; an `ar://` one goes through arweave.net, and `image_data` (SVG) becomes a `data:` URL. Only the three metadata documents at a URL went through `fetchBytes`; no image did. A hidden NFT stayed hidden after a scan that read its blocks again and after a lock; an `add` brought it back. With the metadata server down, both found NFTs waited (at the end of the waiting list); an NFT added by hand showed with no metadata, and the first refresh after the server came back read it; the next scan learned the ones that waited. A send of the ERC-721 and of 2 of 3 ERC-1155 items confirmed; each confirmed send refreshed the list (the ERC-721 went, the ERC-1155 count went to 1), and the records kept the IDs after a lock. Refused: a send to the holder, more items than the address holds, zero items, an ID that the address does not hold, and an ERC-721 to a contract with no `onERC721Received` ("This transfer fails").

The review found reads in flight that wrote back an NFT hidden meanwhile, and metadata retries that always went to the same first NFTs. Four more tests hold each read's metadata fetch (a gate), or make the database or an RPC fail. A hide during a refresh and during a scan wins. A hide whose write fails changes nothing, and the scan keeps the NFT. With 6 NFTs whose servers were down, and #1 to #5 still down, the first refresh asked #1 to #5, and the next unlock read #6. The retries skip a network that left the list, and a read that fails on the chain counts as a try. Each of these tests failed on the code before its fix.

On Sepolia (block 12,134,998), index 0 deployed the test contracts and minted to itself: an ERC-721 #1 whose metadata is an https JSON (the Sepolia entry of `ethereum-lists/chains` on GitHub), an ERC-721 #2 with `data:` metadata and an https image (5.7 KB), an ERC-1155 #1 ×5 with `data:` metadata, and an ERC-721 of a collection named "Visit claim-ender.com". On the phone (release build of 95de1cb), the first scan after the unlock found three NFTs: #1 as "Ethereum Sepolia" (its metadata through Nox), #2 as "Ender test #2" with its image (through Nox, `nftImages`), and the ERC-1155 ×5 with its image. It refused the ad. Ethereum's built-in RPCs refused the log query, as they do for tokens. A send of #2 to index 1 showed "Send 1 of Ender Test NFTs #2" and confirmed ([`0xb9c477f4…ae4a`](https://sepolia.etherscan.io/tx/0xb9c477f402057dea8329e24ee4e77aa91ebda67c8b396f4484bd0a836c57ae4a), 34,029 gas); `ownerOf(2)` is index 1. The list then showed two NFTs: the confirmed send refreshed it.
