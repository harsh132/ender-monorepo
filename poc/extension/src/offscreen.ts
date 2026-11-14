/**
 * The core: the SDK, in the offscreen document, with the engine host in a frame of it. It stays open
 * when the side panel closes, so the scan and the state continue.
 */
import {
  appDbKeyFromPhrase,
  createAccounts,
  createBalances,
  createEngineChannel,
  createNetworks,
  createPublicBalances,
  fetchChainDirectory,
  searchChainDirectory,
  verifyRpcs,
  createSend,
  createPrivateHistory,
  createSession,
  createWalletName,
  createShield,
  createIcons,
  createSiteRequests,
  createWalletConnect,
  createSites,
  createSpend,
  createTokenDiscovery,
  createTokens,
  createTransport,
  createVault,
  type AccountsState,
  type BalancesState,
  type NetworkDraft,
  type NetworksState,
  type TokenDiscoveryState,
  type PrivateHistoryState,
  type WalletNameState,
  type PasswordGate,
  type PublicBalancesState,
  type SecretStore,
  type SendDraft,
  type SendPreview,
  type SendState,
  type SessionState,
  type ShieldDraft,
  type SpendDraft,
  type IconsState,
  type SiteRequestsState,
  type WalletConnectState,
  type SitesState,
  type SpendState,
  type TransportState,
  type SwapDraft,
  type TokensState,
  type VaultState,
} from '@ender/sdk';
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

// The SDK's encrypted SQLite worker, with the pool `ender`. The engine frame has its own worker and
// pool: a pool VFS holds every file of its folder.
const { openSql, deleteSql } = createWebSqlite(
  new Worker(chrome.runtime.getURL('sql-worker.js'), { type: 'module' }),
  chrome.runtime.getURL('mc-wa-sqlite.wasm'),
);
// Builds before 2026-11-12 kept the engine's store in this pool. The engine now has its own. A
// reset deletes it again, with the wallet database: a failure here must not leave it for good.
const deleteOldEngineStore = () => deleteSql('railgun');
void deleteOldEngineStore().catch(() => {});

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
const engine = channel.engine;
// Before any service reads: every ethers request of this document goes through it.
const transport = createTransport({ engine });
// For the e2e: each engine document says when it is ready.
engine.onEvent((e) => {
  if (e.event === 'ready') console.log('[poc]', 'engine ready');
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
 * the passkey prompt, so the gate asks the page whose action runs, and waits for its answer. The
 * prompt is then inside the vault's operation, as on mobile: a lock during it wins.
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

/** The page whose quick-unlock action runs, and the answer that the gate waits for. One at a time. */
let asker: { port: chrome.runtime.Port; answer?: (result: PasskeyResult | Error) => void } | null = null;
const ask = (question: PasskeyAsk): Promise<PasskeyResult> =>
  new Promise((resolve, reject) => {
    if (!asker) return reject(new Error('No page to ask.'));
    const current = asker;
    // One answer for each question: a second reply finds nothing to resolve.
    current.answer = (r) => {
      current.answer = undefined;
      if (r instanceof Error) reject(r);
      else resolve(r);
    };
    asker.port.postMessage(question);
  });
const fromPage = <T>(port: chrome.runtime.Port, action: () => Promise<T>): Promise<T> => {
  if (asker) return Promise.reject(new Error('A passkey action is running.'));
  asker = { port };
  return action().finally(() => (asker = null));
};

const gate: PasswordGate = {
  set: async (password) => {
    const made = await ask({ ask: 'create' });
    if (!made) return false;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aes(made.key), new TextEncoder().encode(password));
    localStorage.setItem(SEALED_KEY, JSON.stringify({ id: made.id, iv: b64(iv), data: b64(new Uint8Array(data)) } satisfies Sealed));
    return true;
  },
  get: async () => {
    const s = sealed();
    if (!s) throw new Error('No sealed password.');
    const got = await ask({ ask: 'get', id: s.id });
    if (!got) return null;
    // A wrong key fails the AES-GCM tag check; the vault then turns quick unlock off.
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(s.iv) }, await aes(got.key), unb64(s.data));
    return new TextDecoder().decode(plain);
  },
  delete: async () => localStorage.removeItem(SEALED_KEY),
};

