# Decisions

Newest first.

| Date | Decision | Why |
|---|---|---|
| 2026-11-11 | The RAILGUN engine's store is an `abstract-leveldown` back end over the `Sql` port (`packages/engine/src/sql-store.ts`): one table, keys and values both in the encrypted file, keyed from the phrase (`engineStoreKey`). The old IndexedDB store is deleted at start. | On `level-js` the engine writes the wallet's decrypted commitments as plain MessagePack, and the keys name the wallet's tree positions. Encrypting only the values would leave those keys. |
| 2026-11-11 | The engine store commits at most once a second, with a savepoint for each batch | One transaction for each of the engine's ~2,500 batches journaled and encrypted the same pages again and again: a first open took 96 to 109 s. With group commit it takes 32 s, less than the 39 to 46 s on IndexedDB. A crash loses at most a second of engine writes; the engine's scan position is in the same file, so it scans that part again. |
| 2026-11-11 | `countNamespace` and `getNamespaceKeys` of RAILGUN's `Database` get one-query paths on the SQL store (`installSqlFastPaths`) | On IndexedDB they use native `count()` and `getAllKeys()`; on any other store they walk every key, and the engine counts a whole tree level. The patch checks the methods by name at start. |
| 2026-11-11 | One SQL worker for each document, in `packages/web-sqlite` | The OPFS pool VFS has no locks. The extension's offscreen document uses one worker for the SDK's database and the engine's store. The mobile engine WebView makes its worker from a blob URL, with the WebAssembly inlined, because its document has no files beside it. |
| 2026-11-10 | Extension database: `@journeyapps/wa-sqlite` (SQLite3 Multiple Ciphers build) over `AccessHandlePoolVFS`, in a worker, wrapped with `sqlite3mc_vfs_create` | Maintained (release 2026-10-27), MIT, and the VFS family that expo-sqlite uses on web. Not tested: `sqlite-wasm-cipher` (last release 2025-10) and `@evolu/sqlite-wasm`. Without the wrap, the cipher refuses a JS VFS. See [research/sdk-poc.md](research/sdk-poc.md). |
| 2026-11-10 | The database key is the first statement on a wallet database; the cipher check runs on `:memory:` | Any earlier statement loads the schema without the key, and the file then fails to open. |
| 2026-11-10 | The extension's core keeps state in the offscreen document; UI pages get it over a port | A UI page can close at any time. The reopened page had the full state in 62 ms. |
| 2026-11-10 | The engine host is its own package, `packages/engine` | It needs a browser runtime. Mobile bundles it into the WebView document; the extension will run it in the offscreen document. One code path and one esbuild shim table (`build.mjs`) for both. |
| 2026-11-10 | RAILGUN wallet 11.3.0 and engine 9.9.1 | Canon's versions, the newest, and Canon's build already works with them. Ender used 10.9. |
| 2026-11-10 | The SDK reaches the engine only through the `Engine` port, and imports no RAILGUN runtime code | Hermes cannot run the engine. The same protocol works over a WebView (as JSON, with bigints tagged) and in the same document (direct calls). |
| 2026-11-10 | One monorepo, `ender-monorepo`, for the mobile app, the extension and the SDK | One product, one SDK. Ender (mobile) and Canon (extension) each had their own send, swap, vault and look. |
| 2026-11-10 | The SDK starts from Ender's core, not Canon's | Ender's core is larger and has the SQLite database and the flows. Its screens already call flow hooks, so the logic is separate from the UI. |
| 2026-11-10 | The SDK has no React | In the extension, the side panel and the popup stop when they close. Sync, proofs, WalletConnect and dapp requests must continue, so the SDK runs in the offscreen document, where React does not render. |
| 2026-11-10 | On mobile, the SDK runs in Hermes. Only the engine runs in a WebView. | The SDK logic needs no WebAssembly. This keeps Ender's present split. |
| 2026-11-10 | Every database is encrypted, on every platform | Balances and activity, including private ones, must not be readable from the disk. Mobile: SQLCipher through `expo-sqlite`. Extension: SQLite3 Multiple Ciphers as WebAssembly, over OPFS. Since 2026-11-11 this includes the RAILGUN engine's store. |
| 2026-11-10 | `bunfig.toml` sets the hoisted linker | React Native autolinking and Metro expect one flat `node_modules`. |
