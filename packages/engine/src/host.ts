/// <reference path="./snarkjs.d.ts" />
/**
 * The RAILGUN engine host: it runs the RAILGUN wallet SDK and answers the SDK's engine
 * commands (`@ender/sdk/protocol`).
 *
 * It needs a browser runtime, because the engine needs WebAssembly. On mobile it runs in a
 * hidden WebView (`./webview-entry.ts`); in the extension it runs in the offscreen document.
 * From Ender's `engine-webview/worker-entry.ts`, cut to the proof-of-concept commands.
 */
import {
  calculateBroadcasterFeeERC20Amount,
  createRailgunWallet,
  fullWalletForID,
  gasEstimateForUnprovenTransfer,
  gasEstimateForUnprovenUnshield,
  generateDummyProofTransactions,
  generateProofTransactions,
  generateTransferProof,
  generateUnshieldProof,
  getFallbackProviderForNetwork,
  getGasEstimate,
  getLatestRailgunTxidData,
  getProver,
  getWalletMnemonic,
  loadProvider,
  loadWalletByID,
  nullifiersForTransactions,
  populateProvedTransfer,
  populateProvedUnshield,
  populateShield,
  populateShieldBaseToken,
  refreshBalances,
  setLoggers,
  setOnBalanceUpdateCallback,
  setOnUTXOMerkletreeScanCallback,
  startRailgunEngine,
  stopRailgunEngine,
  walletForID,
  ArtifactStore,
  DUMMY_FROM_ADDRESS,
  POINodeRequest,
  getWalletTransactionHistory,
} from '@railgun-community/wallet';
// The same module instance that the engine binds, so that the timing below measures the
// engine's own Poseidon. The build inlines both .wasm files (see ../build.mjs).
import initPoseidonWasm, { poseidonHex } from '@railgun-community/poseidon-hash-wasm';
import initCurve25519Wasm from '@railgun-community/curve25519-scalarmult-wasm';
import {
  EVMGasType,
  NETWORK_CONFIG,
  ProofType,
  TXIDVersion,
  calculateGasPrice,
  getEVMGasTypeForTransaction,
  type NetworkName,
  type RailgunERC20AmountRecipient,
  type TransactionGasDetails,
} from '@railgun-community/shared-models';
import localforage from 'localforage';
import { groth16 } from 'snarkjs';
import type { DeleteSql, OpenSql, Sql } from '@ender/sdk';
import type {
  BalancesEvent,
  Broadcaster,
  EngineCommand,
  EngineEvent,
  HistoryAmount,
  HistoryItem,
  PendingNote,
  PrivateRun,
  PrivateSpend,
  RpcResponse,
  ShieldCall,
  SpendCall,
  SpendEstimate,
  SpendFees,
  TxidStatus,
  UsedAddress,
} from '@ender/sdk/protocol';

import { ABIRailgunSmartWallet, ABIRelayAdapt, ABIRelayAdapt7702, ABIRelayAdapt7702_Legacy_PreExecuteNonce, AbstractWallet, CommitmentType, Database, GAS_ESTIMATE_VARIANCE_DUMMY_TO_ACTUAL_TRANSACTION, Merkletree, POI, RailgunVersionedSmartContracts, RelayAdapt7702Helper, WalletBalanceBucket, type SnarkJSGroth16, type TransactionStructV2 } from '@railgun-community/engine';

import { createNox } from './nox';
import { buildRun, isFound, nextIndex, oneTimeKeys, usedIndexes } from './one-time';
import { loadWaku, type WakuClient } from './waku';
import * as railgunWallet from '@railgun-community/wallet';
import * as railgunShared from '@railgun-community/shared-models';
import * as ethersModule from 'ethers';
import { copyCursors } from './quick-sync-r2';
import { createCpuPool } from './cpu-pool';
import { installFastTrees, useCpuPool } from './fast-trees';
import { SqlStore, installSqlFastPaths } from './sql-store';

/** Bytes as base64, in parts (a spread of a large array overflows the call stack). */
const base64 = (bytes: Uint8Array): string => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

installSqlFastPaths(Database as never);
installFastTrees({ Merkletree, AbstractWallet });

const V2 = TXIDVersion.V2_PoseidonMerkle;

/** Errors that the engine logs in normal operation. */
const BENIGN = ['Failed to decrypt', 'Could not decrypt', 'Stopping queue of Railgun TXIDs'];

/** RAILGUN's TXID data does not verify: the queue stops, and the spends' proofs of innocence wait (Canon's Sepolia). */
const TXID_STALL = 'Stopping queue of Railgun TXIDs - Invalid verification hash';

/** The buckets of notes that wait on proof of innocence. */
const PENDING = new Set<string>([
  WalletBalanceBucket.ShieldPending,
  WalletBalanceBucket.ProofSubmitted,
  WalletBalanceBucket.MissingInternalPOI,
  WalletBalanceBucket.MissingExternalPOI,
]);

