/**
 * The core: the SDK and the engine host, in the offscreen document. It stays open when the side
 * panel closes, so the scan and the state continue.
 */
import { SEPOLIA, createBalances, type Engine, type EngineEvent } from '@ender/sdk';
import { createEngineHost } from '@ender/engine';
import { createWebSqlite } from '@ender/web-sqlite';

// One encrypted SQLite worker for the SDK's database and the engine's store: the OPFS pool VFS
// has no locks, so one worker owns the files.
const openSql = createWebSqlite(
  new Worker(chrome.runtime.getURL('sql-worker.js'), { type: 'module' }),
  chrome.runtime.getURL('mc-wa-sqlite.wasm'),
);

// The engine host runs in this document, so the SDK calls it directly: no JSON, no WebView.
const listeners = new Set<(e: EngineEvent) => void>();
const host = createEngineHost(
  (e) => {
    for (const l of listeners) l(e);
  },
  { openSql },
);
const engine: Engine = {
  send: <T>(command: Parameters<Engine['send']>[0]) => host.handle(command) as Promise<T>,
  onEvent: (l) => {
    listeners.add(l);
    return () => listeners.delete(l);
  },
};

const balances = createBalances({
  openSql,
  engine,
  network: SEPOLIA,
  rpcUrl: process.env.SEPOLIA_RPC ?? '',
  log: (level, message) => (level === 'error' ? console.error : console.log)('[engine]', message.slice(0, 400)),
});

// For the e2e: the core's own state, to compare with what a UI page renders.
(globalThis as { __pocState?: () => unknown }).__pocState = () => balances.getState();

// One line per phase or source change, for the e2e timing check. `at` is stamped here, when the
// state changes, so that the check does not depend on when the log line arrives.
let last = '';
balances.subscribe(() => {
  const s = balances.getState();
  const line = `${s.phase} source=${s.source} rows=${s.balances.length}`;
  if (line !== last) console.log('[poc]', (last = line), `at=${Date.now()}`);
});

/** Each UI page gets the whole state on connect and after each change, and sends actions. */
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'ender-poc') return;
  const push = () => port.postMessage({ state: balances.getState() });
  push();
  const off = balances.subscribe(push);
  port.onDisconnect.addListener(off);
  port.onMessage.addListener((msg: { type: 'open'; phrase: string }) => {
    if (msg?.type === 'open') void balances.open(msg.phrase);
  });
});
