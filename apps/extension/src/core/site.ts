/**
 * The sites' way into the core: the provider requests of the pages of the web, and the questions
 * that wait for the user.
 *
 *   the page's provider (inpage.js, the page's world)
 *     ⇅ the page's own window (postMessage)
 *   the content script (content.ts, main frame only)
 *     ⇅ the port `ender-site`: Chrome names its sender
 *   this file, in the core: one request at a time to the SDK's `siteRequests`, for the sender's site
 *
 * A site never reaches the registry of the wallet's own pages (`../link.ts`): its port can only make
 * provider requests. The questions wait in the SDK; a wallet page answers them by their IDs.
 */
import { ProviderError, parsePageMessage, siteKey, type PageRequest, type SiteRequestsService, type SiteRequest as SdkRequest, type SiteRequestsState, type SitesService, type Store, type VaultState } from '@ender/sdk';

import { MAX_ICON_URL, MAX_MESSAGE, PAGE_TOKEN, SITE_PORT, type Port, type ToSite } from '../link';

/**
 * The most questions of one site at once: the ones that wait, a connect that waits for an unlock,
 * and a transaction that the SDK still prices before its question shows. A page can ask with no click.
 */
export const MAX_WAITING = 3;
/** The most requests of one page that run at once: a read goes to the wallet's own RPCs. */
export const MAX_RUNNING = 32;
/**
 * A question that came this short a time before its surface closed was not seen: it is not refused,
 * and the request window opens for it. A transaction's question comes when its pricing ends: the
 * time counts from then, when it shows.
 */
const UNSEEN_MS = 500;
/** A request window that the core asked for and that has not connected yet: no second one in this time. */
const OPENING_MS = 10_000;

const CONNECTS = new Set(['eth_requestAccounts', 'wallet_requestPermissions']);
/** The requests that ask the user, after a connect: a signature, a transaction and a batch of calls. */
const ASKS = new Set(['personal_sign', 'eth_signTypedData_v4', 'eth_sendTransaction', 'wallet_sendCalls']);

/**
 * The URL of the site that a port is from, or null: the main frame of a tab, in an https page (http
 * only on this computer: a page that the user runs). Chrome gives the sender: the page cannot change
 * it. The manifest gives the content script to the same pages only.
 */
export const siteOf = (sender: chrome.runtime.MessageSender | undefined, extensionId: string): string | null => {
  if (!sender || sender.id !== extensionId || sender.frameId !== 0 || !sender.tab || !sender.url) return null;
  let url: URL;
  try {
    url = new URL(sender.url);
  } catch {
    return null;
  }
  const local = url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
  if (url.protocol !== 'https:' && !local) return null;
  return siteKey(sender.url) ? sender.url : null;
};

/**
 * The URL of a page's icon that the wallet can read: an https URL, or a `data:` image. Null: another
 * one, or one too long for the SDK to keep whole. It is the page's choice: no page of the wallet
 * gets it, and only the SDK's `icons` reads it, through Nox.
 */
const iconUrl = (icon: unknown): string | null => (typeof icon === 'string' && icon.length <= MAX_ICON_URL && /^(https:\/\/|data:image\/)/i.test(icon) ? icon : null);

/** A page's message, narrowed: the provider's request (`parsePageMessage`), the page's title and the URL of its icon. Null: not one. */
export const narrow = (message: unknown): { request: PageRequest; name: string | null; icon: string | null } | null => {
  if (!message || typeof message !== 'object') return null;
  const { raw, name, icon } = message as Record<string, unknown>;
  if (typeof raw !== 'string' || raw.length > MAX_MESSAGE) return null;
  const request = parsePageMessage(raw, PAGE_TOKEN);
  if (!request || request.method.length > 100) return null;
  return { request, name: typeof name === 'string' && name.trim() ? name.trim().slice(0, 100) : null, icon: iconUrl(icon) };
};

/**
 * The limit on the questions of each site. It counts, by site key, the requests that can ask and
 * have not ended: a question that waits, a transaction that the SDK prices before its question shows
 * (an RPC call: it is not in the list yet), and a connect that waits for an unlock. The list alone
 * would let a page start many transactions at once, each priced before the list has it.
 */
export const questionLimit = () => {
  const asking = new Map<string, number>();
  return {
    /** One more request of the site, from now to its end (`give`). False: the site has the most already. */
    take: (key: string): boolean => {
      const now = asking.get(key) ?? 0;
      if (now >= MAX_WAITING) return false;
      asking.set(key, now + 1);
      return true;
    },
    give: (key: string): void => {
      const left = (asking.get(key) ?? 1) - 1;
      if (left > 0) asking.set(key, left);
      else asking.delete(key);
    },
  };
};