/** The engine wraps most failures as `new Error(msg, { cause })`; the cause is the useful half. */
const describe = (err: unknown, depth = 0): string => {
  if (!(err instanceof Error)) return String(err);
  const head = err.stack ?? `${err.name}: ${err.message}`;
  const cause = (err as { cause?: unknown }).cause;
  return cause == null || depth >= 5 ? head : `${head}\n  caused by: ${describe(cause, depth + 1)}`;
};

/**
 * `poseidon.js` catches a failed WebAssembly start and falls back to circomlibjs, which is
 * about 30 times slower. The time per hash is the only sign of that fallback.
 */
const timePoseidon = (): number => {
  for (let i = 0; i < 50; i++) poseidonHex(['01', '02']);
  const t = performance.now();
  for (let i = 0; i < 500; i++) poseidonHex(['01', '02']);
  return (performance.now() - t) / 500;
};

/** Proving keys and circuits: tens of MB, downloaded at the first proof, kept in IndexedDB. */
const artifactStore = (): ArtifactStore => {
  const db = localforage.createInstance({ name: 'railgun-artifacts', driver: [localforage.INDEXEDDB] });
  return new ArtifactStore(
    (path) => db.getItem<string | Buffer>(path),
    async (_dir, path, item) => {
      await db.setItem(path, item);
    },
    async (path) => (await db.getItem(path)) != null,
  );
};

const lower = (address: string | undefined): string => address?.toLowerCase() ?? '';

export type EngineHost = { handle(command: EngineCommand): Promise<unknown> };

/**
 * A test build on a local fork (`ENDER_FORK=1` at build time; never a real network): no
 * proof-of-innocence aggregator watches a fork, so every shield would stay `ShieldPending`. Unspent
 * notes are spendable, and no POI proof is made. From Canon's `src/core/railgun.ts`.
 */
const FORK = process.env.ENDER_FORK === '1';
const patchPoiForFork = (): void => {
  for (const config of Object.values(NETWORK_CONFIG)) delete (config as { poi?: unknown }).poi;
  const poi = POI as unknown as Record<string, unknown>;
  poi.lists = [];
  poi.getActiveListKeys = () => [];
  poi.getAllListKeys = () => [];
  poi.getBalanceBucket = (txo: { spendtxid: unknown }) => (txo.spendtxid !== false ? WalletBalanceBucket.Spent : WalletBalanceBucket.Spendable);
};

/**
 * snarkjs spreads a proof over blob: workers, which a page's security policy can refuse. Probe once:
 * one thread is slower, a refused worker would hang. From Canon. The extension's engine frame allows them.
 */
const blobWorkersAllowed = (): boolean => {
  try {
    const url = URL.createObjectURL(new Blob([''], { type: 'text/javascript' }));
    new Worker(url).terminate();
    URL.revokeObjectURL(url);
    return true;
  } catch {
    return false;
  }
};

/** RAILGUN's calls that carry proved transactions: to its contract, and through its relay contracts. */
const PROVED_CALLS = [ABIRailgunSmartWallet, ABIRelayAdapt, ABIRelayAdapt7702, ABIRelayAdapt7702_Legacy_PreExecuteNonce].map((abi) => new ethersModule.Interface(abi as ethersModule.InterfaceAbi));

/** The commitments that a proved call makes. It fails for a call that it cannot read: with none, any spend of the same notes would look like this one. */
const commitmentsOf = (data: string): string[] => {
  for (const abi of PROVED_CALLS) {
    const transactions = abi.parseTransaction({ data })?.args.toObject()._transactions as { commitments: string[] }[] | undefined;
    const made = transactions?.flatMap((t) => [...t.commitments]);
    if (made?.length) return made;
  }
  throw new Error('The proved call has no commitments that Ender can read.');
};

/** RAILGUN's gas details for a spend, with the SDK's fees: self-signed, or sent by a sponsor (broadcaster mode). */
const gasDetailsFor = (networkName: NetworkName, fees: SpendFees, gasEstimate: bigint, sponsored = false): TransactionGasDetails => {
  if (sponsored) {
    if (!('gasPrice' in fees)) throw new Error('A sponsored spend needs a gas price.');
    return { evmGasType: EVMGasType.Type1, gasEstimate, gasPrice: fees.gasPrice };
  }
  const type = getEVMGasTypeForTransaction(networkName, true);
  if (type === EVMGasType.Type2) {
    if (!('maxFeePerGas' in fees)) throw new Error(`${networkName} needs EIP-1559 fees.`);
    return { evmGasType: type, gasEstimate, maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas };
  }
  const gasPrice = 'gasPrice' in fees ? fees.gasPrice : fees.maxFeePerGas;
  return { evmGasType: type, gasEstimate, gasPrice } as TransactionGasDetails;
};

/**
 * The store of earlier builds: `level-js` over IndexedDB, with the wallet's notes in plaintext.
 * It is deleted at start. `level-js` prefixes the name that it was given (`railgun.db`).
 */
