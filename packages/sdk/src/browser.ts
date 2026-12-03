import { hexlify, randomBytes } from 'ethers';

import type { SharedSql } from './db';
import type { Sql, Store } from './ports';
import type { WalletService } from './session';
import type { SiteRequestsService } from './site-requests';
import { siteKey } from './sites';

/**
 * The dapp browser's engine, for a host with a WebView: Ender's `src/lib/browser/` (`url.ts`,
 * `protocol.ts`, `provider-script.ts`, `history-repo.ts`), with the provider requests decided by
 * `siteRequests`. The WebView, its address bar and its screens are the host's.
 *
 * The host injects `providerScript` before the content loads, into the main frame only (a frame of
 * another origin must never get the wallet), sends each message of the page to `pageAnswer` with
 * the URL that the WebView reports (never one that the page says), and injects the script that it
 * gives back.
 */

// ---------------------------------------------------------------------------------------- URLs

/** Where text that is not an address goes: DuckDuckGo, which keeps no search history. */
const SEARCH = 'https://duckduckgo.com/?q=';

export type Destination = { kind: 'url'; url: string } | { kind: 'search'; url: string; query: string };

/** Whether text looks like a host. It errs to a search: a typo then costs a tap, not a visit to a squatted domain. */
const looksLikeHost = (text: string): boolean => {
  if (/\s/.test(text)) return false;
  const head = text.split('/')[0]!;
  if (!head.includes('.')) return false;
  return /^[a-z]{2,}$/i.test(head.split('.').pop() ?? '');
};

const search = (query: string): Destination => ({ kind: 'search', query, url: `${SEARCH}${encodeURIComponent(query)}` });

/** What the user typed, as a page to load: https only (`http:` becomes `https:`); another scheme is a search. */
export const resolveInput = (raw: string): Destination | null => {
  const text = raw.trim();
  if (!text) return null;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(text)?.[1]?.toLowerCase();
  if (scheme === 'https') return { kind: 'url', url: text };
  if (scheme === 'http') return { kind: 'url', url: text.replace(/^http:/i, 'https:') };
  if (scheme) return search(text);
  return looksLikeHost(text) ? { kind: 'url', url: `https://${text}` } : search(text);
};

/**
 * Whether the WebView may go to a URL: https only, for every navigation (what the user types, a
 * redirect, a page's own `location`). `http:` can be rewritten on the way; `file:`, `content:` and
 * `data:` reach the device; another scheme (`wc:`, `ethereum:`) gives control to another app.
 */
export const isNavigable = (url: string): boolean => {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
};

/** The host, for the address bar (`www.` kept: it is another origin). Empty when the URL does not parse. */
export const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
};

export type HostRisk = { level: 'plain' } | { level: 'confusable'; reason: string; host: string };

/** Alphabets whose letters look like Latin ones (Cyrillic, Greek, Armenian, Latin Extended-B). */
const CONFUSABLE = /[\u0400-\u04FF\u0370-\u03FF\u0530-\u058F\u0180-\u024F]/;

/**
 * Whether the host can be misread as another (a homograph, `apple.com` with a Cyrillic a (U+0430)). Not a
 * block: many real domains are not ASCII. The UI shows the punycode host with the warning.
 */
export const hostRisk = (url: string): HostRisk => {
  const host = hostOf(url);
  if (!host) return { level: 'plain' };
  const labels = host.split('.');
  if (labels.some((l) => CONFUSABLE.test(l) && /[a-z]/i.test(l)))
    return { level: 'confusable', reason: 'This address mixes alphabets, which is how a lookalike domain is built.', host };
  if (labels.some((l) => l.toLowerCase().startsWith('xn--')) || /[^\u0000-\u007F]/.test(host))
    return { level: 'confusable', reason: 'This address uses non-Latin characters that can imitate another site.', host };
  return { level: 'plain' };
};

// ------------------------------------------------------------------------------- The bridge

/** Marks a message of the page's provider. Anything else that the page posts is not ours. */
export const BRIDGE_TAG = 'ender:eip1193';

export type PageRequest = { id: string; method: string; params: unknown[] };

/**
 * A message of the page's provider, parsed and narrowed (the page wrote it), or null when it is not
 * one of ours. `token`: the one in the page's `providerScript`. On Android every frame can post to
 * the WebView, and the message has the main page's URL; a frame of another origin cannot read the
 * provider's token, so it cannot send a request in the page's name.
 */
