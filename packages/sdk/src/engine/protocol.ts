/**
 * The command protocol between the SDK and the RAILGUN engine host (`@ender/engine`).
 *
 * From Ender's `src/lib/railgun/engine-webview/protocol.ts`, cut to the commands that the
 * proof of concept uses. On mobile the host runs in a WebView and every message crosses as
 * a JSON string, so bigints use `encode` and `decode`. In the extension the host runs in the
 * same document and the SDK calls it directly.
 *
 * The mnemonic crosses to the host, because the host runs a full RAILGUN wallet: it scans,
 * holds the notes, signs and proves.
 */

/** Sent by the host once its WebAssembly is ready. */
export type EngineReport = {
  /** Milliseconds for one Poseidon hash. About 0.2 with WebAssembly; about 6 means the slow JS fallback. */
  msPerHash: number;
  origin: string;
  isSecureContext: boolean;
};

export type Chain = { type: number; id: number };

/** RAILGUN's `RailgunWalletInfo`, the part that the SDK reads. */
export type WalletInfo = { id: string; railgunAddress: string };

export type EngineCommand =
  | {
      type: 'start';
      walletSource: string;
      poiNodeUrls: string[];
      /** 32-byte hex. Keys the encrypted SQLite that holds the engine's store. */
      storeKey: string;
    }
  | {
      type: 'loadProvider';
      networkName: string;
      /** RAILGUN's `FallbackProviderJsonConfig`, passed through unread. */
      providerConfig: unknown;
      pollingInterval: number;
    }
  | {
      type: 'createWallet';
      /** 32-byte hex. Encrypts the wallet in the host's own store. Not the vault password. */
      encryptionKey: string;
      mnemonic: string;
      /** The phrase was made now, on this device: the scan does not try to decrypt the older notes. Never for an imported phrase. */
      isNew?: boolean;
    }
  | { type: 'loadWallet'; encryptionKey: string; railgunWalletID: string }
  /** Scans the chain for the given wallets. Resolves when the scan ends. */
  | { type: 'refreshBalances'; chain: Chain; walletIds: string[] }
  /**
   * The call of a shield (make private) to `railgunAddress`: RAILGUN's `populateShield`, or
   * `populateShieldBaseToken` when `token` is null (the native currency, wrapped on the way). No gas
   * details: the SDK estimates them. The network must be loaded (`loadProvider`). Gives a `ShieldCall`.
   */
  | {
      type: 'populateShield';
      networkName: string;
      /** 32-byte hex: keccak256 of the public account's signature of RAILGUN's shield message. */
      shieldPrivateKey: string;
      railgunAddress: string;
      token: string | null;
      amount: bigint;
    }
  /** RAILGUN's gas estimate for a spend, before any proof. Gives a `SpendEstimate`. */
  | { type: 'estimateSpend'; spend: PrivateSpend; encryptionKey: string; fees: SpendFees; sponsored?: boolean; broadcaster?: Broadcaster }
  /**
   * Proves a spend (seconds to minutes; `proof` events give the progress), then gives its call
   * (`SpendCall`). The SDK signs it with the gas limit and fees of the preview.
   */
  | { type: 'proveSpend'; spend: PrivateSpend; encryptionKey: string; fees: SpendFees; gasEstimate: bigint; sponsored?: boolean; broadcaster?: Broadcaster }
  /**
   * A RAILGUN broadcaster that takes its fee in `tokenAddress` (`Broadcaster`), from RAILGUN's
   * broadcaster network (Waku, which starts at the first ask), or null when none answers within
   * `waitMs` (default 60 s).
   */
  | { type: 'findBroadcaster'; networkName: string; tokenAddress: string; waitMs?: number }
  /**
   * Sends a spend proved for a broadcaster (`proveSpend` with `broadcaster`) through it, over Waku.
   * Gives the transaction's hash. An error that starts with `The broadcaster refused it` is the
   * broadcaster's own answer; after any other one the spend can still arrive.
   */
  | { type: 'broadcast'; networkName: string; call: SpendCall; broadcaster: Broadcaster }
  /** RAILGUN's fees on the network, in basis points, from its contract: `{ shield, unshield }`. The network must be loaded. */
  | { type: 'railgunFees'; networkName: string }
  /**
   * The wallet's next one-time address on the network (a string, lower case): no transaction used it.
   * It stays the same until `proveRun` uses it. The network must be loaded.
   */
  | { type: 'oneTimeAddress'; networkName: string; walletId: string }
  /** The one-time addresses that the wallet's private history shows as used (`UsedAddress[]`). The network must be loaded. */
  | { type: 'usedAddresses'; networkName: string; walletId: string }
  /** The gas of a run, with a dummy proof, and RAILGUN's unshield fee (`SpendEstimate`). It fails when a call of the run fails. */
  | { type: 'estimateRun'; run: PrivateRun; encryptionKey: string }
  /**
   * Proves a run (`proof` events), then gives its call (`SpendCall`), an EIP-7702 transaction. Its
   * one-time address is then used: the next run needs a new one.
   */
  | { type: 'proveRun'; run: PrivateRun; encryptionKey: string }
  /**
   * Where this document's requests go (`NoxStatus`): through Nox or Nym, or direct. A new document starts in
   * `nox` mode. Any time, also before `start`.
   */
  | { type: 'transport'; mode: RpcMode }
  /** One HTTP request of the SDK's, always through Nox (a local URL goes direct). Bodies are text (JSON-RPC). Any time. */
  /** `base64`: the answer's body as base64 (an image), not as text; `maxBytes`: a larger body is refused while it comes. */
  | { type: 'rpcFetch'; url: string; method: string; headers: Record<string, string>; body: string | null; base64?: boolean; maxBytes?: number }
  /**
   * The wallet's notes on the network that wait on proof of innocence (`PendingNote[]`). A shield
   * with no time of its own gets its block's. The network must be loaded.
   */
  | { type: 'pendingNotes'; networkName: string; walletId: string }
  /** The network's TXID tree against the proof-of-innocence node (`TxidStatus`). The network must be loaded. */
  | { type: 'txidStatus'; networkName: string }
  /**
   * The wallet's private history on the network (`HistoryItem[]`): RAILGUN's engine builds it from the
   * wallet's own notes, with no server. The network must be loaded.
   */
  | { type: 'history'; networkName: string; walletId: string }
  /**
   * The hashes (`string[]`) of the transactions that spent the wallet's notes with these nullifiers, or
   * that shielded one of these notes to it (`commitments` of a recovery), from what the engine has
   * scanned: how the SDK finds a transaction that another sent. The network must be loaded.
   */
  | { type: 'findSpend'; networkName: string; walletId: string; nullifiers: string[]; commitments: string[] }
  /**
   * At a lock: stops the engine and closes its store. The host then refuses every command until it
   * is restarted (a new document): RAILGUN cannot start again in the same one.
   */
  | { type: 'stop' }
  /** At a wallet reset: `stop`, then deletes the store. */
  | { type: 'reset' };

