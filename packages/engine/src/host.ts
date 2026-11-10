/// <reference path="./modules.d.ts" />
/**
 * The RAILGUN engine host: it runs the RAILGUN wallet SDK and answers the SDK's engine
 * commands (`@ender/sdk/protocol`).
 *
 * It needs a browser runtime, because the engine needs WebAssembly. On mobile it runs in a
 * hidden WebView (`./webview-entry.ts`); in the extension it runs in the offscreen document.
 * From Ender's `engine-webview/worker-entry.ts`, cut to the proof-of-concept commands.
 */
import {
  createRailgunWallet,
  loadProvider,
  loadWalletByID,
  refreshBalances,
  setLoggers,
  setOnBalanceUpdateCallback,
  setOnUTXOMerkletreeScanCallback,
  startRailgunEngine,
  ArtifactStore,
} from '@railgun-community/wallet';
// The same module instance that the engine binds, so that the timing below measures the
// engine's own Poseidon. The build inlines both .wasm files (see ../build.mjs).
import initPoseidonWasm, { poseidonHex } from '@railgun-community/poseidon-hash-wasm';
import initCurve25519Wasm from '@railgun-community/curve25519-scalarmult-wasm';
import leveljs from 'level-js';
import localforage from 'localforage';
import type { BalancesEvent, EngineCommand, EngineEvent } from '@ender/sdk/protocol';

/** Errors that the engine logs in normal operation. */
const BENIGN = ['Failed to decrypt', 'Could not decrypt', 'Stopping queue of Railgun TXIDs'];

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

/** `emit` gets every event. The host sends `ready` once its WebAssembly is up. */
export const createEngineHost = (emit: (event: EngineEvent) => void): EngineHost => {
  const ready = Promise.all([initPoseidonWasm(), initCurve25519Wasm()]).then(() =>
    emit({ event: 'ready', report: { msPerHash: timePoseidon(), origin: location.origin, isSecureContext } }),
  );
  let started: Promise<void> | null = null;

  const start = async (walletSource: string, poiNodeUrls: string[]): Promise<void> => {
    setLoggers(
      (message: string) => emit({ event: 'log', level: 'log', message }),
      (err: string | Error) => {
        const message = describe(err);
        if (!BENIGN.some((b) => message.includes(b))) emit({ event: 'log', level: 'error', message });
      },
    );
    // shouldDebug true: without it the SDK connects no engine logger, and engine errors are lost.
    await startRailgunEngine(walletSource, leveljs('railgun.db'), true, artifactStore(), false, false, poiNodeUrls);
    // After the start: these callbacks call getEngine().
    setOnUTXOMerkletreeScanCallback((e) =>
      emit({ event: 'merkletreeScan', chain: e.chain, status: e.scanStatus, progress: e.progress }),
    );
    setOnBalanceUpdateCallback((b) => emit({ event: 'balances', balances: b as unknown as BalancesEvent }));
  };

  const handle = async (command: EngineCommand): Promise<unknown> => {
    await ready;
    switch (command.type) {
      case 'start':
        // Once per document. A second open (after a lock, or a retry) reuses the engine.
        started ??= start(command.walletSource, command.poiNodeUrls).catch((e: unknown) => {
          started = null;
          throw e;
        });
        await started;
        return null;
      case 'loadProvider':
        return loadProvider(command.providerConfig as never, command.networkName as never, command.pollingInterval);
      case 'createWallet':
        return createRailgunWallet(command.encryptionKey, command.mnemonic, command.creationBlockNumbers as never);
      case 'loadWallet':
        return loadWalletByID(command.encryptionKey, command.railgunWalletID, false);
      case 'refreshBalances':
        await refreshBalances(command.chain as never, command.walletIds);
        return null;
      default: {
        const unreachable: never = command;
        throw new Error(`unknown engine command ${JSON.stringify(unreachable)}`);
      }
    }
  };

  return { handle };
};

export { describe as describeError };