const vault = createVault({ secrets, gate });
vault.load().catch(() => {});

// At each unlock the session opens the wallet database and gives it to the address book and the
// balances; at each lock it closes them. The extension has no secure store that opens before an
// unlock, so the session opens the app database (the network list) at the unlock too.
const accounts = createAccounts();
const sites = createSites();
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
// A test host: the testnets show until the user hides them.
const networks = createNetworks({ rpcOverrides, showTestnets: true });
const tokens = createTokens({ networks });
const balances = createBalances({
  engine,
  networks,
  tokens,
  log: (level, message) => (level === 'error' ? console.error : console.log)('[engine]', message.slice(0, 400)),
});
const privateHistory = createPrivateHistory({ engine, balances, tokens, networks });
const publicBalances = createPublicBalances({ networks, accounts, tokens });
const tokenDiscovery = createTokenDiscovery({ networks, accounts, tokens });
const send = createSend({ networks, accounts, tokens });
// The sample site's provider requests (a host would take them from its injected provider).
const siteRequests = createSiteRequests({ sites, networks, send });
// WalletConnect, when the build has a project ID: its sessions' requests are the site requests.
// Sites' icons, fetched through the transport (Nox): the side panel shows them as data: URLs.
const icons = createIcons({ transport });
siteRequests.subscribe(() => {
  for (const r of siteRequests.getState().requests) if (r.kind === 'connect') icons.icon(r.iconUri);
});
const walletConnect = process.env.WC_PROJECT_ID
  ? createWalletConnect({
      projectId: process.env.WC_PROJECT_ID,
      metadata: { name: 'Ender (test host)', description: 'The SDK in a test extension', url: 'https://ender.money', icons: [] },
      sites,
      siteRequests,
      networks,
      log: (line) => console.log('[poc]', line),
    })
  : null;
const shield = createShield({ engine, networks, tokens, accounts, balances });
/** Canon's hosted sponsor: it pays the gas of private spends on Sepolia, with no fee (testnet only). */
const SPONSOR = { url: 'https://canon-sponsor.prakashharsh32.workers.dev', chainIds: [11155111] };
// The sponsor through Nox too: it sees the calldata, which goes on chain anyway, but not the device's IP.
const spend = createSpend({ engine, networks, tokens, accounts, balances, send, sponsor: SPONSOR, fetch: transport.fetch });
// The wallet's name, in the app database (here it opens at each unlock).
const walletName = createWalletName();
const session = createSession({
  vault,
  openSql,
  deleteSql: async (name) => {
    if (name === 'wallet') await deleteOldEngineStore();
    await deleteSql(name);
  },
  services: [accounts, sites, balances, privateHistory, tokens, tokenDiscovery, publicBalances, send, spend, siteRequests, icons, ...(walletConnect ? [walletConnect] : [])],
  app: { key: appDbKeyFromPhrase, services: [networks, transport, walletName] },
});

/** The e2e's added network. */
const BASE_SEPOLIA: NetworkDraft = {
  chainId: 84532,
  name: 'Base Sepolia',
  nativeCurrency: { symbol: 'ETH', name: 'Ether', decimals: 18 },
  rpcUrls: ['https://sepolia.base.org'],
  blockExplorer: 'https://sepolia.basescan.org',
  isTestnet: true,
};
/** The e2e's local chain: anvil on this port. No real funds, and no real transaction. */
const LOCAL_ANVIL: NetworkDraft = {
  chainId: 31337,
  name: 'Anvil',
  nativeCurrency: { symbol: 'ETH', name: 'Ether', decimals: 18 },
  rpcUrls: ['http://127.0.0.1:18545'],
  isTestnet: true,
};