/**
 * `sponsored` on the two spend commands: RAILGUN's broadcaster mode, for a call that another account
 * sends (Ender's sponsor). `fees` must be `{ gasPrice }`: the proof commits to it as the least gas
 * price (`minGasPrice`). A run needs neither: its proof is as an account's, and the sponsor can send it.
 */

/** A shield's call, and RAILGUN's shield fee on the network. */
export type ShieldCall = { to: string; data: string; value: bigint; feeBasisPoints: number };

/**
 * A spend that RAILGUN's contract makes by itself: a transfer (private send) to a 0zk address, or an
 * unshield of a token straight to a 0x address, which only a spend through a broadcaster uses. Every
 * other payment to a 0x address is a run (`PrivateRun`).
 */
export type PrivateSpend = {
  kind: 'unshield' | 'transfer';
  networkName: string;
  walletId: string;
  /** Lower case: the token that leaves the private balance. For the native currency, its wrapped token. */
  token: string;
  amount: bigint;
  /** A 0x address for an unshield, a 0zk address for a transfer. */
  to: string;
};

/** The fees of the transaction that spends: EIP-1559, or a gas price on a chain with no base fee. */
export type SpendFees = { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } | { gasPrice: bigint };

/** RAILGUN's gas estimate for a spend (with a dummy proof), and its fee: the unshield fee in basis points, 0 for a transfer. */
/** `broadcasterFee`: with a broadcaster, its fee at that estimate, in its token. */
export type SpendEstimate = { gasEstimate: bigint; feeBasisPoints: number; broadcasterFee?: bigint };

