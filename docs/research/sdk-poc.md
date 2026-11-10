# SDK proof of concept (2026-11-10)

The SDK service `balances` ran in Hermes on Android (`poc/mobile`), with the engine in a WebView. The test wallet is the Sepolia wallet from Canon's e2e profile.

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
