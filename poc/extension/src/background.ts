// The service worker stops when idle, so it holds nothing. It keeps the offscreen document
// (the SDK and the engine) open, and opens the side panel from the toolbar icon.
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
void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });

// A UI page asks for the core before it connects, in case Chrome closed the document.
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg === 'ensure-core') {
    ensureCore().then(() => reply(true), () => reply(false));
    return true;
  }
});