/**
 * A RAILGUN broadcaster: a third party that sends a proved spend from its own address and takes its
 * fee as a note to its 0zk address, in `tokenAddress` at `feePerUnitGas` (per unit of gas, scaled by
 * 10^18: 1 is the gas's cost in that token). `feesID`: its signed fee list, which the request names.
 */
export type Broadcaster = { railgunAddress: string; tokenAddress: string; feePerUnitGas: bigint; feesID: string; /** When its fee quote ends (ms since 1970). */ expiration: number };

/** An EIP-7702 authorization, with its signature's parts. */
export type SpendAuthorization = { address: string; nonce: bigint; chainId: bigint; r: string; s: string; yParity: number };

/**
 * The proved transaction's call. With `authorizationList`, an EIP-7702 transaction (type 4): a
 * run, from a one-time address that delegates to RAILGUN's relay contract. Without the authorization
 * that address has no code, and the transaction would do nothing.
 */
/**
 * `nullifiers`: the spent notes', by which the chain shows the transaction (`findSpend`).
 * `commitments`: what the call makes, which no other spend of these notes has; empty when an address
 * of the wallet sends it, as its hash is known. A recovery spends no notes: its `commitments` are the
 * public keys of the notes that it shields. `broadcast`:
 * for a broadcaster, what its request carries beside them: the notes' proofs of innocence (RAILGUN's
 * `preTransactionPOIsPerTxidLeafPerList`) and the proof's least gas price.
 */
export type SpendCall = {
  to: string;
  data: string;
  value: bigint;
  authorizationList?: SpendAuthorization[];
  nullifiers: string[];
  commitments: string[];
  broadcast?: { pois: unknown; minGasPrice: bigint };
};

/**
 * What runs at one of the wallet's one-time addresses (`from`), in one transaction. In order: the
 * private balance gives `unshield` to the address; `calls`, which the address makes; `pay`: exactly
 * this much of the token (`amount` null: its whole balance, what a swap gave) goes to a 0x address
 * (`token` null: the native currency, from its wrapped token); then
 * each token of `shield` goes back to the wallet's own private balance (`amount` null: its whole balance). A call
 * that fails makes the whole transaction fail. With no `unshield`, no proof: the recovery of money
 * that came to a used address.
 */
export type PrivateRun = {
  networkName: string;
  walletId: string;
  /** Lower case: the address of `oneTimeAddress`, or with no `unshield` one of `usedAddresses`. */
  from: string;
  unshield: { token: string; amount: bigint } | null;
  calls: { to: string; data: string; value: bigint }[];
  pay: { token: string | null; to: string; amount: bigint | null } | null;
  shield: { token: string; amount: bigint | null }[];
};

/** A one-time address that a transaction of the wallet used. `time`: of its last one in seconds, null when the engine has none. */
export type UsedAddress = { address: string; time: number | null };

/**
 * `nox`: requests go through Nox, an Anon-RPC mixnet worker, and fail when it cannot start.
 * `nym`: the same through Nym's Anon-RPC worker, which the host loads at the first use (18.6 MB);
 * slower than Nox (`docs/research/nym.md`). A host that has no Nym worker fails the requests.
 * `direct`: straight to the RPC, which then sees the device's IP with each request.
 */
export type RpcMode = 'nox' | 'nym' | 'direct';

/**
 * The engine document's transport. `state` is the worker's of the mode (Nox's in `direct` mode);
 * `mixed` and `clear` count its requests through a mixnet and direct.
 */
export type NoxStatus = { mode: RpcMode; state: 'off' | 'booting' | 'ready' | 'error'; error: string | null; bootMs: number | null; mixed: number; clear: number };

/** The answer to `rpcFetch`. */
export type RpcResponse = { status: number; statusText: string; headers: Record<string, string>; body: string };

