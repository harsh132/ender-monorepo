# Ender summary

Ender is a self-custody Ethereum wallet with a RAILGUN private balance. It will ship as an Android and iOS app and as a Chrome extension. Both use one SDK. It is alpha software on Sepolia, and it must not hold real funds.

| File | Read it for |
|---|---|
| summary.md | What Ender is, the plan, and its state today |
| [decisions.md](decisions.md) | Each decision with its date and reason |
| [operations.md](operations.md) | How to build, test and run |
| [research/](research/README.md) | Findings from proofs of concept |

## Plan

The SDK starts from the core of the Ender mobile app (`harsh132/ender-wallet`): its SQLite database and its flows. The extension adds the parts from Canon (`harsh132/canon`): Nox, the gas sponsor, a public address for each dapp, and the inpage provider.

| Package | Contents | Runs in |
|---|---|---|
| `packages/sdk` | Services with state, actions and `subscribe`. The SQLite schema. No React, Expo or Chrome imports. | Mobile: Hermes. Extension: the offscreen document. |
| `packages/engine` | The RAILGUN engine host: it runs the RAILGUN SDK and answers engine commands | A browser runtime. Mobile: a hidden WebView, because Hermes has no WebAssembly. Extension: the offscreen document. |
| `packages/react` | React hooks over SDK services | Both apps |

Steps:

1. A proof of concept with one service, `balances`, in two hosts: Hermes on Android (`poc/mobile`), then a Chrome extension (`poc/extension`).
2. Move Ender's mobile app into `apps/mobile`, and its core into `packages/sdk`.
3. Build `apps/extension` on the SDK, with Canon's parts.

## State today

| Part | State |
|---|---|
| `packages/sdk` | The `balances` service, the engine protocol and channel, the ports, key derivation and a proof-of-concept schema |
| `packages/engine` | The engine host for the commands that `balances` uses, its WebView entry, and the engine's store on encrypted SQLite (`sql-store.ts`) |
| `packages/web-sqlite` | Encrypted SQLite (SQLite3 Multiple Ciphers over OPFS) in a worker, and its client for the `Sql` port. Used by the extension's offscreen document and by the mobile engine WebView. |
| `packages/react` | `useStore` and `useBalances` |
| `poc/mobile` | Works on an Android 14 phone: every check in [research/sdk-poc.md](research/sdk-poc.md) passes |
| `poc/extension` | Works in Chromium: every check in [research/sdk-poc.md](research/sdk-poc.md) passes |

## Known issues

- **Deleted plaintext can stay on disk for a time.** Builds before 2026-11-11 kept the RAILGUN engine's store in IndexedDB, with the wallet's decrypted notes. The engine host now deletes that database at start, but Chrome keeps the deleted bytes in its IndexedDB LevelDB files until it compacts them, and a page cannot force that. See [research/sdk-poc.md](research/sdk-poc.md).
- **One wallet for each session.** The engine's store is keyed for one wallet. To open another wallet, the app (or the extension's offscreen document) must start again.
