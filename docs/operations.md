# Operations

## Setup

Needs Node 22+, Bun 1.4+, and for Android a JDK 17+ and the Android SDK. The public balance and send tests, and the e2e checks of `poc/extension` and `apps/extension`, also need `anvil` (Foundry) on the PATH: they use a local chain, with no real funds.

```bash
bun install
```

## Commands

| Command | Does |
|---|---|
| `bun run typecheck` | Type-checks every workspace |
| `bun run check:sdk` | Fails if `packages/sdk` imports React, React Native, Expo or `chrome` |
| `bun test` in `packages/sdk` | The service, session, address book, network list, channel and database tests, with `bun:sqlite` as the SQL port and a scripted engine. The public balance, send and NFT tests start `anvil` and deploy a test token or test NFTs; without `anvil` they are skipped. The WalletConnect test pairs a dapp's client with the wallet on WalletConnect's real relay; it needs `anvil` and a project ID in `WC_PROJECT_ID`, else it is skipped. The public swap's fork test runs real swaps on an `anvil` fork of Sepolia; it needs a Sepolia RPC in `SWAP_FORK_RPC` (for example `https://ethereum-sepolia-rpc.publicnode.com`), else it is skipped. |
| `bun test` in `packages/engine` | The engine store tests, through RAILGUN's own `Database` class, with `bun:sqlite` as the SQL port |
| `bun test` in `packages/design` | The eye's grids and blink, the sigils, the text contrast of each theme, how the apps write amounts, addresses and times, exact amounts (base units, sums, dollars to tokens rounded down), and what each transaction says the chain shows |
| `bun test` in `apps/extension` | The sample wallet's holdings and their sums; the mock wallet's transactions, each on its network and at its address; what the mock must never do (keep a phrase, a password or a receiver that the user types; write over another page's wallet); what the search finds, in what order; what the form of a payment takes from the wallet's data; the exact amount that a form gives (typed, "Max", dollars) and that the mock keeps; and a token that is not built in (its own asset, with no dollar value) |

## Extension (`apps/extension`)

The real extension. It has two builds:

| Build | Command | Out folder | Wallet |
|---|---|---|---|
| The wallet | `bun run build` | `dist/` | The SDK in the core (the offscreen document). It has the vault, the session and the wallet's name; the other parts of the wallet are empty until later steps connect them. |
| The mock | `bun run build:mock` | `dist-mock/` | Sample data, no keys, no SDK. For the smoke check and to try the UI. |

1. Copy `apps/extension/.env.example` to `apps/extension/.env`. Set `SEPOLIA_RPC` to an RPC that serves archive `eth_getLogs` (Ankr with a key works). For the private balances on the mainnets, also set `ETHEREUM_RPC`, `ARBITRUM_RPC` and `POLYGON_RPC`: a network with none scans with its free RPCs, and its scan can fail. The build reads `.env` (or the same names in the environment); the mock build needs none.
2. In `apps/extension`, run `bun run build`.
3. Load `apps/extension/dist` as an unpacked extension (`chrome://extensions`, with Developer mode on). Click the toolbar icon to open the side panel.

The service worker keeps the core open. A page asks it for the core before it connects, and connects again when the port closes. To start again, delete the wallet in the settings (Security).

`bun run e2e` builds the wallet and checks it in headless Chromium, with no real funds: it creates a wallet with a new phrase, sees every view open, checks that a page cannot call an action that the core does not list (`vault.phrase`, `accounts.signer`, `session.open` and others), locks, refuses a wrong password, unlocks, changes the password (the old one is then refused), shows the phrase (it must be the phrase of the creation), names the wallet, turns on quick unlock with a virtual passkey that has PRF and unlocks with it, restarts the browser with the same profile (the wallet is there, locked, with its name), looks for the passwords and the phrase on the disk (they must not be there), and deletes the wallet (the setup starts again). Then the read side, with no real funds: it imports anvil's test phrase (its public address must show as "Account 1"), starts `anvil` on port 18545, adds it as a network through the link (no screen adds a network yet), sets 3 ETH on it and refreshes the public balances (home and the address's sheet must show exactly 3 ETH on it, with no dollar value: a network that the user adds has no price; each built-in token on home must have a dollar value), turns on "Make incoming private" (a toast must say that it is not available yet, and the switch must stay off), makes a new address with it on (none is made) and with it off, renames the new address and archives it through the link (it can have real Sepolia test funds, and the screen keeps "Archive" off for an address with funds), checks Receive (the private `0zk` address once the engine has the wallet, and the public address), locks (no state that the page gets may have an address or a balance, except the vault's keystore address), unlocks (the rename and the archive must still be there), and removes the network. The test phrase's addresses are public test keys: other people send them Sepolia funds, so the check does not compare totals. It needs `CHROME` (a Chromium binary) and `anvil` on the PATH. It uses a new profile in `.cache/e2e-profile`, and saves pictures to `.cache/e2e-shots`. The passkey prompts go to the virtual authenticator only: the check never opens the computer's own passkey prompt.

The mock wallet (`src/wallet/mock.ts`):

- It keeps no recovery phrase, no password and no receiver's address. Every password opens it, except the word `wrong`, which shows the error. After the panel opens again, a payment that you made shows without its receiver.
- The settings have a Developer part: it makes a sample site ask to connect or to sign 5 seconds later (close the side panel in that time to see the request's own window), and it resets the balances and the activity.
- A transaction changes the sample balances and adds to the activity. A private one first shows the proof step. A payment to `0x000000000000000000000000000000000000dead` fails, to show the error.
- Its data is in the extension's local storage. To start again, delete the wallet in the settings (Security). A build that changes the shape of the stored data has a new storage key (`KEY` in `mock.ts`): the wallet then starts at the setup.

`gallery.html` (open `chrome-extension://<id>/gallery.html`) shows every component in both themes.

`bun run smoke` builds the mock and walks its screens and flows in headless Chromium, as a user does: the setup, a payment from its form to its result, a move, a swap, the search, the public addresses, the settings, an exact "Max" of 18 decimals, and a token that is not built in (its mark and its contract where the user chooses or confirms it). It fails on a page error, a missing screen or a wrong result, and saves a picture of each screen in both themes to `.cache/shots`. `VIEW=420x1500` takes the pictures in a panel of that size. It needs `CHROME`: a Chromium or Chrome for Testing binary, because branded Chrome does not load an unpacked extension from the command line.

## Mobile proof of concept (`poc/mobile`)

The app runs the SDK's services (the vault, the session, the address book, the network list and `balances`) in Hermes, and the RAILGUN engine in a hidden WebView. Expo Go does not work: the app needs SQLCipher, so it needs a native build.

1. Copy `poc/mobile/.env.example` to `poc/mobile/.env`. Set `EXPO_PUBLIC_SEPOLIA_RPC` to an RPC that serves archive `eth_getLogs` (Ankr with a key works). For the private balances on the mainnets, also set `EXPO_PUBLIC_ETHEREUM_RPC`, `EXPO_PUBLIC_ARBITRUM_RPC` and `EXPO_PUBLIC_POLYGON_RPC`: a network with none scans with its free RPCs, and its scan can fail.
2. Connect an Android device with USB debugging on. Check that `adb devices` lists it. On Xiaomi phones, also turn on **Install via USB** and **USB debugging (Security settings)** in Developer options.
3. In `poc/mobile`, run `bun run android`. This builds the engine document, prebuilds `android/`, builds, installs and starts Metro.
4. On the first run, type a Sepolia test wallet's recovery phrase and a password, and tap **Create**. Later runs ask only for the password (**Unlock**). To start again, clear the app's data (`adb shell pm clear money.ender.poc`).

For the measurements, use a release build: in `poc/mobile/android`, run `./gradlew :app:createBundleReleaseJsAndAssets --rerun assembleRelease`, then `adb install -r app/build/outputs/apk/release/app-release.apk`. The `--rerun` is necessary: Gradle watches only `poc/mobile` for the JavaScript bundle, so a change in `packages/` alone does not rebuild it.

`bun run engine` builds only the engine document (`src/engine-html.generated.ts`, not committed). Run it after a change in `packages/engine` or `packages/sdk/src/engine/protocol.ts`.

### Checks

| Check | How |
|---|---|
| The SDK runs in Hermes | The screen shows `Runtime: Hermes` |
| The engine has WebAssembly | `Poseidon` shows about 0.2 ms/hash. About 6 means the slow JS fallback. |
| Cached balances show before the scan | `adb logcat -s ReactNativeJS` shows `[poc] opening source=database` before `syncing` |
| The database is encrypted | `adb exec-out run-as money.ender.poc head -c 16 files/SQLite/wallet.db` does not print `SQLite format 3` |
| Address book and lock | Unlock. Type a label and tap **New address**: the address shows with index 0, and `adb logcat -s ReactNativeJS` shows `[poc] account 0 0x…`. Tap **Lock**: the screen shows `Session: locked · Addresses: locked`, with no address and no balances. Unlock again: the address is there. |
| Network list | Before the unlock, the screen shows `Network: sepolia · ready · 4 networks`: the app database opens at start. Tap **Add Base Sepolia**: `custom-84532` is active. Close the app (`adb shell am force-stop money.ender.poc`) and start it again: before the unlock, `custom-84532` is still active. Tap **Remove Base Sepolia**: `sepolia` is active. |
| Lock restarts the engine | Unlock, then tap **Lock**. `adb logcat -s ReactNativeJS` shows `[poc] engine ready` about 2 s after the lock: a new engine document. Unlock again: the cached balances show at once, then `ready`. |
| Reset | Tap **Delete the wallet from this device** (locked or unlocked). `adb logcat -s ReactNativeJS` shows `[poc] reset done`, and the screen shows `Vault: none`. Create a wallet from another phrase: it reaches `ready`. The reset turns quick unlock off. |
| WalletConnect | Set `EXPO_PUBLIC_WC_PROJECT_ID` in `poc/mobile/.env` and build. Unlock: the screen shows `WalletConnect: ready`. In `poc/mobile`, run `WC_PROJECT_ID=<id> bun scripts/wc-dapp.mjs <file>`: it writes a pairing URI to the file. Type it into the `wc:…` field and tap **Pair**: a request `connect wc.example.org 0x…` shows. Tap **Approve**: the session row shows, then `sign wc.example.org hello`. Tap **Approve**: the script prints the address that the signature recovers to, which is the session's (else it prints `FAIL` and ends with code 1). A code that fails (expired, or not WalletConnect's) shows `Pairing failed: …` under the field. With `CALLS=1 CALLS_TO=<address>,<address>`, the script asks for `wallet_sendCalls` and `wallet_getCallsStatus` in the session; after the connect it prints `FUND <address>` and waits for 0.0001 Sepolia ETH there, then sends 1 and 2 wei to those addresses with `wallet_sendCalls`. A request `calls wc.example.org 2 calls in one transaction …` shows, with each call; tap **Approve**: the script prints `STATUS 200 <hash>` (else `FAIL`, code 1). |
| Dapp browser | Unlock. In **Site or search**, type `metamask.github.io/test-dapp/` and tap **Open**: the screen shows `Site: metamask.github.io` and the history has it. In the page, tap **Connect**: a request `connect metamask.github.io 0x… · BROWSER` shows (the site's own address). Tap **Approve**: the page shows that address and chain `0xaa36a7`. In the page, tap **Personal Sign**, then **Approve**: the page shows the signature (its **Verify** asks the wallet for `personal_ecRecover`, which Ender refuses; recover it with ethers). Tap **Sign Typed Data V4**, then **Approve**: its **Verify** (in the page) gives the site's address. |
| Quick unlock | Unlock with the password. Type it again under **Turn on fingerprint unlock**, tap the button, and touch the sensor. Tap **Lock**, then **Unlock with fingerprint**, and touch the sensor. `adb logcat -s ReactNativeJS` shows `[poc] vault quick-unlock` with the time. |

## Extension proof of concept (`poc/extension`)

The offscreen document runs the same services; the engine host runs in a frame of it (`engine.html`), with its own SQL worker, and a lock replaces that frame with a new one. The side panel gets the state over a Chrome port. The wallet database is SQLite3 Multiple Ciphers over OPFS, in a worker.

1. Copy `poc/extension/.env.example` to `poc/extension/.env` and set `SEPOLIA_RPC`. For the private balances on the mainnets, also set `ETHEREUM_RPC`, `ARBITRUM_RPC` and `POLYGON_RPC`. For WalletConnect, set `WC_PROJECT_ID` (a Reown project ID); with none, the build has no WalletConnect.
2. In `poc/extension`, run `bun run build`.
3. Load `poc/extension/dist` as an unpacked extension. Click the toolbar icon to open the side panel.

`bun run e2e` runs every check in headless Chromium. When the build and the script have `WC_PROJECT_ID`, it also pairs a dapp's WalletConnect client (in the script) with the wallet over the real relay, approves the connect of `wc.example.org`, checks that the dapp's icon shows as a `data:` image (fetched by the core through Nox), and checks that the session's `personal_sign` is signed by that site's address. It needs `CHROME` (a Chromium binary) and `PHRASE_FILE` (a JSON file with the test wallet's `phrase`, and optionally its `zk` address). It deletes and rebuilds `.cache/profile`. It creates the vault with a test password, waits for the first private scan of Sepolia (the private balances list each RAILGUN network, and the mainnets scan after Sepolia; the e2e does not wait for them), checks that the private activity lists a Sepolia shield (the test wallet must have made one), renames the wallet (and checks the name after the restart), adds an address to the address book, connects a sample site (its address must be the one that Canon's path gives the phrase, and must not be in the address book), lets the site ask to sign "hello" (the request must wait, and the approved signature must recover to the site's address), checks that every RPC request went through Nox (the side panel's RPC line: Nox ready, requests of the SDK and of the engine through Nox, none of the engine's direct), reads the public balances on every network (each network's native currency and built-in tokens; Sepolia's must read with no error), hides and shows the testnets (Sepolia's private rows go and come back with no new scan), adds a token (LINK on Sepolia), sends 0.5 ETH on a local `anvil` chain (port 18545) and checks the record and the new balance, reads the chain directory through Nox (its count, and Base Sepolia's RPCs that answer for chain ID 84532), adds a network (its RPC must answer for its chain ID) and makes it active, and checks that neither the password, the phrase, the address's label nor the site's address reaches the disk. After the restart, the address book, the site, the active network and the added token must be the same, a remove must take the token away, removing the active network must make Sepolia active, a lock must empty the services' state and the page and restart the engine (a new `engine ready`), and the passkey unlock must end a scan of Sepolia again on the new engine. After the restart, the cached private balances must show before Sepolia's scan ends. Then a reset from the lock screen must delete the wallet, engine and app databases from the OPFS pool and an old plaintext engine store from IndexedDB, and a wallet from another phrase must open on the same profile with nothing of the first on disk. Then it turns on quick unlock with a virtual passkey that has PRF (a wrong password must be refused), locks, unlocks with the passkey, and scans the disk again. Set `WRONG_FIRST=0` to skip the wrong-password and wrong-key steps.

`bun scripts/e2e-private.mjs` checks the private flows on a local fork of Sepolia, with no real funds, and on Sepolia's fork a private send with the gas from one of Sepolia's real RAILGUN broadcasters, which must refuse it (it cannot see the fork's notes) with nothing recorded and the balance the same (`BROADCASTER=0` skips that step); with `NETWORK=ethereum`, on a fork of Ethereum (its upstream is `ETHEREUM_RPC`, or a public RPC when that is not set; Ethereum's first scan takes about 9 minutes, and the swap back sells 2 USDC); with `NETWORK=arbitrum` or `NETWORK=polygon`, on a fork of Arbitrum or Polygon, which needs an upstream that keeps old state in `ARBITRUM_RPC` or `POLYGON_RPC`: a free RPC refuses the fork's state reads within minutes. With free RPCs, `bun scripts/split-rpc.mjs` serves one: for example `bun scripts/split-rpc.mjs 18560 https://arb1.arbitrum.io/rpc https://arbitrum-one.public.blastapi.io` (Arbitrum) or `bun scripts/split-rpc.mjs 18561 https://polygon-bor-rpc.publicnode.com https://polygon.drpc.org` (Polygon), then `ARBITRUM_RPC=http://127.0.0.1:18560` or `POLYGON_RPC=http://127.0.0.1:18561`. The fork build gives the other mainnets a closed port, so the forked network scans right after Sepolia. It needs `CHROME`, `PHRASE_FILE`, `anvil` on the PATH, and `SEPOLIA_RPC` (the fork's upstream; from `.env`). It starts `anvil --fork-url` on port 18546, builds the extension into `.cache/dist-fork` with Sepolia's RPC on the fork (`DIST` is the build's out folder) and with no proof-of-innocence checks (`ENDER_FORK=1`), and gives the phrase's index 0 ETH and WETH on the fork. Then, in the side panel, it makes 0.01 ETH private (one transaction) and 0.02 WETH (an approve of exactly that amount, then the shield), and waits for each in the private balance, less RAILGUN's fee of 0.25%. Then it makes 0.005 WETH public as ETH, sends 0.003 WETH privately to another 0zk address, and makes 0.002 WETH public as WETH, each proved in the engine, and checks the receivers on the fork and the private balance. Then it swaps 0.002 WETH for USDC privately, and 10 USDC back, on Uniswap v4's Sepolia pools, and checks that each brings at least its minimum, less RAILGUN's fee, into the private balance. RAILGUN's Squid still gives the history, so a real RAILGUN event on Sepolia after the fork's block can make the fork's merkletree wrong; run it again then. Results are in [research/sdk-poc.md](research/sdk-poc.md).

Both POC hosts send a private spend through Canon's hosted sponsor (`https://canon-sponsor.prakashharsh32.workers.dev`, Sepolia only) when "Private spends: gas from the sponsor" is on; the request goes through Nox in `nox` mode. Each such spend is a real Sepolia transaction that the sponsor pays for; its hourly cap is 20.

## Nox

Every RPC request goes through Nox, the Anon-RPC mixnet worker, unless the user chooses direct RPC (the POC hosts: "Use direct RPC").

| Item | Value |
|---|---|
| Specifier (Sepolia) | `0x35133267A8F7EC35046a83DCA0f4Ca8A6e1b7A9A` |
| Worker | `@hisoka-io/anon-rpc-worker` 0.5.0, in the engine build (`__NOX_BUNDLE__`) |
| Harness | `@anon-rpc/browser-harness` 0.4.0, in the engine document |
| Bootstrap read | `workerHash()` through PublicNode, once for each engine document, in the clear |

When Nox publishes a new worker, every build stops with "The Nox worker in this build is out of date" until a release ships it. To update: install the `@hisoka-io/anon-rpc-worker` version whose `dist/anon-rpc-worker.js.keccak256` equals the contract's new `workerHash()` (`cast call 0x35133267A8F7EC35046a83DCA0f4Ca8A6e1b7A9A 'workerHash()(bytes32)' --rpc-url https://ethereum-sepolia-rpc.publicnode.com`), build and release. Direct RPC still works meanwhile, if the user chooses it.

Before each Chrome Web Store submission, read the MV3 policy on remotely hosted code again. Link the worker's source, provenance file and reproducible build ([nox-sdk](https://github.com/hisoka-io/nox-sdk)) in the review notes.

## QuickSync copy in R2 (`apps/quicksync`)

The engine reads RAILGUN's QuickSync data (V2 events and TXIDs) from Ender's copy in the R2 bucket `ender-quicksync` (served at `https://sync.ender.money`, with a Cache Rule for that host and Smart Tiered Cache on the `ender.money` zone) first, and from RAILGUN's Squid when that fails (`packages/engine/src/quick-sync-r2.ts`). Only Ethereum has a copy.

1. To start a network's copy, run `node scripts/quicksync-export.mjs <network> quicksync-out --upload ender-quicksync` (Ethereum: about 5 minutes from the Squid, about 180 MB). The bucket's `r2.dev` URL is off: only the custom domain serves it. Then add the network to `NETWORKS` in `apps/quicksync/src/index.ts` and to `BASES` in `quick-sync-r2.ts`.
2. To deploy the cron Worker (every 5 minutes), go to `apps/quicksync` and run `bun run deploy`. Its log is in the Cloudflare dashboard (Workers, `ender-quicksync`, Logs).
3. To compare the copy with the Squid, run `bun scripts/quicksync-check.ts [blocksBack]`. It exits with 1 when the rows differ.

A RAILGUN wallet SDK update can change RAILGUN's queries. The Worker prints them from the installed SDK at each build (`gen-queries.mjs`), so deploy it again after an update. The engine build stops when a patched QuickSync line moves (`packages/engine/build.mjs`).