/** A page's send form: its preview (with the number that a confirm must give), its error, and the hash of its last send. */
export type DraftState = { id: number; preview: SendPreview | null; error: string | null; hash: string | null };
const NO_DRAFT: DraftState = { id: 0, preview: null, error: null, hash: null };
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Logs a network action for the e2e. */
const logged = (label: string, action: Promise<unknown>): void =>
  void action.then(
    () => console.log('[poc]', `network ${label} -> ${networks.getState().active.key}`),
    (e) => console.log('[poc]', `network ${label} failed: ${e instanceof Error ? e.message : String(e)}`),
  );

/** Logs a vault action for the e2e. False: the user cancelled. */
const then = (label: string, action: Promise<boolean | void>): void => {
  const t = Date.now();
  action.then(
    (done) => console.log('[poc]', done === false ? `vault ${label} cancelled` : `vault ${label} ${Date.now() - t}ms`),
    () => console.log('[poc]', `vault ${label} failed: ${vault.getState().error}`),
  );
};

// For the e2e: the core's own state, to compare with what a UI page renders, and a direct open of
// the wallet database with any key, to check that a wrong key is refused.
Object.assign(globalThis, {
  __pocState: () => balances.getState(),
  __pocAccounts: () => accounts.getState(),
  __pocOpenWallet: (key: string) => openSql('wallet', key).then((db) => db.close()),
});

// One line per change of the phase, a scan's status or the row count, for the e2e timing check.
// `at` is stamped here, when the state changes, so that the check does not depend on when the log
// line arrives.
let last = '';
balances.subscribe(() => {
  const s = balances.getState();
  const line = `private ${s.phase} ${s.scans.map((n) => `${n.network}=${n.status}${n.readyAt != null ? ` ${n.network}-eta=${n.readyAt}` : ''}${n.txidPaused ? ` ${n.network}-paused` : ''}`).join(' ')} rows=${s.balances.length}`;
  if (line !== last) console.log('[poc]', (last = line), `at=${Date.now()}`);
});

// For the e2e: the proof's progress, in steps of a tenth.
let lastProof = '';
spend.subscribe(() => {
  const p = spend.getState().proving;
  const line = p ? `proving ${p.network} ${Math.floor(p.progress * 10) * 10}%` : 'proving none';
  if (line !== lastProof) console.log('[poc]', (lastProof = line), `at=${Date.now()}`);
});

// For the e2e: each transaction's status.
const statuses = new Map<string, string>();
send.subscribe(() => {
  for (const t of send.getState().transactions) {
    if (statuses.get(t.hash) === t.status) continue;
    statuses.set(t.hash, t.status);
    console.log('[poc]', `tx ${t.hash} ${t.status}`);
  }
});

