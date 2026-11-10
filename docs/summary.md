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
| `packages/engine` | The engine host for the commands that `balances` uses, and its WebView entry |
| `packages/react` | `useStore` and `useBalances` |
| `poc/mobile` | Works on an Android 14 phone: every check in [research/sdk-poc.md](research/sdk-poc.md) passes |
| `poc/extension` | Works in Chromium: every check in [research/sdk-poc.md](research/sdk-poc.md) passes |

## Known issues

- **The RAILGUN engine's own store is not encrypted.** The engine host keeps its data in IndexedDB (`level-js`). The engine encrypts only the wallet credentials there (`putEncrypted`). It writes the wallet's decrypted receive and send commitments (token, amount, and the other note data) as plain MessagePack (`AbstractWallet` in `@railgun-community/engine`). So the SDK's own database is encrypted, but this one is not. The extension test also found the 0zk address there as plaintext. Options, not yet decided:
  1. Back the engine's store with the encrypted SQLite: one key-value table, keys and values both encrypted. Speed is not measured.
  2. Encrypt only the values in a `level` wrapper. The keys stay plaintext, and they hold tree positions, which tell which on-chain commitments are the wallet's.
  3. Keep the wallet's records in memory and scan again at each start. Slow on mainnet.