/** A note that waits on proof of innocence. `shield`: a shield (also a swap's output). `at`: its block time in seconds, 0 when not known. */
export type PendingNote = { shield: boolean; at: number };

/**
 * A token's amount in a history item (`amount`: raw, in the token's units). `address`: for a send or
 * a make public, the recipient; for a receive, the sender's 0zk address as the sender wrote it (the
 * sender chooses it), or null. Null also for a make public to one of the wallet's one-time addresses:
 * the receiver of the payment is not in the private history. `memo`: the sender's text, or null.
 */
export type HistoryAmount = { token: string; amount: string; address: string | null; memo: string | null };

/** One private transaction of the wallet, as RAILGUN's history gives it. `time`: in seconds, null when the engine has none. */
export type HistoryItem = {
  txid: string;
  time: number | null;
  block: number | null;
  /** RAILGUN's category; `other`: what it calls Unknown (a swap, a mix). */
  category: 'shield' | 'unshield' | 'send' | 'receive' | 'other';
  received: HistoryAmount[];
  sent: HistoryAmount[];
  unshielded: HistoryAmount[];
  /** The fee paid to a broadcaster, when one sent it. */
  broadcasterFee: HistoryAmount | null;
  /** It moved NFTs too (received, sent or made public), which these lists leave out. */
  nfts: boolean;
};

/** The newest TXID index of the local tree, and the newest that the proof-of-innocence node validated. Null: not known. */
export type TxidStatus = { local: number | null; validated: number | null };

/** RAILGUN's `RailgunBalancesEvent`, the part that the SDK reads. */
export type BalancesEvent = {
  chain: Chain;
  railgunWalletID: string;
  /** `Spendable`, `ShieldPending`, `MissingInternalPOI` and the other RAILGUN buckets. */
  balanceBucket: string;
  erc20Amounts: { tokenAddress: string; amount: bigint }[];
};

export type EngineEvent =
  | { event: 'ready'; report: EngineReport }
  | { event: 'log'; level: 'log' | 'error'; message: string }
  | { event: 'merkletreeScan'; chain: Chain; status: string; progress: number }
  | { event: 'balances'; balances: BalancesEvent }
  /** The engine document's transport changed, or its counts. */
  | { event: 'nox'; status: NoxStatus }
  /**
   * RAILGUN stopped its TXID queue: the transaction data does not verify, and the proofs of
   * innocence of the wallet's spends wait. The event names no network.
   */
  | { event: 'txidStall' }
  /** The progress of the proof that runs, from 0 to 1. */
  | { event: 'proof'; progress: number }
  /** The engine cannot go on in this session (its store stopped). Every later command fails. */
  | { event: 'fatal'; message: string };

export type EngineRequest = EngineCommand & { id: number };

export type EngineResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string };

export type EngineMessage = EngineResponse | EngineEvent;

export const isEngineEvent = (msg: EngineMessage): msg is EngineEvent => 'event' in msg;

/* `JSON.stringify` throws on a bigint, and amounts are bigints. The tag is unlikely to meet real data. */
const BIGINT_TAG = '$bigint$';

/**
 * The replacer reads the raw value (`this[key]`), not the one that it is given: a library can give
 * BigInt a `toJSON` for the whole realm (RAILGUN's broadcaster client does, at its first send), and
 * `JSON.stringify` calls it before the replacer, which would then see a string, and every amount
 * after it would cross the channel as text.
 */
export const encode = (value: unknown): string =>
  JSON.stringify(value, function (this: Record<string, unknown>, key: string, val: unknown) {
    // The raw value first (BigInt's own toJSON would have made it a string); then what a toJSON gave.
    const raw = this[key];
    const big = typeof raw === 'bigint' ? raw : typeof val === 'bigint' ? val : null;
    return big === null ? val : { [BIGINT_TAG]: big.toString() };
  });

export const decode = <T = unknown>(text: string): T =>
  JSON.parse(text, (_key, val: unknown) =>
    val !== null && typeof val === 'object' && BIGINT_TAG in val ? BigInt((val as Record<string, string>)[BIGINT_TAG]!) : val,
  ) as T;
