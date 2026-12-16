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
  gasEstimateForUnprovenCrossContractCalls,
  gasEstimateForUnprovenTransfer,
  gasEstimateForUnprovenUnshield,
  gasEstimateForUnprovenUnshieldBaseToken,
  generateCrossContractCallsProof,
  generateTransferProof,
  generateUnshieldBaseTokenProof,
  generateUnshieldProof,
  getFallbackProviderForNetwork,
  getLatestRailgunTxidData,
  getProver,
  loadProvider,
  loadWalletByID,
  populateProvedCrossContractCalls,
  populateProvedTransfer,
  populateProvedUnshield,
  populateProvedUnshieldBaseToken,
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
  PrivateSpend,
  PrivateSwap,
  RpcResponse,
  ShieldCall,
  SpendCall,
  SpendEstimate,
  SpendFees,
  TxidStatus,
} from '@ender/sdk/protocol';

import { ABIRailgunSmartWallet, ABIRelayAdapt, ABIRelayAdapt7702, ABIRelayAdapt7702_Legacy_PreExecuteNonce, AbstractWallet, CommitmentType, Database, Merkletree, POI, RailgunVersionedSmartContracts, WalletBalanceBucket, type SnarkJSGroth16 } from '@railgun-community/engine';

import { createNox } from './nox';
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