/**
 * The questions as a wallet page gets them: a transaction's preview can quote an RPC's error, and
 * an RPC's error can quote its URL, with its key. A connect goes without the URL of the site's icon:
 * the URL is the site's choice, and a page must never load it.
 */
export const hideQuestions = (q: SiteQuestions, hideKeys: (text: string) => string): SiteQuestions => {
  const hidden = JSON.parse(hideKeys(JSON.stringify(q))) as SiteQuestions;
  // `failed` has only transactions: no icon.
  return { ...hidden, requests: hidden.requests.map((r) => (r.kind === 'connect' ? { ...r, iconUri: null } : r)) };
};

/** An error's own words: ethers puts its whole request after them, as ` (key=value, …)`, with the signed transaction. */
export const words = (text: string): string => text.replace(/ \(\w+=[\s\S]*$/, '');

/**
 * The host of an RPC's URL: what a page may know of it. A key is in the path or the query most of
 * the time. A text that is no URL gives no host.
 */
export const hostOf = (url: string): string => {
  try {
    return new URL(url).host || 'that URL';
  } catch {
    return 'that URL';
  }
};

/** `hideKeys` for these URLs: each one is named by its host only. The longest first: a URL can start with another one. */
export const keyHider = (urls: readonly string[]) => {
  const all = [...new Set(urls.filter(Boolean))].sort((a, b) => b.length - a.length);
  return (text: string): string => all.reduce((t, url) => t.split(url).join(hostOf(url)), text);
};

/**
 * The error of a network's add, for the page that sent the draft: the SDK quotes the URLs that it
 * refused, and the page does not get a URL back. Each one of the draft's URLs is its host, also as
 * the user typed it (the SDK trims it, and an explorer's last slash), and ethers' detail block goes.
 */
export const draftError = (e: unknown, urls: readonly unknown[]): Error => {
  const text = (e instanceof Error ? e.message : String(e)).replace(/ \(\w+=[\s\S]*$/, '');
  return new Error(keyHider(urls.filter((u): u is string => typeof u === 'string').flatMap((u) => [u, u.trim(), u.trim().replace(/\/+$/, '')]))(text));
};

/** The wallet's pages that show a site's questions. */
export type Surface = 'panel' | 'window';
/** The surface of a wallet page, by its URL. */
export const surfaceOf = (url: string | undefined): Surface | null => {
  const path = url ? new URL(url).pathname : '';
  return path === '/sidepanel.html' ? 'panel' : path === '/request.html' ? 'window' : null;
};
/**
 * Where a question shows: in an open side panel, else in the request window, which opens when none
 * is open. Chrome opens the side panel only after a click of the user, so a site cannot open it.
 */
export const showIn = (open: Iterable<Surface>): Surface | 'open-window' => {
  const all = [...open];
  return all.includes('panel') ? 'panel' : all.includes('window') ? 'window' : 'open-window';
};

/** The core asks the service worker for the request window (the core has no `chrome.windows`). */
export type OpenRequestWindow = { type: 'open-request-window' };

/**
 * The questions as a wallet page gets them: the SDK's, the sites whose connect waits for an unlock,
 * and the approved transactions that were not sent, each with the reason, until the user closes it. They are the
 * core's: the page that approved one can close before the network's answer.
 */
export type SiteQuestions = SiteRequestsState & { held: string[]; failed: { request: SdkRequest; error: string }[] };

type Page = { port: chrome.runtime.Port; url: string; key: string; ends: AbortController; running: number; accounts: string; chain: number | null };
type Held = { at: number; go: () => void; fail: (e: ProviderError) => void };

/**
 * Serves the sites' ports, and gives the store of the questions for the registry. `surface` tells it
 * of each wallet page's port: the side panel or the request window that shows the questions.
 */
export const serveSites = ({
  siteRequests,
  sites,
  vault,
  networks,
  hideKeys,
}: {
  siteRequests: SiteRequestsService;
  sites: SitesService;
  vault: Store<VaultState>;
  networks: Store<unknown>;
  hideKeys: (text: string) => string;
}) => {
  const pages = new Set<Page>();
  const surfaces = new Map<Port, Surface>();
  /** By site key: a connect that waits for an unlock. Its question comes after the unlock. */
  const held = new Map<string, Held>();
  /** By site key: the connect that runs. A second one of the same site waits for its answer. */
  const connecting = new Map<string, Promise<unknown>>();
  const limit = questionLimit();
  /** When each question came, by its ID. */
  const arrived = new Map<string, number>();
  let asked = 0;

  let failed: SiteQuestions['failed'] = [];
  /** Moves at each lock: a refusal from before it is not for the next unlock. */
  let locks = 0;

  /** Of `held` and `failed`. */
  const ownListeners = new Set<() => void>();
  const changed = (): void => {
    for (const l of ownListeners) l();
  };
  const questions: Store<SiteQuestions> = {
    getState: () => ({ ...siteRequests.getState(), held: [...held.keys()], failed }),
    subscribe: (l) => {
      const off = siteRequests.subscribe(l);
      ownListeners.add(l);
      return () => {
        off();
        ownListeners.delete(l);
      };
    },
  };

  const open = (): boolean => siteRequests.getState().phase === 'ready' && sites.getState().phase === 'ready';
  /** A site gets its own address only, and none while the wallet is locked: the same as `eth_accounts`. */
  const accountsOf = (key: string): string[] => {
    const site = open() ? sites.getState().sites.find((s) => s.origin === key && s.connected) : undefined;
    return site ? [site.address] : [];
  };
  const post = (page: Page, message: ToSite): void => {
    try {
      page.port.postMessage(message);
    } catch {
      // The page left.
    }
  };
  /** Tells a page what changed: its accounts (a connect, a disconnect, a lock), its network. */
  const sync = (page: Page): void => {
    const accounts = accountsOf(page.key);
    if (JSON.stringify(accounts) !== page.accounts) {
      page.accounts = JSON.stringify(accounts);
      post(page, { event: 'accountsChanged', payload: accounts });
    }
    const chain = siteRequests.chainOf(page.url);
    if (chain !== page.chain) {
      page.chain = chain;
      if (chain !== null) post(page, { event: 'chainChanged', payload: `0x${chain.toString(16)}` });
    }
  };
  const syncAll = (): void => pages.forEach(sync);

  /** Shows the questions: an open side panel shows them; else the request window opens, or comes to the front. */
  const show = (): void => {
    const where = showIn(surfaces.values());
    if (where === 'panel') return;
    if (where === 'open-window') {
      if (Date.now() - asked < OPENING_MS) return;
      asked = Date.now();
    }
    if (!__WEB__) void chrome.runtime.sendMessage({ type: 'open-request-window' } satisfies OpenRequestWindow).catch(() => {});
  };

  let count = 0;
  siteRequests.subscribe(() => {
    // A lock: the next unlock can be of another wallet.
    if (siteRequests.getState().phase === 'locked') {
      failed = [];
      locks += 1;
    }
    const now = siteRequests.getState().requests;
    for (const r of now) if (!arrived.has(r.id)) arrived.set(r.id, Date.now());
    for (const id of arrived.keys()) if (!now.some((r) => r.id === id)) arrived.delete(id);
    if (now.length > count) show();
    count = now.length;
  });

  /** After an unlock, each held connect asks the SDK: its question is in the list before the site leaves `held`. */
  const release = (): void => {
    if (!held.size || !open()) return;
    for (const [key, h] of held) {
      held.delete(key);
      h.go();
    }
    changed();
  };
  for (const store of [siteRequests, sites, networks] as Store<unknown>[]) store.subscribe(() => (release(), syncAll()));

  /**
   * The last surface closed: the questions that it showed are refused (4001), as the user's no. A
   * site would else wait with no screen, as the window does not open again for an old question.
   */
  const closed = (): void => {
    if (surfaces.size) return;
    const now = Date.now();
    let unseen = false;
    for (const r of siteRequests.getState().requests) {
      if (now - (arrived.get(r.id) ?? 0) < UNSEEN_MS) unseen = true;
      else siteRequests.reject(r.id);
    }
    for (const [key, h] of held) {
      if (now - h.at < UNSEEN_MS) unseen = true;
      else {
        held.delete(key);
        h.fail(new ProviderError(4001, 'The user closed Ender.'));
      }
    }
    changed();
    if (unseen) show();
  };

  const request = async (page: Page, call: PageRequest, name: string | null, icon: string | null): Promise<unknown> => {
    const { method } = call;
    // The SDK keeps the name and the icon's URL at a connect.
    const meta = { name, iconUri: icon, verification: 'BROWSER' as const, signal: page.ends.signal };
    const run = () => siteRequests.request(page.url, { method, params: call.params }, meta);
    if (!CONNECTS.has(method) && !ASKS.has(method)) return run();
    const connect = CONNECTS.has(method);
    if (connect) {
      if (vault.getState().status === 'none') throw new ProviderError(4100, 'Ender has no wallet yet. Open Ender from the toolbar to set it up.');
      // A second connect of the site gets the first one's answer.
      const first = connecting.get(page.key);
      if (first) {
        await first.catch((e: unknown) => {
          if ((e as { code?: unknown })?.code === 4001) throw e;
        });
        return request(page, call, name, icon);
      }
      if (accountsOf(page.key).length) return run();
    }
    // Counted from now to its end: a transaction is priced before its question shows.
    if (!limit.take(page.key)) throw new ProviderError(-32002, 'Ender has questions of this site that wait. Answer them first.');
    const done = (): void => limit.give(page.key);
    if (!connect) return run().finally(done);
    // Locked: the connect waits for the unlock, and the request window shows the lock screen.
    const connected: Promise<unknown> = open()
      ? run()
      : new Promise((resolve, reject) => {
          held.set(page.key, { at: Date.now(), go: () => void run().then(resolve, reject), fail: reject });
          page.ends.signal.addEventListener('abort', () => {
            if (held.get(page.key)?.fail !== reject) return;
            held.delete(page.key);
            changed();
            reject(new ProviderError(-32603, 'The request expired.'));
          });
          changed();
          show();
        });
    connecting.set(page.key, connected);
    void connected
      .catch(() => {})
      .finally(() => {
        done();
        if (connecting.get(page.key) === connected) connecting.delete(page.key);
      });
    return connected;
  };

  // The web build has no way in for a site: a page of the web cannot reach another site's page.
  if (!__WEB__) chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== SITE_PORT) return;
    const url = siteOf(port.sender, chrome.runtime.id);
    const key = siteKey(url);
    if (!url || !key) return port.disconnect();
    const page: Page = { port, url, key, ends: new AbortController(), running: 0, accounts: '[]', chain: siteRequests.chainOf(url) };
    pages.add(page);
    // A closed tab, or a page that went to another site: its questions go, and nothing more goes to it.
    port.onDisconnect.addListener(() => {
      pages.delete(page);
      page.ends.abort();
    });
    if (page.chain !== null) post(page, { init: `0x${page.chain.toString(16)}` });
    sync(page);
    port.onMessage.addListener((message: unknown) => {
      const m = narrow(message);
      if (!m) return;
      const { id } = m.request;
      if (page.running >= MAX_RUNNING) return post(page, { id, error: { code: -32005, message: 'Too many requests at once.' } });
      page.running++;
      request(page, m.request, m.name, m.icon)
        .then(
          (result) => post(page, { id, result }),
          (e: unknown) => {
            const err = e as { code?: unknown; message?: unknown; data?: unknown };
            // An RPC's error can quote its URL, with its key.
            const data = err.data === undefined ? undefined : (JSON.parse(hideKeys(JSON.stringify(err.data))) as unknown);
            post(page, { id, error: { code: typeof err.code === 'number' ? err.code : -32603, message: hideKeys(String(err.message ?? e)).slice(0, 300), data } });
          },
        )
        .finally(() => {
          page.running--;
          // A switch of the network changes no store.
          syncAll();
        });
    });
  });

  return {
    questions,
    /**
     * The user's yes. It gives the error that the site got, or null. A lock is not news, and the
     * next unlock can be of another wallet.
     */
    approve: async (id: string): Promise<ProviderError | null> => {
      const request = siteRequests.getState().requests.find((r) => r.id === id);
      const mine = locks;
      const error = await siteRequests.approve(id);
      // "Lock when it ends" locks before this goes on.
      if (!error || error.code === 4100 || mine !== locks) return null;
      if (request?.kind === 'transaction' || request?.kind === 'calls') {
        failed = [...failed, { request, error: words(error.message) }];
        changed();
      }
      return error;
    },
    /** The user closed a transaction that was not sent. */
    dismiss: (id: string): void => {
      failed = failed.filter((f) => f.request.id !== id);
      changed();
    },
    /** A wallet page's port: a side panel or a request window shows the questions while it is open. */
    surface: (port: Port): void => {
      // A Chrome port names its page. The web build's page is not a surface: it has no site to answer.
      const kind = surfaceOf((port as { sender?: chrome.runtime.MessageSender }).sender?.url);
      if (!kind) return;
      surfaces.set(port, kind);
      if (kind === 'window') asked = 0;
      port.onDisconnect.addListener(() => {
        surfaces.delete(port);
        closed();
      });
    },
  };
};
