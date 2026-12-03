/**
 * The core: the SDK, in the offscreen document, with the engine host in a frame of it. It stays open
 * when the side panel closes, so a scan and the state continue. The pages reach it only through the
 * link (`../link.ts`) and the registry at the end of this file.
 */
import { appDbKeyFromPhrase, createEngineChannel, createWallet, type NetworkDraft, type PasswordGate, type SecretStore, type Store } from '@ender/sdk';
import { createWebSqlite } from '@ender/web-sqlite';
import { scrypt, scryptSync } from 'ethers';

import { ask, expose, serve } from '../link';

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

// The SDK's encrypted SQLite worker, with the pool `ender`. The engine frame has its own worker and
// pool: a pool VFS holds every file of its folder.
const { openSql, deleteSql } = createWebSqlite(
  new Worker(chrome.runtime.getURL('sql-worker.js'), { type: 'module' }),
  chrome.runtime.getURL('mc-wa-sqlite.wasm'),
);

/**
 * The engine host runs in a frame, as in the mobile WebView, so that a lock can replace its whole
 * document: the RAILGUN wallet's keys and decrypted notes leave memory with it. RAILGUN cannot start
 * again in one document. Each document gets a new frame element and its own listener: a reload of
 * one element keeps its window, and the old document's late messages would pass the checks.
 */
let frame: HTMLIFrameElement | null = null;
let unlisten = (): void => {};
const loadEngine = (doc: number): void => {
  unlisten();
  frame?.remove();
  const own = document.createElement('iframe');
  own.src = chrome.runtime.getURL('engine.html');
  // The offscreen page has no body element.
  document.documentElement.append(own);
  const listener = (e: MessageEvent): void => {
    if (e.source === own.contentWindow && e.origin === location.origin && typeof e.data === 'string') channel.receive(e.data, doc);
  };
  window.addEventListener('message', listener);
  unlisten = () => window.removeEventListener('message', listener);
  frame = own;
};
const channel = createEngineChannel((json) => frame?.contentWindow?.postMessage(json, location.origin), loadEngine);
loadEngine(0);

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
 * the passkey prompt, so the gate asks the page whose action runs (`../wallet/passkey.ts`), and
 * waits for its answer. The prompt is then inside the vault's operation, as on mobile: a lock during
 * it wins.
 */
const SEALED_KEY = 'wallet.passkey.v1';
type Sealed = { id: string; iv: string; data: string };
/** The core asks the page for a passkey prompt. */
export type PasskeyAsk = { ask: 'create' } | { ask: 'get'; id: string };
/** The credential and its PRF output (base64), or null when the user closed the prompt. */
export type PasskeyResult = { id: string; key: string } | null;

const b64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));
const unb64 = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const aes = (key: string): Promise<CryptoKey> => crypto.subtle.importKey('raw', unb64(key), 'AES-GCM', false, ['encrypt', 'decrypt']);
/** The sealed record, or null when there is none or it is damaged: then the vault turns quick unlock off. */
const sealed = (): Sealed | null => {
  try {
    const s = JSON.parse(localStorage.getItem(SEALED_KEY) ?? 'null') as Partial<Sealed> | null;
    return typeof s?.id === 'string' && typeof s.iv === 'string' && typeof s.data === 'string' ? (s as Sealed) : null;
  } catch {
    return null;
  }
};

/** The page whose quick-unlock action runs. One at a time. */
let asker: chrome.runtime.Port | null = null;
const askPage = (question: PasskeyAsk): Promise<PasskeyResult> => {
  if (!asker) return Promise.reject(new Error('No page to ask.'));
  return ask<NonNullable<PasskeyResult>>(asker, question);
};
const fromPage = <T>(page: chrome.runtime.Port, action: () => Promise<T>): Promise<T> => {
  if (asker) return Promise.reject(new Error('A passkey action is running.'));
  asker = page;
  return action().finally(() => (asker = null));
};

const gate: PasswordGate = {
  set: async (password) => {
    const made = await askPage({ ask: 'create' });
    if (!made) return false;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aes(made.key), new TextEncoder().encode(password));
    localStorage.setItem(SEALED_KEY, JSON.stringify({ id: made.id, iv: b64(iv), data: b64(new Uint8Array(data)) } satisfies Sealed));
    return true;
  },
  get: async () => {
    const s = sealed();
    if (!s) throw new Error('No sealed password.');
    const got = await askPage({ ask: 'get', id: s.id });
    if (!got) return null;
    // A wrong key fails the AES-GCM tag check; the vault then turns quick unlock off.
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(s.iv) }, await aes(got.key), unb64(s.data));
    return new TextDecoder().decode(plain);
  },
  delete: async () => localStorage.removeItem(SEALED_KEY),
};

/**
 * Keyed RPCs from the build (`.env`), by network key. The free ones cannot serve the RAILGUN scan's
 * 499-block `eth_getLogs`: a network with none scans with its free RPCs, and its scan can fail.
 */