export const parsePageMessage = (raw: string, token: string): PageRequest | null => {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const m = value as Record<string, unknown>;
  if (m.tag !== BRIDGE_TAG || !token || m.token !== token || typeof m.id !== 'string' || !m.id || m.id.length > 100 || typeof m.method !== 'string' || !m.method) return null;
  return { id: m.id, method: m.method, params: Array.isArray(m.params) ? m.params : [] };
};

/** JSON for a script: also `<`, `>`, `&` and the line separators escaped, so the text stays one expression. */
/** `<`, `>`, `&`, and U+2028 and U+2029 (line separators), from their codes. */
const UNSAFE = new RegExp(`[<>&${String.fromCharCode(0x2028, 0x2029)}]`, 'g');
const BACKSLASH = String.fromCharCode(92);
const js = (value: unknown): string =>
  JSON.stringify(value ?? null).replace(UNSAFE, (c) => `${BACKSLASH}u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

const call = (fn: string, ...args: unknown[]): string => `window.__enderBridge && window.__enderBridge.${fn}(${args.map(js).join(', ')}); true;`;

/** The script that answers one request of the page. */
export const resolveScript = (id: string, result: unknown): string => call('resolve', id, result);
/** The script that refuses one request of the page. */
export const rejectScript = (id: string, code: number, message: string, data?: unknown): string => call('reject', id, code, message, data);
/** The script that tells the page an EIP-1193 event: `chainChanged` (hex) or `accountsChanged` (an empty list is a disconnect). */
export const emitScript = (event: 'chainChanged' | 'accountsChanged', payload: unknown): string => call('emit', event, payload);

/**
 * The answer to one message of the page, as the script to inject, or null when the message is not
 * the provider's. `pageUrl`: the URL that the WebView reports for the main frame. A connect, a switch
 * and a revoke also tell the page the event that follows, as a wallet does.
 */
export const pageAnswer = async (requests: Pick<SiteRequestsService, 'request' | 'chainOf'>, pageUrl: string, raw: string, token: string): Promise<string | null> => {
  const m = parsePageMessage(raw, token);
  if (!m) return null;
  // Run only in a page of the origin that asked: the WebView may have gone to another site since.
  let origin: string;
  try {
    origin = new URL(pageUrl).origin;
  } catch {
    return null;
  }
  const only = (script: string) => `if (window.location.origin === ${js(origin)}) { ${script} } true;`;
  try {
    const result = await requests.request(pageUrl, { method: m.method, params: m.params }, { verification: 'BROWSER' });
    let then = '';
    if (m.method === 'eth_requestAccounts' && Array.isArray(result)) then = emitScript('accountsChanged', result);
    // A connect through permissions (EIP-2255) answers with the permissions: the accounts come after.
    if (m.method === 'wallet_requestPermissions') {
      const accounts = await requests.request(pageUrl, { method: 'eth_accounts' }).catch(() => null);
      if (Array.isArray(accounts)) then = emitScript('accountsChanged', accounts);
    }
    if (m.method === 'wallet_revokePermissions') then = emitScript('accountsChanged', []);
    if (m.method === 'wallet_switchEthereumChain' || m.method === 'wallet_addEthereumChain') {
      const chainId = requests.chainOf(pageUrl);
      if (chainId) then = emitScript('chainChanged', `0x${chainId.toString(16)}`);
    }
    return only(resolveScript(m.id, result) + then);
  } catch (e) {
    const err = e as { code?: unknown; message?: unknown; data?: unknown };
    return only(rejectScript(m.id, typeof err.code === 'number' ? err.code : -32603, String(err.message ?? e).slice(0, 300), err.data));
  }
};

/** Ender's mark, inline, so the page fetches nothing to draw it (EIP-6963's icon). */
const ICON =
  'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAzMiAzMiI+PHJlY3Qgd2lkdGg9IjMyIiBoZWlnaHQ9IjMyIiByeD0iOCIgZmlsbD0iIzBBMEEwQiIvPjxwYXRoIGQ9Ik0xMCAxMWgxMk0xMCAxNmg4TTEwIDIxaDEyIiBzdHJva2U9IiM3M0YwQzQiIHN0cm9rZS13aWR0aD0iMiIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIi8+PC9zdmc+';

/**
 * The EIP-1193 provider for the page. It runs in the site's own context, so it is a transport and
 * holds no secret: every decision is `siteRequests`'s, on the URL that the host reports. It is not
 * MetaMask (`isMetaMask: false`); dapps find it through EIP-6963, or through `window.ethereum` when
 * no other wallet took it first (EIP-6963 lets the user choose between wallets: a provider that
 * replaces another wallet's breaks that wallet on old dapps). `chainId` (hex) seeds the old
 * synchronous `chainId`. No account is seeded: a host can keep one script for each page that it
 * loads, so a seed for one site would show its address to the next one; a page gets its accounts
 * from `eth_accounts` or a connect. `token`: in the provider's closure, and in each message
 * (`parsePageMessage`).
 *
 * `post`: how a message leaves the page. `webview` (the default): React Native's WebView
 * (`window.ReactNativeWebView.postMessage`), and the host answers with the scripts of
 * `resolveScript`, `rejectScript` and `emitScript`. `window`: a browser extension, whose content
 * script shares the page's window but not its scripts. The page posts `{ ender: 'request', raw }` to
 * its own window, and the content script answers with `{ ender: 'answer', fn, args }` to the same
 * window: `fn` is `resolve`, `reject` or `emit` (the same arguments as the scripts), or `init`, which
 * sets the old `chainId` with no event. Only a message of the page's own window counts: a frame of
 * another origin can post to the page, but not as the page.
 */
export const providerScript = (init: { chainId: string; token: string; post?: 'webview' | 'window' }): string =>
  PROVIDER.replace('__POST__', () => js(init.post ?? 'webview'))
    .replace('__CHAIN_ID__', () => js(init.chainId))
    .replace('__TOKEN__', () => js(init.token))
    .replace('__ACCOUNTS__', () => '[]')
    .replace('__ICON__', () => js(ICON));

/**
 * `providerScript` for a WebView, with a new token (16 random bytes) and the network of the first
 * page's site (the old `chainId` field of the next sites can be its). Give the token to `pageAnswer`.
 */
export const providerScriptFor = async (requests: Pick<SiteRequestsService, 'request'>, pageUrl: string): Promise<{ script: string; token: string }> => {
  const chainId = await requests.request(pageUrl, { method: 'eth_chainId' }).catch(() => '0x1');
  const token = hexlify(randomBytes(16));
  return { script: providerScript({ chainId: String(chainId), token }), token };
};

const PROVIDER = `(function () {
  if (window.__enderBridge) return;
  var pending = {};
  var listeners = {};
  var token = __TOKEN__;
  var post = __POST__;
  var state = { chainId: __CHAIN_ID__, accounts: __ACCOUNTS__ };
  function nextId() { return 'r' + Math.random().toString(36).slice(2) + Date.now().toString(36); }
  function fire(event, payload) {
    (listeners[event] || []).slice().forEach(function (h) { try { h(payload); } catch (e) {} });
  }
  function setChain(chainId) { state.chainId = chainId; provider.chainId = chainId; provider.networkVersion = String(parseInt(chainId, 16)); }
  var bridge = window.__enderBridge = {
    resolve: function (id, result) { var p = pending[id]; if (!p) return; delete pending[id]; p.resolve(result); },
    reject: function (id, code, message, data) {
      var p = pending[id]; if (!p) return; delete pending[id];
      var error = new Error(message); error.code = code; if (data !== null && data !== undefined) error.data = data;
      p.reject(error);
    },
    emit: function (event, payload) {
      if (event === 'chainChanged') setChain(payload);
      if (event === 'accountsChanged') { state.accounts = payload || []; provider.selectedAddress = state.accounts[0] || null; }
      fire(event, payload);
    }
  };
  function send(method, params) {
    return new Promise(function (resolve, reject) {
      var id = nextId();
      pending[id] = { resolve: resolve, reject: reject };
      try {
        var raw = JSON.stringify({ tag: 'ender:eip1193', token: token, id: id, method: method, params: params || [] });
        if (post === 'window') window.postMessage({ ender: 'request', raw: raw }, window.location.origin);
        else window.ReactNativeWebView.postMessage(raw);
      } catch (e) { delete pending[id]; reject(e); }
    });
  }
  var provider = {
    isEnder: true,
    isMetaMask: false,
    chainId: state.chainId,
    networkVersion: String(parseInt(state.chainId, 16)),
    selectedAddress: state.accounts[0] || null,
    isConnected: function () { return true; },
    request: function (args) {
      if (!args || typeof args.method !== 'string') { var bad = new Error('Invalid request'); bad.code = -32602; return Promise.reject(bad); }
      return send(args.method, args.params);
    },
    on: function (event, handler) {
      if (typeof handler !== 'function') return provider;
      (listeners[event] = listeners[event] || []).push(handler);
      return provider;
    },
    once: function (event, handler) {
      var wrapped = function (payload) { provider.removeListener(event, wrapped); handler(payload); };
      return provider.on(event, wrapped);
    },
    removeListener: function (event, handler) {
      if (listeners[event]) listeners[event] = listeners[event].filter(function (h) { return h !== handler; });
      return provider;
    },
    removeAllListeners: function (event) { if (event) delete listeners[event]; else listeners = {}; return provider; },
    enable: function () { return send('eth_requestAccounts', []); },
    send: function (methodOrPayload, paramsOrCallback) {
      if (typeof methodOrPayload === 'string') return send(methodOrPayload, paramsOrCallback || []);
      var payload = methodOrPayload || {};
      if (typeof paramsOrCallback === 'function') return provider.sendAsync(payload, paramsOrCallback);
      if (payload.method === 'eth_accounts') return { id: payload.id, jsonrpc: '2.0', result: state.accounts };
      if (payload.method === 'eth_chainId') return { id: payload.id, jsonrpc: '2.0', result: state.chainId };
      throw new Error('Synchronous requests are not supported: ' + payload.method);
    },
    sendAsync: function (payload, callback) {
      if (typeof callback !== 'function') return;
      send(payload.method, payload.params).then(
        function (result) { callback(null, { id: payload.id, jsonrpc: '2.0', result: result }); },
        function (error) { callback(error, null); }
      );
    }
  };
  provider.addListener = provider.on;
  provider.off = provider.removeListener;
  if (post === 'window') {
    window.addEventListener('message', function (e) {
      var d = e.data;
      if (e.source !== window || !d || d.ender !== 'answer' || !Array.isArray(d.args)) return;
      if (d.fn === 'init') setChain(d.args[0]);
      else if (d.fn === 'resolve' || d.fn === 'reject' || d.fn === 'emit') bridge[d.fn].apply(null, d.args);
    });
  }
  if (!window.ethereum) {
    try { Object.defineProperty(window, 'ethereum', { value: provider, writable: true, configurable: true }); } catch (e) { window.ethereum = provider; }
  }
  var info = {
    uuid: (window.crypto && window.crypto.randomUUID) ? window.crypto.randomUUID() : 'ender-' + nextId(),
    name: 'Ender',
    icon: __ICON__,
    rdns: 'money.ender.wallet'
  };
  function announce() {
    window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info: info, provider: provider }) }));
  }
  window.addEventListener('eip6963:requestProvider', announce);
  announce();
  window.dispatchEvent(new Event('ethereum#initialized'));
})();
true;`;

// ------------------------------------------------------------------- History and bookmarks

export type HistoryEntry = { id: number; origin: string; url: string; title: string | null; visitedAt: number };
export type Bookmark = { url: string; origin: string; title: string | null; createdAt: number; position: number };

export type BrowserState = {
  phase: 'locked' | 'opening' | 'ready' | 'error';
  /** Newest first, the last `HISTORY_SHOWN`. */
  history: HistoryEntry[];
  /** In the user's order. */
  bookmarks: Bookmark[];
  error: string | null;
};

export type BrowserService = Store<BrowserState> &
  WalletService & {
    /** A page that loaded. A visit of the same URL within a minute updates the last row. */
    visit(url: string, title: string | null): Promise<void>;
    forget(id: number): Promise<void>;
    /** All the history, or a site's (`siteKey`). */
    clear(origin?: string): Promise<void>;
    bookmark(url: string, title: string | null): Promise<void>;
    unbookmark(url: string): Promise<void>;
    /** The bookmarks in this order (the URLs). */
    reorder(urls: readonly string[]): Promise<void>;
  };

/** Rows kept; the oldest go, a few at a time. */
const HISTORY_LIMIT = 2_000;
const HISTORY_SHOWN = 200;
const REVISIT_MS = 60_000;

/**
 * The history and the bookmarks, in the wallet database (a list of the sites someone opens says what
 * they hold, so it needs the phrase, and a reset destroys it). A page is kept by its site's key
 * (`siteKey`); a URL with none (not https) is not kept.
 */
export const createBrowser = (): BrowserService => {
  let state: BrowserState = { phase: 'locked', history: [], bookmarks: [], error: null };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<BrowserState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };
  let db: SharedSql | null = null;
  let writes = 0;

  type HistoryRow = { id: number; origin: string; url: string; title: string | null; visited_at: number };
  type BookmarkRow = { url: string; origin: string; title: string | null; created_at: number; position: number };

  const load = async (d: SharedSql): Promise<void> => {
    const [h, b] = await Promise.all([
      d.all<HistoryRow>(`SELECT id, origin, url, title, visited_at FROM browser_history ORDER BY visited_at DESC, id DESC LIMIT ?`, [HISTORY_SHOWN]),
      d.all<BookmarkRow>(`SELECT url, origin, title, created_at, position FROM browser_bookmarks ORDER BY position ASC, created_at ASC`),
    ]);
    if (db !== d) return;
    set({
      phase: 'ready',
      history: h.map((r) => ({ id: r.id, origin: r.origin, url: r.url, title: r.title, visitedAt: r.visited_at })),
      bookmarks: b.map((r) => ({ url: r.url, origin: r.origin, title: r.title, createdAt: r.created_at, position: r.position })),
    });
  };
  /** Changes that were accepted and have not ended: a lock waits for them, before the database closes. */
  const writing = new Set<Promise<unknown>>();
  /**
   * A change, in one transaction (`SharedSql` runs it alone: two visits or two bookmarks at once
   * cannot both read the same row or position), then the lists again.
   */
  const change = (job: (tx: Sql) => Promise<void>): Promise<void> => {
    const d = db;
    if (!d || state.phase !== 'ready') return Promise.reject(new Error('Unlock the wallet first.'));
    const done = d.transaction(job).then(() => load(d));
    writing.add(done);
    void done.catch(() => {}).finally(() => writing.delete(done));
    return done;
  };

  return {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open: async (d) => {
      db = d;
      set({ phase: 'opening', history: [], bookmarks: [], error: null });
      try {
        await load(d);
      } catch (e) {
        if (db === d) set({ phase: 'error', error: `The browser history did not open: ${e instanceof Error ? e.message : String(e)}` });
      }
    },
    close: async () => {
      db = null;
      set({ phase: 'locked', history: [], bookmarks: [], error: null });
      await Promise.allSettled([...writing]);
    },
    visit: async (url, title) => {
      const origin = isNavigable(url) ? siteKey(url) : null;
      if (!origin) return;
      await change(async (d) => {
        const now = Date.now();
        const [recent] = await d.all<{ id: number }>(`SELECT id FROM browser_history WHERE url = ? AND visited_at > ? ORDER BY visited_at DESC LIMIT 1`, [url, now - REVISIT_MS]);
        if (recent) {
          await d.run(`UPDATE browser_history SET visited_at = ?, title = COALESCE(?, title) WHERE id = ?`, [now, title, recent.id]);
          return;
        }
        await d.run(`INSERT INTO browser_history (origin, url, title, visited_at) VALUES (?, ?, ?, ?)`, [origin, url, title, now]);
        // ponytail: trims every 50 new rows; a count per write if the table must never pass the limit.
        if (++writes % 50 === 0) await d.run(`DELETE FROM browser_history WHERE id NOT IN (SELECT id FROM browser_history ORDER BY visited_at DESC LIMIT ?)`, [HISTORY_LIMIT]);
      });
    },
    forget: (id) => change((d) => d.run(`DELETE FROM browser_history WHERE id = ?`, [id])),
    clear: (origin) => change((d) => (origin ? d.run(`DELETE FROM browser_history WHERE origin = ?`, [origin]) : d.run(`DELETE FROM browser_history`))),
    bookmark: async (url, title) => {
      const origin = isNavigable(url) ? siteKey(url) : null;
      if (!origin) throw new Error('Only an https page can be a bookmark.');
      await change(async (d) => {
        const [row] = await d.all<{ next: number | null }>(`SELECT MAX(position) + 1 AS next FROM browser_bookmarks`);
        await d.run(
          `INSERT INTO browser_bookmarks (url, origin, title, created_at, position) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(url) DO UPDATE SET title = COALESCE(excluded.title, title)`,
          [url, origin, title, Date.now(), row?.next ?? 0],
        );
      });
    },
    unbookmark: (url) => change((d) => d.run(`DELETE FROM browser_bookmarks WHERE url = ?`, [url])),
    reorder: (urls) =>
      change(async (d) => {
        for (const [i, url] of urls.entries()) await d.run(`UPDATE browser_bookmarks SET position = ? WHERE url = ?`, [i, url]);
      }),
  };
};
