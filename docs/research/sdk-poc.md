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
| Engine store | Not read on the device. It is the same engine code as in the extension, so the known issue in [summary.md](../summary.md) applies. |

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
| Engine store (`level-js-railgun.db`, IndexedDB, 62,621 records) | No phrase. One record holds the 0zk address as plaintext; it is on disk in a `.ldb` file too. Only the phrase and the address were searched for. The engine source shows more: it writes the wallet's decrypted commitments as plain MessagePack (see the known issues in [summary.md](../summary.md)). |

### Encrypted SQLite in a browser

The build is `@journeyapps/wa-sqlite` 2.0.10 (PowerSync's fork), file `dist/mc-wa-sqlite.mjs`: SQLite3 Multiple Ciphers, ChaCha20 by default. The VFS is `AccessHandlePoolVFS` (OPFS sync access handles, in a dedicated worker), the family that expo-sqlite uses on web. Two things were needed:

1. **The cipher VFS layer.** Multiple Ciphers encrypts in a VFS of its own. A JS VFS registered through wa-sqlite has none, so `PRAGMA hexkey` failed with "Encryption is not supported by the VFS". The fix is `sqlite3mc_vfs_create('ender', 1)` after `vfs_register`: it wraps the OPFS VFS as `multipleciphers-ender` and makes it the default.
2. **The key before any statement.** The first version ran `SELECT sqlite3mc_version()` on the wallet database before the key, to check the build. On a new file this works. On an existing file, preparing any statement loads the schema, which reads page 1 without the key, so every reopen failed with `file is not a database`. The build check now runs on a `:memory:` connection, and the wallet database gets `PRAGMA hexkey` first.

One run left a 16 KB rollback journal in the pool, because `browser.close()` stopped a balance write. A later run did not, and that open recovered nothing; a hot-journal recovery is not yet tested.
