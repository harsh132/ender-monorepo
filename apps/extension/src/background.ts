// The service worker stops when idle, so it holds nothing. The toolbar icon opens the side panel.
// It keeps the core (the offscreen document: the SDK and the engine) open.
void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });

/** A page asks for a sample request from a site, a few seconds later (the mock's developer setting). */
export type MockRequest = { type: 'mock-request'; kind: 'connect' | 'sign' };
/** To an open side panel: the request is here. */
export type MockRequestArrived = { type: 'mock-request-arrived'; kind: 'connect' | 'sign' };

if (__MOCK__) {
  const WAIT = 5000;
  /**
   * Where a request shows. With the side panel open, in it. Chrome opens the side panel only after a
   * user action, so with the panel closed the request gets a small window of its own.
   *
   * ponytail: the mock's stand-in for the core. When the SDK is connected, the request comes from the
   * inpage provider to the core, and this choice of surface stays.
   */
  chrome.runtime.onMessage.addListener((message: MockRequest) => {
    if (message?.type !== 'mock-request') return;
    setTimeout(async () => {
      const panels = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.SIDE_PANEL] });
      if (panels.length) void chrome.runtime.sendMessage({ type: 'mock-request-arrived', kind: message.kind } satisfies MockRequestArrived).catch(() => {});
      else void chrome.windows.create({ url: `request.html?kind=${message.kind}`, type: 'popup', width: 380, height: 600 });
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
  // A page asks for the core before it connects: Chrome can close the offscreen document.
  chrome.runtime.onMessage.addListener((message, _sender, reply) => {
    if (message !== 'ensure-core') return;
    ensureCore().then(
      () => reply(true),
      () => reply(false),
    );
    return true;
  });
}