export type CoreState = {
  vault: VaultState;
  session: SessionState;
  accounts: AccountsState;
  sites: SitesState;
  siteRequests: SiteRequestsState;
  walletConnect: WalletConnectState | null;
  icons: IconsState;
  networks: NetworksState;
  walletName: WalletNameState;
  transport: TransportState;
  tokens: TokensState;
  balances: BalancesState;
  privateHistory: PrivateHistoryState;
  publicBalances: PublicBalancesState;
  tokenDiscovery: TokenDiscoveryState;
  send: SendState;
  spend: SpendState;
  draft: DraftState;
};
export type Action =
  | { type: 'create'; phrase: string; password: string }
  | { type: 'unlock'; password: string }
  | { type: 'quick-unlock' }
  | { type: 'quick-on'; password: string }
  | { type: 'quick-off' }
  /** The page's answer to a `PasskeyAsk`. `error`: the prompt failed for a reason other than a cancel. */
  | { type: 'passkey'; result: PasskeyResult; error?: string }
  /** The session closes the services. */
  | { type: 'lock' }
  | { type: 'new-account'; label: string }
  | { type: 'wallet-rename'; name: string }
  /** A sample site connects, as an injected provider's would. */
  | { type: 'site-connect'; url: string }
  /** The sample site asks something of its provider; the answer goes to the log. */
  | { type: 'site-ask'; url: string; method: string; params: unknown[] }
  | { type: 'site-answer'; id: string; yes: boolean }
  | { type: 'wc-pair'; uri: string }
  /** Adds Base Sepolia and makes it active. */
  | { type: 'network-add' }
  | { type: 'directory' }
  | { type: 'network-remove'; key: string }
  /** Adds the local anvil chain and makes it active. */
  | { type: 'network-add-local' }
  | { type: 'public-refresh' }
  | { type: 'private-refresh' }
  | { type: 'testnets'; on: boolean }
  | { type: 'rpc-mode'; mode: 'nox' | 'direct' }
  | { type: 'token-add'; chainId: number; address: string }
  | { type: 'token-remove'; chainId: number; address: string }
  | { type: 'send-preview'; draft: SendDraft }
  /** Make private: the next transaction of the shield (an approve first, for a token that needs it). */
  | { type: 'shield-preview'; draft: ShieldDraft }
  /** Make public or a private send. The confirm proves it first. */
  | { type: 'spend-preview'; draft: SpendDraft }
  /** A private swap of the native currency and USDC. The confirm proves it first. */
  | { type: 'swap-preview'; draft: SwapDraft }
  /** Sends the preview that the page shows: `id` is its number. */
  | { type: 'send-confirm'; id: number }
  /** The page changed what a preview depends on (the gas's route): the preview shown, and one on its way, go. */
  | { type: 'draft-clear' }
  /** Deletes the wallet from this device. */
  | { type: 'reset' };