const PLAINTEXT_STORE = 'level-js-railgun.db';

const deleteDatabase = (name: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error(`could not delete ${name}`));
    // Another connection holds it: the delete waits for it. Nothing in this document opens it now.
    request.onblocked = () => reject(new Error(`${name} is open elsewhere`));
  });

/**
 * `emit` gets every event. The host sends `ready` once its WebAssembly is up. `openSql` opens the
 * encrypted SQLite that holds the engine's store (`./sql-store.ts`); `deleteSql` deletes it at a
 * reset. `cpuWorker` makes one calculation worker (`./cpu-worker.ts`, a file of the app).
 */
export const createEngineHost = (
  emit: (event: EngineEvent) => void,
  {
    openSql,
    deleteSql,
    noxFrame,
    noxBundle,
    nymBundle,
    wakuBundle,
    cpuWorker,
  }: { openSql: OpenSql; deleteSql: DeleteSql; noxFrame?: string; noxBundle?: Promise<string>; nymBundle?: () => Promise<string>; wakuBundle?: Promise<string>; cpuWorker?: () => Worker },
): EngineHost => {
  // The first scan's large calculations on worker threads. A host that gives none: on this thread.
  const cpu = cpuWorker ? createCpuPool(cpuWorker) : null;
  useCpuPool(cpu);
  // Before any engine code reads: every request of this document goes through it.
  const nox = createNox({ emit: (status) => emit({ event: 'nox', status }), iframeUrl: noxFrame, bundle: noxBundle, nymBundle });
  const ready = Promise.all([initPoseidonWasm(), initCurve25519Wasm()]).then(() =>
    emit({ event: 'ready', report: { msPerHash: timePoseidon(), origin: location.origin, isSecureContext } }),
  );
  let started: Promise<void> | null = null;
  let startedKey: string | null = null;
  /** Set when the engine store stops: the engine cannot go on in this session. */
  let stopped: Error | null = null;
  /** The store's connection, which the store leaves to its caller to close. */
  let storeSql: Sql | null = null;
  /**
   * Set at a reset. RAILGUN 9.9.1 cannot start again in the same document: `unloadNetwork` returns
   * at once for a network that is loaded, so a stopped engine keeps its network listeners, and a new
   * one would run beside them. Only a new document (the host restarts) starts clean.
   */
  let spent: Error | null = null;
  let poiNodes: string[] = [];
  /** By `network:block`: the block's time in seconds. A failed read is not kept. */
  const blockTimes = new Map<string, Promise<number>>();
  const blockTime = (network: NetworkName, block: number): Promise<number> => {
    const key = `${network}:${block}`;
    let p = blockTimes.get(key);
    if (!p) {
      p = getFallbackProviderForNetwork(network)
        .getBlock(block)
        .then((b) => {
          if (!b) throw new Error(`no block ${block}`);
          return b.timestamp;
        });
      p.catch(() => blockTimes.delete(key));
      blockTimes.set(key, p);
    }
    return p.catch(() => 0);
  };

  const start = async (walletSource: string, poiNodeUrls: string[], storeKey: string): Promise<void> => {
    poiNodes = poiNodeUrls;
    setLoggers(
      (message: string) => emit({ event: 'log', level: 'log', message }),
      (err: string | Error) => {
        const message = describe(err);
        if (message.includes(TXID_STALL)) emit({ event: 'txidStall' });
        if (!BENIGN.some((b) => message.includes(b))) emit({ event: 'log', level: 'error', message });
      },
    );
    await deleteDatabase(PLAINTEXT_STORE);
    const left = (await indexedDB.databases()).map((d) => d.name);
    emit({ event: 'log', level: 'log', message: `engine store: on encrypted SQLite; IndexedDB holds [${left.join(', ')}]` });
    storeSql = await openSql('railgun', storeKey);
    const store = new SqlStore(storeSql, {
      onFailure: (err) => {
        // After a reset, a write that comes late fails on purpose: no fatal.
        if (spent) return;
        stopped = err;
        emit({ event: 'log', level: 'error', message: describe(err) });
        emit({ event: 'fatal', message: err.message });
      },
    });
    if (FORK) patchPoiForFork();
    // shouldDebug true: without it the SDK connects no engine logger, and engine errors are lost.
    await startRailgunEngine(walletSource, store, true, artifactStore(), false, false, poiNodeUrls);
    if (FORK) patchPoiForFork();
    const singleThread = !blobWorkersAllowed();
    emit({ event: 'log', level: 'log', message: `prover: snarkjs, ${singleThread ? 'one thread' : 'workers'}${FORK ? ', fork mode (no POI)' : ''}` });
    getProver().setSnarkJSGroth16({
      fullProve: (input: unknown, wasm: unknown, zkey: unknown, logger: unknown) =>
        (groth16.fullProve as (...a: unknown[]) => Promise<unknown>)(input, wasm, zkey, logger, undefined, { singleThread }),
      verify: groth16.verify,
    } as unknown as SnarkJSGroth16);
    // After the start: these callbacks call getEngine().
    setOnUTXOMerkletreeScanCallback((e) =>
      emit({ event: 'merkletreeScan', chain: e.chain, status: e.scanStatus, progress: e.progress }),
    );
    setOnBalanceUpdateCallback((b) => emit({ event: 'balances', balances: b as unknown as BalancesEvent }));
  };

  /**
   * Stops the engine and closes its store: the wallets are unloaded, and the store commits. Then
   * the host restarts this document, and nothing of the wallet stays in its memory.
   */
  const stop = async (): Promise<void> => {
    spent ??= new Error('The engine is stopped. It works again after the host restarts it.');
    cpu?.stop();
    const running = started;
    started = null;
    if (running) {
      await running.catch(() => {});
      // Unloads the wallets, and commits and closes the store: later writes fail at the level layer.
      await stopRailgunEngine().catch((e: unknown) => emit({ event: 'log', level: 'error', message: `stop at reset: ${describe(e)}` }));
    }
    await storeSql?.close().catch(() => {});
    storeSql = null;
  };

  /**
   * `stop`, then deletes the store. Again after a failure, or after a store failure: a reset must
   * always be able to delete the store.
   */
  const reset = async (): Promise<void> => {
    await stop();
    // The worker's delete closes a connection that is left. The old plaintext store goes too: a
    // reset before any unlock never reached the start, which deletes it.
    await deleteSql('railgun');
    await deleteDatabase(PLAINTEXT_STORE);
  };

  /** RAILGUN's broadcaster network (Waku): the client, started at the first ask, and the chain that it follows. */
  // The late client (the phone's) takes this document's modules: one RAILGUN wallet, with the loaded wallets.
  (globalThis as { __enderModules?: unknown }).__enderModules = { '@railgun-community/wallet': railgunWallet, '@railgun-community/shared-models': railgunShared, ethers: ethersModule };
  let client: Promise<WakuClient> | null = null;
  const wakuClient = (): Promise<WakuClient> =>
    (client ??= loadWaku(wakuBundle).catch((e: unknown) => {
      client = null;
      throw e;
    }));
  let waku: Promise<void> | null = null;
  let wakuChain: number | null = null;

  /**
   * A spend that another sends: no public wallet, the gas price as the proof's least, and for a
   * broadcaster its fee, as a note to its 0zk address at its rate for this gas. Ender's sponsor takes
   * no fee, so its estimate runs as a public wallet's: in broadcaster mode the estimate would add a fee
   * output that the spend does not have.
   */
  const broadcasterMode = (gas: TransactionGasDetails, broadcaster?: Broadcaster) => {
    const minGasPrice = calculateGasPrice(gas);
    if (!broadcaster) return { feeToken: undefined, estimatePublic: true, fee: undefined, minGasPrice };
    const feeToken = { tokenAddress: broadcaster.tokenAddress, feePerUnitGas: broadcaster.feePerUnitGas };
    const fee: RailgunERC20AmountRecipient = { tokenAddress: broadcaster.tokenAddress, amount: calculateBroadcasterFeeERC20Amount(feeToken, gas).amount, recipientAddress: broadcaster.railgunAddress };
    return { feeToken, estimatePublic: false, fee, minGasPrice };
  };

  /** RAILGUN's progress, from 0 to 100, as the SDK's event. */
  const proofProgress = (p: number): void => emit({ event: 'proof', progress: Math.min(1, Math.max(0, p / 100)) });

  /** By wallet ID: the key that opens its phrase in the store. A lock ends this document, and this with it. */
  const walletKeys = new Map<string, string>();
  /** By network and wallet: the keys of its one-time addresses, and whether the history raised the index in this document. */
  const oneTime = new Map<string, { key: ReturnType<typeof oneTimeKeys>; raised: boolean }>();
  const oneTimeFor = async (network: NetworkName, walletId: string) => {
    const id = `${network}:${walletId}`;
    let o = oneTime.get(id);
    if (!o) {
      const encryptionKey = walletKeys.get(walletId);
      if (!encryptionKey) throw new Error('The private wallet is not open.');
      o = { key: oneTimeKeys(await getWalletMnemonic(encryptionKey, walletId), NETWORK_CONFIG[network].chain.id), raised: false };
      oneTime.set(id, o);
    }
    return o;
  };

  /**
   * The wallet's history on a network, and the one-time addresses that it shows as used, with their
   * index. The index of the next one is in the engine's store, so a wallet on a new device starts at
   * 0: this raises it past the used ones.
   */
  const historyOf = async (network: NetworkName, walletId: string) => {
    const { chain } = NETWORK_CONFIG[network];
    const items = await getWalletTransactionHistory(chain, walletId, undefined);
    const o = await oneTimeFor(network, walletId);
    const wallet = fullWalletForID(walletId);
    const receivers = new Set(items.flatMap((h) => h.unshieldERC20Amounts.map((a) => lower(a.recipientAddress))));
    const used = usedIndexes(o.key, receivers, await wallet.getEphemeralKeyIndex(BigInt(chain.id)));
    await wallet.setEphemeralKeyIndexIfGreater(BigInt(chain.id), Math.max(-1, ...used.values()) + 1);
    o.raised = true;
    return { items, used };
  };

  /**
   * The next one-time address: no transaction has used it, by the stored index and by the chain (a
   * history that is not read whole yet, or a transaction that failed, does not show a used one).
   */
  const nextOneTime = async (network: NetworkName, walletId: string) => {
    const o = await oneTimeFor(network, walletId);
    // Without the history, the chain still shows each used one, below.
    if (!o.raised) await historyOf(network, walletId).catch((e: unknown) => emit({ event: 'log', level: 'error', message: `the index of the one-time addresses: ${describe(e)}` }));
    const wallet = fullWalletForID(walletId);
    const chainId = BigInt(NETWORK_CONFIG[network].chain.id);
    const provider = getFallbackProviderForNetwork(network);
    for (let index = await wallet.getEphemeralKeyIndex(chainId); ; index = await wallet.incrementEphemeralKeyIndex(chainId)) {
      const signer = o.key(index);
      if ((await provider.getTransactionCount(signer.address, 'latest')) !== 0) continue;
      if (!isFound((await historyOf(network, walletId)).used, index)) throw new Error('Too many payments in a row failed on chain. Wait until the private balance is read, then try again.');
      return { index, signer };
    }
  };

  /** The signer of a run: the next one-time address, or with no unshield (a recovery) a used one. */
  const signerOf = async (network: NetworkName, run: PrivateRun) => {
    if (run.unshield) {
      const next = await nextOneTime(network, run.walletId);
      // Another run used it after the preview: its calls name the old address.
      if (next.signer.address.toLowerCase() !== run.from.toLowerCase()) throw new Error('The one-time address of this preview is used already. Preview it again.');
      return next;
    }
    const index = (await historyOf(network, run.walletId)).used.get(run.from.toLowerCase());
    if (index === undefined) throw new Error('That is not a one-time address that this wallet used.');
    return { index, signer: (await oneTimeFor(network, run.walletId)).key(index) };
  };

  const handle = async (command: EngineCommand): Promise<unknown> => {
    await ready;
    if (command.type === 'reset') return reset().then(() => null);
    if (command.type === 'stop') return stop().then(() => null);
    if (command.type === 'transport') return nox.setMode(command.mode);
    if (command.type === 'rpcFetch') {
      // Through the worker whatever this document's mode: the SDK's own requests in a mixnet mode, and
      // bytes of a site's choice (an icon) in both. Those never go direct, a local address neither.
      if (command.base64 && /^https?:\/\/(127\.|localhost|\[::1\])/i.test(command.url)) throw new Error('A local address is not fetched for a site.');
      // A site's bytes follow no redirect: its https address could send the request on to another.
      const res = await nox.private(command.url, { method: command.method, headers: command.headers, body: command.body ?? undefined, ...(command.base64 ? { redirect: 'error' as const } : {}) });
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => (headers[k] = v));
      // An image comes as base64 (text would change its bytes), up to its limit.
      // ponytail: the Nox worker takes the whole reply first, up to its one limit for every call (8 MiB:
      // RPC replies need it); a per-call limit in the worker would stop an icon at 256 KB as it comes.
      let body: string;
      if (command.base64) {
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.length > (command.maxBytes ?? 8_000_000)) throw new Error(`The answer is larger than ${command.maxBytes} bytes.`);
        body = base64(bytes);
      } else body = await res.text();
      return { status: res.status, statusText: res.statusText, headers, body } satisfies RpcResponse;
    }
    if (spent) throw spent;
    if (stopped) throw stopped;
    switch (command.type) {
      case 'start':
        // Once per document. A second open of the same wallet (after a lock, or a retry) reuses
        // the engine. The store is keyed for one wallet; another wallet needs a new document.
        if (started && startedKey !== command.storeKey) {
          throw new Error('Another wallet is open in this session. Restart the app to open this one.');
        }
        startedKey = command.storeKey;
        started ??= start(command.walletSource, command.poiNodeUrls, command.storeKey).catch((e: unknown) => {
          started = null;
          startedKey = null;
          throw e;
        });
        await started;
        return null;
      case 'loadProvider':
        return loadProvider(command.providerConfig as never, command.networkName as never, command.pollingInterval);
      case 'createWallet':
      case 'loadWallet': {
        const info =
          command.type === 'createWallet'
            ? // A phrase that was made a moment ago has no older note: the scan does not try them.
              await createRailgunWallet(command.encryptionKey, command.mnemonic, (command.isNew ? await copyCursors(Object.values(NETWORK_CONFIG)) : undefined) as never)
            : await loadWalletByID(command.encryptionKey, command.railgunWalletID, false);
        walletKeys.set(info.id, command.encryptionKey);
        return info;
      }
      case 'refreshBalances':
        await refreshBalances(command.chain as never, command.walletIds);
        return null;
      case 'populateShield': {
        const network = command.networkName as NetworkName;
        // No gas details: the SDK estimates the gas and the fees on the public RPC.
        const { transaction } = command.token
          ? await populateShield(TXIDVersion.V2_PoseidonMerkle, network, command.shieldPrivateKey, [{ tokenAddress: command.token, amount: command.amount, recipientAddress: command.railgunAddress }], [], undefined)
          : await populateShieldBaseToken(TXIDVersion.V2_PoseidonMerkle, network, command.railgunAddress, command.shieldPrivateKey, { tokenAddress: NETWORK_CONFIG[network].baseToken.wrappedAddress, amount: command.amount }, undefined);
        return {
          to: String(transaction.to),
          data: transaction.data,
          value: BigInt(transaction.value ?? 0),
          // In basis points, read from the RAILGUN contract.
          feeBasisPoints: Number((await RailgunVersionedSmartContracts.fees(TXIDVersion.V2_PoseidonMerkle, NETWORK_CONFIG[network].chain)).shield),
        } satisfies ShieldCall;
      }
      case 'estimateSpend': {
        const s = command.spend;
        const network = s.networkName as NetworkName;
        // Sent by another (the sponsor, a broadcaster): broadcaster mode, type-1 gas.
        const relayed = !!command.sponsored || !!command.broadcaster;
        const gas = gasDetailsFor(network, command.fees, 0n, relayed);
        const recipients = [{ tokenAddress: s.token, amount: s.amount, recipientAddress: s.to }];
        const mode = relayed ? broadcasterMode(gas, command.broadcaster) : null;
        const feeToken = mode?.feeToken;
        const pub = mode?.estimatePublic ?? true;
        const { gasEstimate } =
          s.kind === 'transfer'
            ? await gasEstimateForUnprovenTransfer(V2, network, s.walletId, command.encryptionKey, undefined, recipients, [], gas, feeToken, pub)
            : await gasEstimateForUnprovenUnshield(V2, network, s.walletId, command.encryptionKey, recipients, [], gas, feeToken, pub);
        // In basis points, read from the RAILGUN contract.
        const feeBasisPoints = s.kind === 'unshield' ? Number((await RailgunVersionedSmartContracts.fees(V2, NETWORK_CONFIG[network].chain)).unshield) : 0;
        // The broadcaster's fee at this estimate: what the proof will pay it.
        const broadcasterFee = mode?.feeToken && command.broadcaster ? calculateBroadcasterFeeERC20Amount(mode.feeToken, gasDetailsFor(network, command.fees, gasEstimate, true)).amount : undefined;
        return { gasEstimate, feeBasisPoints, ...(broadcasterFee == null ? {} : { broadcasterFee }) } satisfies SpendEstimate;
      }
      case 'proveSpend': {
        const s: PrivateSpend = command.spend;
        const network = s.networkName as NetworkName;
        const recipients = [{ tokenAddress: s.token, amount: s.amount, recipientAddress: s.to }];
        const relayed = !!command.sponsored || !!command.broadcaster;
        const gas = gasDetailsFor(network, command.fees, command.gasEstimate, relayed);
        const mode = relayed ? broadcasterMode(gas, command.broadcaster) : null;
        const fee = mode?.fee;
        const pub = !mode;
        const min = mode?.minGasPrice;
        let populated;
        if (s.kind === 'transfer') {
          await generateTransferProof(V2, network, s.walletId, command.encryptionKey, false, undefined, recipients, [], fee, pub, min, proofProgress);
          populated = await populateProvedTransfer(V2, network, s.walletId, false, undefined, recipients, [], fee, pub, min, gas);
        } else {
          await generateUnshieldProof(V2, network, s.walletId, command.encryptionKey, recipients, [], fee, pub, min, proofProgress);
          populated = await populateProvedUnshield(V2, network, s.walletId, recipients, [], fee, pub, min, gas);
        }
        const { transaction } = populated;
        return {
          to: String(transaction.to),
          data: transaction.data,
          value: BigInt(transaction.value ?? 0),
          nullifiers: populated.nullifiers ?? [],
          commitments: relayed ? commitmentsOf(transaction.data) : [],
          // For a broadcaster: what its request carries.
          ...(command.broadcaster ? { broadcast: { pois: populated.preTransactionPOIsPerTxidLeafPerList, minGasPrice: min! } } : {}),
        } satisfies SpendCall;
      }
      case 'findBroadcaster': {
        const network = command.networkName as NetworkName;
        const chain = NETWORK_CONFIG[network].chain;
        // Waku starts once (no wallet data: its peers see this device's IP), then follows the network asked for.
        const { WakuBroadcasterClient } = await wakuClient();
        waku ??= WakuBroadcasterClient.start(chain, { trustedFeeSigner: '' }, () => {}).then(
          () => void (wakuChain = chain.id),
          (e: unknown) => {
            waku = null;
            // The client's message ("Cannot connect to Broadcaster network.") hides why: its cause says it.
            const cause = e instanceof Error && e.cause instanceof Error ? ` (${e.cause.message})` : '';
            throw new Error(`${e instanceof Error ? e.message : String(e)}${cause}`);
          },
        );
        await waku;
        if (wakuChain !== chain.id) {
          await WakuBroadcasterClient.setChain(chain);
          wakuChain = chain.id;
        }
        const end = Date.now() + (command.waitMs ?? 60_000);
        for (;;) {
          const b = WakuBroadcasterClient.findBestBroadcaster(chain, command.tokenAddress, false);
          if (b) return { railgunAddress: b.railgunAddress, tokenAddress: b.tokenAddress.toLowerCase(), feePerUnitGas: BigInt(b.tokenFee.feePerUnitGas), feesID: b.tokenFee.feesID, expiration: b.tokenFee.expiration } satisfies Broadcaster;
          if (Date.now() > end) return null;
          await new Promise((r) => setTimeout(r, 2_000));
        }
      }
      case 'broadcast': {
        const network = command.networkName as NetworkName;
        const { call, broadcaster } = command;
        if (!call.broadcast || !call.nullifiers.length) throw new Error('The proved spend has no nullifiers: a broadcaster finds its transaction by them.');
        const { BroadcasterTransaction } = await wakuClient();
        const tx = await BroadcasterTransaction.create(
          V2,
          call.to,
          call.data,
          broadcaster.railgunAddress,
          broadcaster.feesID,
          NETWORK_CONFIG[network].chain,
          call.nullifiers,
          call.broadcast.minGasPrice,
          false,
          call.broadcast.pois as never,
        );
        return await tx.send().catch((e: unknown) => {
          // The client's message for the broadcaster's own "no": the reason is its cause.
          if (e instanceof Error && e.message.startsWith('Received response error') && e.cause instanceof Error) throw new Error(`The broadcaster refused it: ${e.cause.message}`);
          throw e;
        });
      }
      case 'railgunFees': {
        const fees = await RailgunVersionedSmartContracts.fees(V2, NETWORK_CONFIG[command.networkName as NetworkName].chain);
        return { shield: Number(fees.shield), unshield: Number(fees.unshield) };
      }
      case 'oneTimeAddress':
        return (await nextOneTime(command.networkName as NetworkName, command.walletId)).signer.address.toLowerCase();
      case 'usedAddresses': {
        const { items, used } = await historyOf(command.networkName as NetworkName, command.walletId);
        return [...used.keys()].map((address): UsedAddress => {
          const times = items.filter((h) => h.unshieldERC20Amounts.some((a) => lower(a.recipientAddress) === address)).map((h) => h.timestamp ?? 0);
          return { address, time: Math.max(0, ...times) || null };
        });
      }
      case 'estimateRun': {
        const r: PrivateRun = command.run;
        const network = r.networkName as NetworkName;
        const { signer } = await signerOf(network, r);
        const transactions = r.unshield
          ? await generateDummyProofTransactions(ProofType.CrossContractCalls, network, r.walletId, V2, command.encryptionKey, false, undefined, [{ tokenAddress: r.unshield.token, amount: r.unshield.amount, recipientAddress: signer.address }], [], undefined, true, 0n)
          : [];
        const { call } = await buildRun(network, getFallbackProviderForNetwork(network), signer, r, transactions as TransactionStructV2[], walletForID(r.walletId).getAddress());
        const { authorizationList, ...tx } = call;
        // From RAILGUN's dummy address: its contract takes the dummy proof from there only.
        const gasEstimate = await getGasEstimate(V2, network, { ...tx, type: 4, authorizationList: authorizationList.map((a) => ({ ...a, signature: ethersModule.Signature.from({ r: a.r, s: a.s, yParity: a.yParity as 0 | 1 }) })) }, DUMMY_FROM_ADDRESS, true, true);
        const feeBasisPoints = Number((await RailgunVersionedSmartContracts.fees(V2, NETWORK_CONFIG[network].chain)).unshield);
        return { gasEstimate: gasEstimate + (r.unshield ? BigInt(GAS_ESTIMATE_VARIANCE_DUMMY_TO_ACTUAL_TRANSACTION) : 0n), feeBasisPoints } satisfies SpendEstimate;
      }
      case 'proveRun': {
        const r: PrivateRun = command.run;
        const network = r.networkName as NetworkName;
        const { signer, index } = await signerOf(network, r);
        // The proof names the one-time address: only a call from there can use it.
        const { provedTransactions } = r.unshield
          ? await generateProofTransactions(ProofType.CrossContractCalls, network, r.walletId, V2, command.encryptionKey, false, undefined, [{ tokenAddress: r.unshield.token, amount: r.unshield.amount, recipientAddress: signer.address }], [], undefined, true, { contract: signer.address, parameters: RelayAdapt7702Helper.getZeroAdaptParams() }, false, undefined, proofProgress)
          : { provedTransactions: [] };
        const { call, notes } = await buildRun(network, getFallbackProviderForNetwork(network), signer, r, provedTransactions as TransactionStructV2[], walletForID(r.walletId).getAddress());
        // A recovery spends no notes: the ones that it makes show its transaction.
        if (!r.unshield) return { ...call, nullifiers: [], commitments: notes } satisfies SpendCall;
        // The next run gets a new address: two in one place would show on chain as the same person's.
        const { used } = await historyOf(network, r.walletId);
        await fullWalletForID(r.walletId).setEphemeralKeyIndexIfGreater(BigInt(NETWORK_CONFIG[network].chain.id), nextIndex(used, index));
        return { ...call, nullifiers: nullifiersForTransactions(provedTransactions), commitments: commitmentsOf(call.data) } satisfies SpendCall;
      }
      case 'pendingNotes': {
        const network = command.networkName as NetworkName;
        const txos = await walletForID(command.walletId).TXOs(V2, NETWORK_CONFIG[network].chain);
        return Promise.all(
          txos
            .filter((t) => PENDING.has(POI.getBalanceBucket(t)))
            .map(async (t): Promise<PendingNote> => {
              // A swap's output is a shield too: from RAILGUN's relay contract.
              const shield = t.commitmentType === CommitmentType.ShieldCommitment || t.commitmentType === CommitmentType.LegacyGeneratedCommitment;
              // RAILGUN gives a note its block time from its history, and the time that its live
              // listener got the event (a poll after the block at most: 14 s on Sepolia). A note
              // with neither gets its block's.
              return { shield, at: t.timestamp || (shield ? await blockTime(network, t.blockNumber) : 0) };
            }),
        );
      }
      case 'findSpend': {
        // Not RAILGUN's `getCompletedTxidFromNullifiers`: it finds no spend of notes from two trees.
        const plain = (hex: string): string => hex.replace(/^0x/, '').toLowerCase().padStart(64, '0');
        const asked = new Set(command.nullifiers.map(plain));
        const made = new Set(command.commitments.map(plain));
        const txos = await walletForID(command.walletId).TXOs(V2, NETWORK_CONFIG[command.networkName as NetworkName].chain);
        const hashes = txos.flatMap((t) => [
          ...(asked.has(plain(t.nullifier)) && t.spendtxid ? [t.spendtxid] : []),
          ...(made.has(plain(t.note.notePublicKey.toString(16))) ? [t.txid] : []),
        ]);
        return [...new Set(hashes.map((h) => `0x${plain(h)}`))];
      }
      case 'history': {
        const network = command.networkName as NetworkName;
        const { items, used } = await historyOf(network, command.walletId);
        const amount = (token: string, raw: bigint, address?: string, memo?: string): HistoryAmount => ({ token: token.toLowerCase(), amount: raw.toString(), address: address ?? null, memo: memo ?? null });
        const category = { ShieldERC20s: 'shield', UnshieldERC20s: 'unshield', TransferSendERC20s: 'send', TransferReceiveERC20s: 'receive' } as const;
        // ponytail: an item with no timestamp keeps none (the engine has one for a note from its history or its listener); a block read for each would cost an RPC call per item.
        return items.map(
          (h): HistoryItem => ({
            txid: h.txid,
            time: h.timestamp ?? null,
            block: h.blockNumber ?? null,
            category: category[h.category as keyof typeof category] ?? 'other',
            received: h.receiveERC20Amounts.map((a) => amount(a.tokenAddress, a.amount, a.senderAddress, a.memoText)),
            sent: h.transferERC20Amounts.map((a) => amount(a.tokenAddress, a.amount, a.recipientAddress, a.memoText)),
            // A one-time address is not the receiver: money that someone sends there again would look lost.
            unshielded: h.unshieldERC20Amounts.map((a) => amount(a.tokenAddress, a.amount, used.has(lower(a.recipientAddress)) ? undefined : a.recipientAddress)),
            broadcasterFee: h.broadcasterFeeERC20Amount ? amount(h.broadcasterFeeERC20Amount.tokenAddress, h.broadcasterFeeERC20Amount.amount) : null,
            nfts: h.receiveNFTAmounts.length + h.transferNFTAmounts.length + h.unshieldNFTAmounts.length > 0,
          }),
        );
      }
      case 'txidStatus': {
        const network = command.networkName as NetworkName;
        const [local, node] = await Promise.all([
          getLatestRailgunTxidData(V2, network).catch(() => null),
          new POINodeRequest(poiNodes).getLatestValidatedRailgunTxid(V2, NETWORK_CONFIG[network].chain).catch(() => null),
        ]);
        return { local: local?.txidIndex ?? null, validated: node?.validatedTxidIndex ?? null } satisfies TxidStatus;
      }
      default: {
        const unreachable: never = command;
        throw new Error(`unknown engine command ${JSON.stringify(unreachable)}`);
      }
    }
  };

  return { handle };
};

export { describe as describeError };
