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
| `packages/engine` | The RAILGUN engine host: it runs the RAILGUN SDK and answers engine commands | A browser runtime. Mobile: a hidden WebView, because Hermes has no WebAssembly. Extension: a frame of the offscreen document. |
| `packages/react` | React hooks over SDK services | Both apps |
| `packages/design` | The design as data: colours, shadows, motion, type scale, icons and the eye. Also the rules and the texts that both apps must have the same: how an amount, an address and a time are written, and what each transaction says the chain shows. No React. | Both apps |

Steps:

1. A proof of concept with one service, `balances`, in two hosts: Hermes on Android (`poc/mobile`), then a Chrome extension (`poc/extension`). Done.
2. The SDK, from Ender's core, one PR for each part: the database (done), the vault (done: a password, and quick unlock with biometrics on mobile and a passkey in the extension), accounts (done: the address book, and a session that opens the wallet database at each unlock and closes the services at each lock), networks (done: Ender's network list, the user's networks and the active network), public balances and send (done: the balances of each address on every network, the user's tokens, a setting that hides the testnets, and a send with a preview and a record), the private balances on every RAILGUN network (done: one scan at a time, with the state of each network), the private flows (done: make private, make public, private send, and a private swap of the native currency and USDC), then Canon's parts (all done: a public address for each dapp, the ETA, the sponsor (the client for Canon's sponsor), RAILGUN broadcasters for a private spend's gas, and Nox), and NFTs (done: ERC-721 and ERC-1155, found in the chains' logs with no indexer, and sent). The `poc/` apps stay plain test hosts.
3. The UI: a new design for both apps. The first one was Hearth. Instrument replaces it ([decisions.md](decisions.md), 2026-12-02): its mock-up is `docs/research/home-mockup`, and the extension is rebuilt in it one part at a time (see `apps/extension` below). `apps/mobile` is React Native; `apps/extension` is React DOM with CSS, with its own screens. They share `packages/design` (done) and the hooks in `packages/react`. The extension comes first, on a mock wallet with sample data, so that the whole UI can be tried; the SDK is connected after that. It runs in parallel with the SDK work, on its own branches, and does not change the SDK's packages or `poc/`. Ender's and Canon's screens are not moved.

## State today

| Part | State |
|---|---|
| `packages/sdk` | `createWallet` (every service below, wired from the host's ports), the `balances` service, the engine protocol and channel, the ports, key derivation, the database layer (Ender's wallet and app schemas with their migrations, and the settings repository), the vault (Ender's keystore with a password, and quick unlock through a `PasswordGate` port), the session (one shared wallet database connection, opened at each unlock and closed at each lock; a reset that deletes the wallet's databases and the engine's store), the address book (`accounts`), the wallet's name (`walletName`), the network list (`networks`, with a check of each new RPC's chain ID, and the public chain directory for "Add network"), the public balances on every network (`publicBalances`), the token list with the user's tokens (`tokens`), the public send with the record of what the wallet sent (`send`), a public swap of the native currency and USDC on Uniswap v4 (`publicSwap`; USDC also in one transaction, through a batch), the tokens found in the networks' Transfer logs (`tokenDiscovery`), the NFTs of the public addresses (`nfts`: found in the networks' logs by `nftDiscovery`, their metadata and images through Nox with `nftImages`, added by hand, hidden, and sent), batches of calls through the address's own EIP-7702 account (`batch`), a public address for each site (`sites`), its provider requests (`siteRequests`, with a preview of each transaction, and a site's calls in one transaction through EIP-5792) and their icons (`icons`, through Nox), WalletConnect (`walletConnect`), recipients (`checkAddress`, `parseScan` and `resolveName` for ENS names), the dapp browser's engine (`browser`: the injected provider, the address bar's rules, history and bookmarks), the transport that sends every RPC request through Nox or direct (`transport`), the private balances on each RAILGUN network that shows, the private activity from the engine's own history (`privateHistory`), with when the pending notes can clear and whether RAILGUN's TXID queue stopped (`balances`), make private (`shield`), and make public, private send and a private swap (`spend`), each with the gas from a public address or from Ender's sponsor. |
| `packages/engine` | The engine host for the commands that `balances`, `shield` and `spend` use (with `stop` and `reset`), the Nox worker that its requests and the SDK's go through, the snarkjs prover, its WebView entry, and the engine's store on encrypted SQLite (`sql-store.ts`). The host runs in a document of its own on both platforms, which a lock replaces. |
| `packages/web-sqlite` | Encrypted SQLite (SQLite3 Multiple Ciphers over OPFS) in a worker, and its client for the `Sql` port. Used by the extension's offscreen document and by the mobile engine WebView. |
| `packages/react` | `useStore` and `useBalances` |
| `packages/design` | The dark and the light theme with Instrument's materials (colours and shadows), the motion values, the type scale, the icons, the eye (32 and 16 pixels) with its blink, the sigils (the avatars of addresses), the Dotrice font file (`fonts/`), how the apps write amounts, addresses and times (`format.ts`), and what each transaction says the chain shows (`privacy.ts`). The extension's build turns the values into CSS variables. |
| `apps/extension` | Works in Chromium, on a mock wallet: sample data, no keys, no SDK. The sample wallet has what Instrument's screens need: holdings on two networks, in the private balance and in four public addresses (three accounts and the address of one site). In Instrument: the components and the style sheet, the frame (three views that a dock goes between: home, the public addresses and the settings, with the screens above them), home (the eye that shuts to hide the balances, the total, the tokens, the NFTs and the activity with a network selector; a token opens in a sheet with its private and public parts on each network) and the public addresses (the accounts and the address of each site with what each one has, one address in a sheet, a new address, the archive). The search has its field only. The other screens have Instrument's look and still Hearth's structure, with the two balances of the active network and the active address: the setup flow (a new wallet or a recovery phrase, a password, the passkey offer), the lock screen, receive, send, make private and make public, swap, an activity's details, the settings (accounts, networks, connected sites, security, theme) and the requests from sites (to connect, to sign). All are in the side panel and in both themes. A request shows in the side panel, or in its own small window when the panel is closed. |
| `poc/mobile` | Works on an Android 14 phone: every check in [research/sdk-poc.md](research/sdk-poc.md) passes |
| `poc/extension` | Works in Chromium: every check in [research/sdk-poc.md](research/sdk-poc.md) passes |

## Known issues

- **Memory is released, not erased.** At a lock the vault drops the phrase and the engine's document is replaced, but JavaScript cannot overwrite memory: until the runtime reuses it, a dump of the process memory can still hold the keys.

- **Deleted plaintext can stay on disk for a time.** Builds before 2026-11-11 kept the RAILGUN engine's store in IndexedDB, with the wallet's decrypted notes. The engine host now deletes that database at start, but Chrome keeps the deleted bytes in its IndexedDB LevelDB files until it compacts them, and a page cannot force that. See [research/sdk-poc.md](research/sdk-poc.md).