/** Each UI page gets the whole state on connect and after each change, and sends actions. */
chrome.runtime.onConnect.addListener((port) => {
  // The extension's own pages only: a content script reaches `onConnect` too.
  if (port.name !== 'ender-poc' || !port.sender?.url?.startsWith(chrome.runtime.getURL(''))) return;
  const push = () =>
    port.postMessage({
      vault: vault.getState(),
      session: session.getState(),
      accounts: accounts.getState(),
      sites: sites.getState(),
      siteRequests: siteRequests.getState(),
      walletConnect: walletConnect?.getState() ?? null,
      icons: icons.getState(),
      networks: networks.getState(),
      walletName: walletName.getState(),
      transport: transport.getState(),
      tokens: tokens.getState(),
      balances: balances.getState(),
      privateHistory: privateHistory.getState(),
      publicBalances: publicBalances.getState(),
      tokenDiscovery: tokenDiscovery.getState(),
      send: send.getState(),
      spend: spend.getState(),
      draft,
    } satisfies CoreState);
  // This page's send form. A lock clears it, and moves `generation`: a preview or a send that ends
  // after the lock shows nothing. `requested`: only the newest preview shows.
  let draft = NO_DRAFT;
  let generation = 0;
  let requested = 0;
  const setDraft = (next: DraftState): void => {
    draft = next;
    push();
  };
  const offs = [balances, privateHistory, vault, session, accounts, sites, siteRequests, icons, ...(walletConnect ? [walletConnect] : []), networks, transport, walletName, tokens, tokenDiscovery, publicBalances, send, spend].map((s) => s.subscribe(push));
  offs.push(
    vault.subscribe(() => {
      if (vault.getState().status === 'unlocked') return;
      generation += 1;
      if (draft !== NO_DRAFT) setDraft(NO_DRAFT);
    }),
  );
  port.onDisconnect.addListener(() => {
    offs.forEach((off) => off());
    // A page that closes during its prompt: the same as a cancel.
    if (asker?.port === port) asker.answer?.(null);
  });
  port.onMessage.addListener((msg: Action) => {
    if (msg?.type === 'create') then('create', vault.create(msg.phrase, msg.password));
    else if (msg?.type === 'unlock') then('unlock', vault.unlock(msg.password));
    else if (msg?.type === 'quick-unlock') then('quick-unlock', fromPage(port, () => vault.quickUnlock()));
    else if (msg?.type === 'quick-on') {
      fromPage(port, () => vault.enableQuickUnlock(msg.password)).then(
        (on) => console.log('[poc]', on ? 'quick unlock on' : 'quick unlock on cancelled'),
        () => console.log('[poc]', `quick unlock on failed: ${vault.getState().error}`),
      );
    } else if (msg?.type === 'passkey') {
      if (asker?.port === port) asker.answer?.(msg.error ? new Error(msg.error) : msg.result);
    } else if (msg?.type === 'quick-off') vault.disableQuickUnlock().catch(() => {});
    else if (msg?.type === 'lock') vault.lock();
    else if (msg?.type === 'reset') {
      session.reset().then(
        () => console.log('[poc]', 'reset done'),
        (e) => console.log('[poc]', `reset failed: ${e instanceof Error ? e.message : String(e)}`),
      );
    } else if (msg?.type === 'network-add') logged('add', networks.add(BASE_SEPOLIA).then((n) => networks.select(n.key)));
    else if (msg?.type === 'directory') {
      // The chain directory, through the transport (Nox): its size, and Base Sepolia's RPCs that answer for it.
      const t = Date.now();
      fetchChainDirectory()
        .then(async (all) => {
          const hit = searchChainDirectory(all, '84532')[0];
          const ok = hit ? await verifyRpcs(hit.rpcs, hit.chainId) : { healthy: [], failures: [] };
          console.log('[poc]', `directory ${all.length} chains in ${Date.now() - t} ms; ${hit?.name ?? 'no 84532'}: ${ok.healthy.length} RPCs answer`);
        })
        .catch((e: unknown) => console.log('[poc]', `directory failed: ${e instanceof Error ? e.message : String(e)}`));
    }
    else if (msg?.type === 'network-remove') logged('remove', networks.remove(msg.key));
    else if (msg?.type === 'network-add-local') logged('add', networks.add(LOCAL_ANVIL).then((n) => networks.select(n.key)));
    else if (msg?.type === 'public-refresh') {
      publicBalances.refresh().catch(() => {});
      // And the new blocks' Transfer logs: tokens that came since the last scan.
      tokenDiscovery.scan().catch(() => {});
    }
    else if (msg?.type === 'private-refresh') balances.refresh().catch(() => {});
    else if (msg?.type === 'testnets') logged(msg.on ? 'testnets on' : 'testnets off', networks.setShowTestnets(msg.on));
    else if (msg?.type === 'rpc-mode') logged(`rpc mode ${msg.mode}`, transport.setMode(msg.mode));
    else if (msg?.type === 'token-add') {
      tokens.add(msg.chainId, msg.address).then(
        (t) => console.log('[poc]', `token added ${t.chainId} ${t.symbol} ${t.decimals}`),
        (e) => console.log('[poc]', `token add failed: ${message(e)}`),
      );
    } else if (msg?.type === 'token-remove') {
      tokens.remove(msg.chainId, msg.address).then(
        () => console.log('[poc]', `token removed ${msg.chainId} ${msg.address}`),
        (e) => console.log('[poc]', `token remove failed: ${message(e)}`),
      );
    }
    else if (msg?.type === 'send-preview' || msg?.type === 'shield-preview' || msg?.type === 'spend-preview' || msg?.type === 'swap-preview') {
      const mine = generation;
      const id = ++requested;
      setDraft(NO_DRAFT);
      const current = () => mine === generation && id === requested;
      (msg.type === 'send-preview'
        ? send.preview(msg.draft)
        : msg.type === 'shield-preview'
          ? shield.preview(msg.draft)
          : msg.type === 'swap-preview'
            ? spend.previewSwap(msg.draft)
            : spend.preview(msg.draft)
      ).then(
        (preview) => {
          console.log('[poc]', `preview ${preview.kind} ${preview.amount} ${preview.symbol} fee<=${preview.maxFee}`);
          if (current()) setDraft({ ...NO_DRAFT, id, preview });
        },
        (e) => {
          // A type error is a bug, not a refusal: its stack (the engine's, through the channel), for the e2e's log.
          console.log('[poc]', `preview failed: ${message(e)}${(e as { cause?: unknown }).cause instanceof Error ? ` · cause: ${String(((e as { cause: Error }).cause).stack).replace(/\s+/g, ' ').slice(0, 900)}` : ''}`);
          if (current()) setDraft({ ...NO_DRAFT, error: message(e) });
        },
      );
    } else if (msg?.type === 'draft-clear') {
      // A preview that comes after this is not shown (`requested` moves), and none can be confirmed.
      requested++;
      setDraft(NO_DRAFT);
    } else if (msg?.type === 'send-confirm') {
      // Only the preview that the page showed when the user confirmed.
      if (!draft.preview || msg.id !== draft.id) return void setDraft({ ...NO_DRAFT, error: 'That preview is gone. Preview the send again.' });
      const preview = draft.preview;
      const mine = generation;
      setDraft(NO_DRAFT);
      const t = Date.now();
      // A private spend is proved first, then sent as a payment is.
      (preview.kind === 'unshield' || preview.kind === 'transfer' || preview.kind === 'swap' ? spend.send(preview) : send.send(preview)).then(
        (hash) => {
          console.log('[poc]', `sent ${hash} after ${Date.now() - t}ms`);
          if (mine === generation) setDraft({ ...NO_DRAFT, hash });
        },
        (e) => {
          console.log('[poc]', `send failed: ${message(e)}`);
          if (mine === generation) setDraft({ ...NO_DRAFT, error: message(e) });
        },
      );
    }
    else if (msg?.type === 'site-ask') {
      siteRequests.request(msg.url, { method: msg.method, params: msg.params }, { verification: 'BROWSER' }).then(
        (r) => console.log('[poc]', `site-request ${msg.method} -> ${JSON.stringify(r)}`),
        (e) => console.log('[poc]', `site-request ${msg.method} failed ${(e as { code?: number }).code} ${e instanceof Error ? e.message : String(e)}`),
      );
    }
    else if (msg?.type === 'wc-pair') {
      if (!walletConnect) console.log('[poc]', 'wc-pair failed: no WC_PROJECT_ID in the build');
      else walletConnect.pair(msg.uri).then(() => console.log('[poc]', 'wc-pair ok'), (e) => console.log('[poc]', `wc-pair failed: ${e instanceof Error ? e.message : String(e)}`));
    }
    else if (msg?.type === 'site-answer') {
      if (msg.yes) void siteRequests.approve(msg.id).catch(() => {});
      else siteRequests.reject(msg.id);
    }
    else if (msg?.type === 'site-connect') {
      sites.connect(msg.url, { verification: 'BROWSER' }).then(
        (x) => console.log('[poc]', `site ${x.origin} ${x.address}`),
        (e) => console.log('[poc]', `site failed: ${e instanceof Error ? e.message : String(e)}`),
      );
    }
    else if (msg?.type === 'wallet-rename')
      walletName.rename(msg.name).then(
        () => console.log('[poc]', `wallet name ${walletName.getState().name}`),
        (e) => console.log('[poc]', `wallet rename failed: ${e instanceof Error ? e.message : String(e)}`),
      );
    else if (msg?.type === 'new-account') {
      accounts.create({ label: msg.label }).then(
        (a) => console.log('[poc]', `account ${a.index} ${a.address}`),
        (e) => console.log('[poc]', `account failed: ${e instanceof Error ? e.message : String(e)}`),
      );
    }
  });
  push();
});