/** RAILGUN's gas details for a spend, with the SDK's fees: self-signed, or sent by a sponsor (broadcaster mode). */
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

  /**
   * A sponsored spend: no public wallet, the gas price as the proof's least, and on the relay contract
   * a fee note of 1 wei of the wrapped native token to the wallet itself (in the estimate, a fee token
   * at no cost). A spend that does not use the relay contract has no fee note, so its estimate runs as
   * a public wallet's: in broadcaster mode the estimate would add a fee output that it does not have.
   */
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

  const broadcasterMode = async (network: NetworkName, walletId: string, relay: boolean, gas: TransactionGasDetails, broadcaster?: Broadcaster) => {
    if (broadcaster) {
      // A RAILGUN broadcaster: its fee as a note to its 0zk address, at its rate for this gas.
      const feeToken = { tokenAddress: broadcaster.tokenAddress, feePerUnitGas: broadcaster.feePerUnitGas };
      const fee: RailgunERC20AmountRecipient = { tokenAddress: broadcaster.tokenAddress, amount: calculateBroadcasterFeeERC20Amount(feeToken, gas).amount, recipientAddress: broadcaster.railgunAddress };
      return { feeToken, estimatePublic: false, fee, minGasPrice: calculateGasPrice(gas) };
    }
    const wrapped = NETWORK_CONFIG[network].baseToken.wrappedAddress;
    const fee: RailgunERC20AmountRecipient | undefined = relay
      ? { tokenAddress: wrapped, amount: 1n, recipientAddress: walletForID(walletId).getAddress() }
      : undefined;
    return {
      feeToken: relay ? { tokenAddress: wrapped, feePerUnitGas: 0n } : undefined,
      estimatePublic: !relay,
      fee,
      minGasPrice: calculateGasPrice(gas),
    };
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
        // A phrase that was made a moment ago has no older note: the scan does not try them.
        return createRailgunWallet(command.encryptionKey, command.mnemonic, (command.isNew ? await copyCursors(Object.values(NETWORK_CONFIG)) : undefined) as never);
      case 'loadWallet':
        return loadWalletByID(command.encryptionKey, command.railgunWalletID, false);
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
        const mode = relayed ? await broadcasterMode(network, s.walletId, s.unwrap, gas, command.broadcaster) : null;
        const feeToken = mode?.feeToken;
        const pub = mode?.estimatePublic ?? true;
        const { gasEstimate } =
          s.kind === 'transfer'
            ? await gasEstimateForUnprovenTransfer(V2, network, s.walletId, command.encryptionKey, undefined, recipients, [], gas, feeToken, pub)
            : s.unwrap
              ? await gasEstimateForUnprovenUnshieldBaseToken(V2, network, s.to, s.walletId, command.encryptionKey, { tokenAddress: s.token, amount: s.amount }, gas, feeToken, pub)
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
        // RAILGUN gives the progress from 0 to 100.
        const progress = (p: number) => emit({ event: 'proof', progress: Math.min(1, Math.max(0, p / 100)) });
        const relayed = !!command.sponsored || !!command.broadcaster;
        const gas = gasDetailsFor(network, command.fees, command.gasEstimate, relayed);
        const mode = relayed ? await broadcasterMode(network, s.walletId, s.unwrap, gas, command.broadcaster) : null;
        const fee = mode?.fee;
        const pub = !mode;
        const min = mode?.minGasPrice;
        if (command.broadcaster && s.unwrap) throw new Error('A broadcaster cannot make public as the native currency: RAILGUN sends that as an EIP-7702 transaction.');
        let populated;
        if (s.kind === 'transfer') {
          await generateTransferProof(V2, network, s.walletId, command.encryptionKey, false, undefined, recipients, [], fee, pub, min, progress);
          populated = await populateProvedTransfer(V2, network, s.walletId, false, undefined, recipients, [], fee, pub, min, gas);
        } else if (s.unwrap) {
          const wrapped = { tokenAddress: s.token, amount: s.amount };
          await generateUnshieldBaseTokenProof(V2, network, s.to, s.walletId, command.encryptionKey, wrapped, fee, pub, min, progress);
          populated = await populateProvedUnshieldBaseToken(V2, network, s.to, s.walletId, wrapped, fee, pub, min, gas);
        } else {
          await generateUnshieldProof(V2, network, s.walletId, command.encryptionKey, recipients, [], fee, pub, min, progress);
          populated = await populateProvedUnshield(V2, network, s.walletId, recipients, [], fee, pub, min, gas);
        }
        const { transaction } = populated;
        // A native unshield runs through RAILGUN's 7702 relay: its authorization goes with the call.
        const auth = (transaction as { authorizationList?: { address: string; nonce: bigint; chainId: bigint; signature: { r: string; s: string; yParity: number } }[] })
          .authorizationList;
        return {
          to: String(transaction.to),
          data: transaction.data,
          value: BigInt(transaction.value ?? 0),
          ...(auth?.length
            ? { authorizationList: auth.map((a) => ({ address: a.address, nonce: BigInt(a.nonce), chainId: BigInt(a.chainId), r: a.signature.r, s: a.signature.s, yParity: a.signature.yParity })) }
            : {}),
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
      case 'estimateSwap': {
        const w: PrivateSwap = command.swap;
        const network = w.networkName as NetworkName;
        const shields = w.shield.map((tokenAddress) => ({ tokenAddress, recipientAddress: w.to }));
        const gas = gasDetailsFor(network, command.fees, 0n, command.sponsored);
        // A swap always runs through the relay contract: sponsored, it has the fee note.
        const mode = command.sponsored ? await broadcasterMode(network, w.walletId, true, gas) : null;
        const { gasEstimate } = await gasEstimateForUnprovenCrossContractCalls(
          V2, network, w.walletId, command.encryptionKey, [{ tokenAddress: w.unshield.token, amount: w.unshield.amount }], [], shields, [], w.calls,
          gas, mode?.feeToken, !mode, undefined,
        );
        const feeBasisPoints = Number((await RailgunVersionedSmartContracts.fees(V2, NETWORK_CONFIG[network].chain)).unshield);
        return { gasEstimate, feeBasisPoints } satisfies SpendEstimate;
      }
      case 'proveSwap': {
        const w: PrivateSwap = command.swap;
        const network = w.networkName as NetworkName;
        const unshields = [{ tokenAddress: w.unshield.token, amount: w.unshield.amount }];
        const shields = w.shield.map((tokenAddress) => ({ tokenAddress, recipientAddress: w.to }));
        const progress = (p: number) => emit({ event: 'proof', progress: Math.min(1, Math.max(0, p / 100)) });
        const gas = gasDetailsFor(network, command.fees, command.gasEstimate, command.sponsored);
        const mode = command.sponsored ? await broadcasterMode(network, w.walletId, true, gas) : null;
        // In broadcaster mode a failed inner call does not revert the transaction: the relay
        // contract logs `CallError`, and shields back what it holds (the send service reads that).
        await generateCrossContractCallsProof(V2, network, w.walletId, command.encryptionKey, unshields, [], shields, [], w.calls, mode?.fee, !mode, mode?.minGasPrice, undefined, progress);
        const { transaction, nullifiers } = await populateProvedCrossContractCalls(V2, network, w.walletId, unshields, [], shields, [], w.calls, mode?.fee, !mode, mode?.minGasPrice, gas);
        return { to: String(transaction.to), data: transaction.data, value: BigInt(transaction.value ?? 0), nullifiers: nullifiers ?? [], commitments: mode ? commitmentsOf(transaction.data) : [] } satisfies SpendCall;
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
        const txos = await walletForID(command.walletId).TXOs(V2, NETWORK_CONFIG[command.networkName as NetworkName].chain);
        return [...new Set(txos.filter((t) => asked.has(plain(t.nullifier)) && t.spendtxid).map((t) => `0x${plain(t.spendtxid as string)}`))];
      }
      case 'history': {
        const network = command.networkName as NetworkName;
        const items = await getWalletTransactionHistory(NETWORK_CONFIG[network].chain, command.walletId, undefined);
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
            unshielded: h.unshieldERC20Amounts.map((a) => amount(a.tokenAddress, a.amount, a.recipientAddress)),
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
