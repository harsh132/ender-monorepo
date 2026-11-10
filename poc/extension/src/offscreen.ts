/**
 * The core: the SDK and the engine host, in the offscreen document. It stays open when the side
 * panel closes, so the scan and the state continue.
 */
import { SEPOLIA, createBalances, createVault, type BalancesState, type Engine, type EngineEvent, type SecretStore, type VaultState } from '@ender/sdk';
import { createEngineHost } from '@ender/engine';
import { createWebSqlite } from '@ender/web-sqlite';
import { scrypt, scryptSync } from 'ethers';

/**
 * ethers' async scrypt pauses on a timer every few milliseconds to report progress, and Chrome
 * slows timers in hidden documents such as this one: the vault's scrypt (N = 2^17) took about
 * 30 s here. The sync version does the same work with no pauses, in about a second, and blocks this
 * document for that time, only at create and unlock.
 */
scrypt.register(async (passwd, salt, N, r, p, dkLen, progress) => {
  progress?.(0);
  const key = scryptSync(passwd, salt, N, r, p, dkLen);
  progress?.(1);
  return key;
});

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

/**
 * The vault's store in the extension: this document's local storage (the offscreen reason
 * LOCAL_STORAGE). The keystore is scrypt-protected ciphertext.
 */
const secrets: SecretStore = {
  get: async (key) => localStorage.getItem(key),
  set: async (key, value) => localStorage.setItem(key, value),
  delete: async (key) => localStorage.removeItem(key),
};
const vault = createVault({ secrets });
vault.load().catch(() => {});

/** Opens the balances with the vault's phrase after a create or an unlock. */
const then = (label: string, action: Promise<void>): void => {
  const t = Date.now();
  action
    .then(() => {
      console.log('[poc]', `vault ${label} ${Date.now() - t}ms`);
      return balances.open(vault.phrase());
    })
    .catch(() => console.log('[poc]', `vault ${label} failed: ${vault.getState().error}`));
};

// For the e2e: the core's own state, to compare with what a UI page renders, and a direct open of
// the wallet database with any key, to check that a wrong key is refused.
Object.assign(globalThis, {
  __pocState: () => balances.getState(),
  __pocOpenWallet: (key: string) => openSql('wallet', key).then((db) => db.close()),
});

// One line per phase or source change, for the e2e timing check. `at` is stamped here, when the
// state changes, so that the check does not depend on when the log line arrives.
let last = '';
balances.subscribe(() => {
  const s = balances.getState();
  const line = `${s.phase} source=${s.source} rows=${s.balances.length}`;
  if (line !== last) console.log('[poc]', (last = line), `at=${Date.now()}`);
});

export type CoreState = { vault: VaultState; balances: BalancesState };
export type Action = { type: 'create'; phrase: string; password: string } | { type: 'unlock'; password: string };

/** Each UI page gets the whole state on connect and after each change, and sends actions. */
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'ender-poc') return;
  const push = () => port.postMessage({ vault: vault.getState(), balances: balances.getState() } satisfies CoreState);
  push();
  const offs = [balances.subscribe(push), vault.subscribe(push)];
  port.onDisconnect.addListener(() => offs.forEach((off) => off()));
  port.onMessage.addListener((msg: Action) => {
    if (msg?.type === 'create') then('create', vault.create(msg.phrase, msg.password));
    else if (msg?.type === 'unlock') then('unlock', vault.unlock(msg.password));
  });
});
