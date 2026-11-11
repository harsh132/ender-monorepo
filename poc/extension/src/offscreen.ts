/**
 * The core: the SDK and the engine host, in the offscreen document. It stays open when the side
 * panel closes, so the scan and the state continue.
 */
import {
  SEPOLIA,
  createBalances,
  createVault,
  type BalancesState,
  type Engine,
  type EngineEvent,
  type PasswordGate,
  type SecretStore,
  type VaultState,
} from '@ender/sdk';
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

/**
 * Quick unlock in the extension: a passkey. Its PRF output, which the authenticator gives only after
 * the user's touch or PIN, is an AES-GCM key that seals the password. A hidden document cannot show
 * the passkey prompt, so the side panel runs it and sends the key with its action; the gate uses
 * the key for that one action only.
 */
const SEALED_KEY = 'wallet.passkey.v1';
type Sealed = { id: string; iv: string; data: string };
let passkey: { id?: string; key: Uint8Array } | null = null;
const b64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));
const unb64 = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const aes = (key: Uint8Array): Promise<CryptoKey> => crypto.subtle.importKey('raw', new Uint8Array(key), 'AES-GCM', false, ['encrypt', 'decrypt']);
const sealed = (): Sealed | null => JSON.parse(localStorage.getItem(SEALED_KEY) ?? 'null') as Sealed | null;

const gate: PasswordGate = {
  set: async (password) => {
    if (!passkey?.id) throw new Error('No passkey.');
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aes(passkey.key), new TextEncoder().encode(password));
    localStorage.setItem(SEALED_KEY, JSON.stringify({ id: passkey.id, iv: b64(iv), data: b64(new Uint8Array(data)) } satisfies Sealed));
  },
  get: async () => {
    const s = sealed();
    if (!s) throw new Error('No sealed password.');
    if (!passkey) return null;
    // A wrong key fails the AES-GCM tag check; the vault then turns quick unlock off.
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(s.iv) }, await aes(passkey.key), unb64(s.data));
    return new TextDecoder().decode(plain);
  },
  delete: async () => localStorage.removeItem(SEALED_KEY),
};

/** Gives the gate the side panel's passkey key for one action, and only one at a time. */
const withPasskey = <T>(given: NonNullable<typeof passkey>, action: () => Promise<T>): Promise<T> => {
  if (passkey) return Promise.reject(new Error('A passkey action is running.'));
  passkey = given;
  return action().finally(() => (passkey = null));
};

const vault = createVault({ secrets, gate });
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

/** `passkey`: the quick-unlock passkey's credential id, for the side panel's prompt. Not a secret. */
export type CoreState = { vault: VaultState; balances: BalancesState; passkey: string | null };
export type Action =
  | { type: 'create'; phrase: string; password: string }
  | { type: 'unlock'; password: string }
  /** `key`: the passkey's PRF output, base64. */
  | { type: 'quick-unlock'; key: string }
  | { type: 'quick-on'; password: string; passkey: { id: string; key: string } }
  | { type: 'quick-off' }
  /** Locks the vault only. Closing the services at a lock comes with the accounts work. */
  | { type: 'lock' };

/** Each UI page gets the whole state on connect and after each change, and sends actions. */
chrome.runtime.onConnect.addListener((port) => {
  // The extension's own pages only: a content script reaches `onConnect` too.
  if (port.name !== 'ender-poc' || !port.sender?.url?.startsWith(chrome.runtime.getURL(''))) return;
  const push = () =>
    port.postMessage({ vault: vault.getState(), balances: balances.getState(), passkey: sealed()?.id ?? null } satisfies CoreState);
  push();
  const offs = [balances.subscribe(push), vault.subscribe(push)];
  port.onDisconnect.addListener(() => offs.forEach((off) => off()));
  port.onMessage.addListener((msg: Action) => {
    if (msg?.type === 'create') then('create', vault.create(msg.phrase, msg.password));
    else if (msg?.type === 'unlock') then('unlock', vault.unlock(msg.password));
    else if (msg?.type === 'quick-unlock') {
      then(
        'quick-unlock',
        withPasskey({ key: unb64(msg.key) }, async () => {
          if (!(await vault.quickUnlock())) throw new Error('No passkey key.');
        }),
      );
    } else if (msg?.type === 'quick-on') {
      withPasskey({ id: msg.passkey.id, key: unb64(msg.passkey.key) }, () => vault.enableQuickUnlock(msg.password)).then(
        () => console.log('[poc]', 'quick unlock on'),
        () => console.log('[poc]', `quick unlock on failed: ${vault.getState().error}`),
      );
    } else if (msg?.type === 'quick-off') vault.disableQuickUnlock().catch(() => {});
    else if (msg?.type === 'lock') vault.lock();
  });
});