const keyed: Record<string, string> = {
  ethereum: process.env.ETHEREUM_RPC ?? '',
  arbitrum: process.env.ARBITRUM_RPC ?? '',
  polygon: process.env.POLYGON_RPC ?? '',
  sepolia: process.env.SEPOLIA_RPC ?? '',
};
const rpcOverrides = Object.fromEntries(Object.entries(keyed).filter(([, url]) => url).map(([key, url]) => [key, [url]]));

// Every service, wired by the SDK. The extension has no secure store that opens before an unlock, so
// the session opens the app database (the network list, the wallet's name) at each unlock too.
const wallet = createWallet({
  engine: channel.engine,
  secrets,
  gate,
  openSql,
  deleteSql,
  appKey: appDbKeyFromPhrase,
  rpcOverrides,
  // Every RAILGUN network shows, Sepolia too, while Ender is tested on it.
  showTestnets: true,
  engineLog: (level, text) => (level === 'error' ? console.error : console.log)('[engine]', text.slice(0, 400)),
});
const { vault, session, walletName, accounts, networks, tokens, prices, publicBalances, balances, sites } = wallet;
vault.load().catch(() => {});

/**
 * The address book starts empty, and the vault's own address (index 0) is the one that the public
 * flows use. The first unlock writes it as "Account 1", so that the lists show it and the user can
 * rename it.
 */
let adding = false;
accounts.subscribe(() => {
  const s = accounts.getState();
  if (s.phase !== 'ready' || s.accounts.length || adding) return;
  adding = true;
  accounts
    .create({ label: '' })
    .catch((e: unknown) => console.error('The first address was not written:', e))
    .finally(() => (adding = false));
});

/** A store with each state changed for the pages. */
const view = <S, T>(store: Store<S>, change: (state: S) => T): Store<T> => ({ getState: () => change(store.getState()), subscribe: store.subscribe });

/**
 * The keyed RPCs are build secrets: no state that goes to a page names one. The networks go without
 * their RPCs, which no screen shows, and an error of the engine, which can quote the URL that
 * failed, names only its host.
 */
const keyedUrls = Object.values(keyed).filter(Boolean);
const hideKeys = (text: string | null): string | null => (text === null ? null : keyedUrls.reduce((t, url) => t.split(url).join(new URL(url).host), text));

/**
 * What a page can use: each service's state, and only the actions in its list: the ones that a
 * screen calls. A later slice adds its services and actions here.
 *
 * Keys stay in the core. A page shows what the user sees, and it can be the target of a fault or
 * an attack, so a method that gives a key, or that only the session calls, is never in a list:
 * `vault.phrase` and `accounts.signer` give keys, and the services' `open` and `close` take the
 * wallet database and the phrase. `vault.destroy` is not here either: `session.reset` deletes the
 * databases first, then calls it. `revealPhrase` is here, because a screen shows the phrase: it
 * checks the password first.
 */
const services = (page: chrome.runtime.Port) => ({
  vault: expose(vault, {
    create: (phrase: string, password: string) => vault.create(phrase, password),
    unlock: (password: string) => vault.unlock(password),
    // The passkey prompt runs in the page that asked.
    quickUnlock: () => fromPage(page, () => vault.quickUnlock()),
    enableQuickUnlock: (password: string) => fromPage(page, () => vault.enableQuickUnlock(password)),
    disableQuickUnlock: () => vault.disableQuickUnlock(),
    lock: () => vault.lock(),
    changePassword: (current: string, next: string) => vault.changePassword(current, next),
    revealPhrase: (password: string) => vault.revealPhrase(password),
  }),
  // The reset deletes the wallet, its databases and the engine's store, then the vault.
  session: expose(session, { reset: () => session.reset() }),
  walletName: expose(walletName, { rename: (next: string) => walletName.rename(next) }),
  // No `autoShield` here: the SDK cannot make incoming funds private yet, and the page refuses it.
  accounts: expose(accounts, {
    create: (label: string) => accounts.create({ label }),
    rename: (index: number, label: string) => accounts.rename(index, label),
    setArchived: (index: number, archived: boolean) => accounts.setArchived(index, archived),
  }),
  // `add` and `remove` have no screen yet: the e2e check adds a local chain with them.
  networks: expose(
    view(networks, (s) => ({ ...s, networks: s.networks.map((n) => ({ ...n, rpcUrls: [] })), active: { ...s.active, rpcUrls: [] } })),
    { add: (draft: NetworkDraft) => networks.add(draft).then((n) => n.key), remove: (key: string) => networks.remove(key) },
  ),
  tokens: expose(tokens, {}),
  prices: expose(prices, { refresh: () => prices.refresh() }),
  publicBalances: expose(publicBalances, { refresh: () => publicBalances.refresh() }),
  balances: expose(
    view(balances, (s) => ({ ...s, error: hideKeys(s.error), scans: s.scans.map((x) => ({ ...x, error: hideKeys(x.error) })) })),
    { refresh: () => balances.refresh() },
  ),
  sites: expose(sites, { disconnect: (origin: string) => sites.disconnect(origin) }),
});
/** The registry's type, for the pages' side of the link. */
export type CoreServices = ReturnType<typeof services>;

serve(services);
