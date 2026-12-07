/**
 * The content script of a site's page: the bridge between the page's provider (`inpage.js`, in the
 * page's own scripts' world) and the core. It runs in the main frame only, and has no wallet state:
 * it carries each request of the page to the core, and each answer and event back.
 *
 * It connects at the page's first request, not at its load: most pages never ask. Chrome names this
 * frame as the port's sender, and the core trusts that, not what the page says.
 */
import { MAX_ICON_URL, MAX_MESSAGE, SITE_PORT, type FromSite, type ToSite } from './link';

/**
 * The URL of the page's icon, as the page names it (its first `<link rel="icon">`), else the site's
 * `/favicon.ico`, as a browser takes it. It is the site's own words, as the title. Nothing loads it
 * here: the core reads it through Nox. A longer URL (a large `data:` image) is not sent, as each
 * request would carry it.
 */
const iconOf = (): string | null => {
  const href = document.querySelector<HTMLLinkElement>('link[rel~="icon" i]')?.href || `${location.origin}/favicon.ico`;
  return href.length <= MAX_ICON_URL ? href : null;
};

/** To the page's provider, on the page's own window. */
const toPage = (fn: 'resolve' | 'reject' | 'emit' | 'init', args: unknown[]): void => window.postMessage({ ender: 'answer', fn, args }, location.origin);

let port: Promise<chrome.runtime.Port> | null = null;
/** The requests that the present port carries, so that a closed port does not leave the page waiting. */
const waiting = new Set<string>();

const portOf = (): Promise<chrome.runtime.Port> =>
  (port ??= (async () => {
    // Chrome can close the core (the offscreen document): the service worker opens it again.
    await chrome.runtime.sendMessage('ensure-core').catch(() => {});
    const own = chrome.runtime.connect({ name: SITE_PORT });
    own.onMessage.addListener((m: ToSite) => {
      if ('init' in m) toPage('init', [m.init]);
      else if ('event' in m) toPage('emit', [m.event, m.payload]);
      else if (!waiting.delete(m.id)) return;
      else if ('error' in m) toPage('reject', [m.id, m.error.code, m.error.message, m.error.data]);
      else toPage('resolve', [m.id, m.result]);
    });
    own.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      port = null;
      // EIP-1193's 4900: the provider is not connected. The next request connects again.
      for (const id of waiting) toPage('reject', [id, 4900, 'The connection to Ender closed. Try again.']);
      waiting.clear();
    });
    return own;
  })());

window.addEventListener('message', (e: MessageEvent) => {
  // The page's own window only: a frame of another origin can post here too.
  if (e.source !== window || e.data?.ender !== 'request' || typeof e.data.raw !== 'string') return;
  const raw: string = e.data.raw;
  let id: unknown;
  try {
    id = (JSON.parse(raw) as { id?: unknown })?.id;
  } catch {
    return;
  }
  if (typeof id !== 'string') return;
  if (raw.length > MAX_MESSAGE) return toPage('reject', [id, -32602, 'The request is too large.']);
  waiting.add(id);
  const failed = (): void => {
    if (waiting.delete(id)) toPage('reject', [id, 4900, 'Ender is not there. Try again.']);
  };
  void portOf().then((own) => {
    try {
      own.postMessage({ raw, name: document.title, icon: iconOf() } satisfies FromSite);
    } catch {
      // The port closed before this request.
      failed();
    }
  }, failed);
});
