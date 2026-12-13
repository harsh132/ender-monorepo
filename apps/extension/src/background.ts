// The service worker stops when idle, so it holds nothing. The toolbar icon opens the side panel or
// the pop-up: the user's choice (`opens.ts`). It keeps the core (the offscreen document: the SDK and
// the engine) open, and opens the request window for the core, which has no `chrome.windows`.
import type { OpenRequestWindow } from './core/site';
import { applyOpens, watchOpens } from './opens';

// Only the wallet's own pages get the extension's storage: a content script runs in a site's process,
// and Chrome gives it this storage unless told. A failure is logged: the storage has only that choice.
chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch((e: unknown) => console.error('The storage is not limited to the wallet pages:', e));
// At each start of this worker, and at each change of the choice. The browser's start starts the worker for it.
watchOpens((opens) => void applyOpens(opens).catch(() => {}));
chrome.runtime.onStartup.addListener(() => {});

/**
 * The request's own window: one only. An open one comes to the front. Chrome's list of the
 * extension's pages finds it, also after this worker stopped and started again.
 */
let opening: Promise<void> | null = null;
const openRequestWindow = (search = ''): Promise<void> =>
  (opening ??= (async () => {
    const [open] = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.TAB], documentUrls: [chrome.runtime.getURL(`request.html${search}`)] });
    if (open) {
      if (open.windowId >= 0) await chrome.windows.update(open.windowId, { focused: true });
      return;
    }
    await chrome.windows.create({ url: `request.html${search}`, type: 'popup', width: 380, height: 600 });
  })().finally(() => (opening = null)));

/** A page asks for a sample request from a site, a few seconds later (the mock's developer setting). */
export type MockRequest = { type: 'mock-request'; kind: 'connect' | 'sign' | 'transaction' | 'calls' };
/** To an open side panel: the request is here. */
export type MockRequestArrived = { type: 'mock-request-arrived'; kind: MockRequest['kind'] };

if (__MOCK__) {
  const WAIT = 5000;
  /**
   * Where a request shows. With the side panel or the toolbar icon's pop-up open, in it. Chrome opens
   * them only after a user action, so with both closed the request gets a small window of its own.
   *
   * The mock's stand-in for the core. In the real build, the core makes the same choice
   * (`core/site.ts`), by the side panel's port: a side panel in a tab (the checks) counts too.
   */
  chrome.runtime.onMessage.addListener((message: MockRequest) => {
    if (message?.type !== 'mock-request') return;
    setTimeout(async () => {
      const panels = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.SIDE_PANEL, chrome.runtime.ContextType.POPUP] });
      if (panels.length) void chrome.runtime.sendMessage({ type: 'mock-request-arrived', kind: message.kind } satisfies MockRequestArrived).catch(() => {});
      else void openRequestWindow(`?kind=${message.kind}`);
    }, WAIT);
  });
} else {
  let creating: Promise<void> | null = null;
  const ensureCore = async (): Promise<void> => {
    if (await chrome.offscreen.hasDocument()) return;
    creating ??= chrome.offscreen
      .createDocument({
        url: 'offscreen.html',
        reasons: [chrome.offscreen.Reason.WORKERS, chrome.offscreen.Reason.LOCAL_STORAGE],
        justification: 'Hosts the wallet SDK, the RAILGUN engine, the encrypted database worker and the vault keystore.',
      })
      .finally(() => (creating = null));
    await creating;
  };
  chrome.runtime.onInstalled.addListener(() => void ensureCore());
  chrome.runtime.onStartup.addListener(() => void ensureCore());
  void ensureCore();
  // A page asks for the core before it connects: Chrome can close the offscreen document. The core
  // asks for the request window: a site's question waits, and no side panel is open.
  chrome.runtime.onMessage.addListener((message: unknown, sender, reply) => {
    if ((message as OpenRequestWindow | null)?.type === 'open-request-window') {
      // Only the core asks for the window. A content script runs in a site's process, and it can send a message too.
      if (sender.url === chrome.runtime.getURL('offscreen.html')) void openRequestWindow().catch(() => {});
      return;
    }
    if (message !== 'ensure-core') return;
    ensureCore().then(
      () => reply(true),
      () => reply(false),
    );
    return true;
  });
}
