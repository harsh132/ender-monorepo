/**
 * How the toolbar icon opens the wallet: in Chrome's side panel, or in the icon's own pop-up, which
 * closes when the user clicks outside it. Both show the same page (`sidepanel.html`).
 *
 * The choice is in `chrome.storage.local`: the service worker has no `localStorage`, and it tells
 * Chrome the choice at each start (`background.ts`), because Chrome can forget an icon's pop-up when
 * the browser closes. No React here: the service worker has this file too.
 */
export type Opens = 'panel' | 'popup';
const KEY = 'ender.opens';
/** The pop-up's page: the side panel's, with a mark that gives it a size (`sidepanel.tsx`, `ui.css`). */
export const POPUP = 'sidepanel.html?popup';

/** What the storage has is not trusted: anything that is not the pop-up is the side panel. */
const opensOf = (value: unknown): Opens => (value === 'popup' ? 'popup' : 'panel');
export const readOpens = async (): Promise<Opens> => opensOf((await chrome.storage.local.get(KEY))[KEY]);
export const saveOpens = (opens: Opens): Promise<void> => chrome.storage.local.set({ [KEY]: opens });

/** Gives `onChange` the choice now, and at each change of it from any page. It returns the stop. */
export const watchOpens = (onChange: (opens: Opens) => void): (() => void) => {
  const changed = (changes: Record<string, chrome.storage.StorageChange>, area: string): void => {
    if (area === 'local' && changes[KEY]) onChange(opensOf(changes[KEY].newValue));
  };
  chrome.storage.onChanged.addListener(changed);
  void readOpens().then(onChange, () => {});
  return () => chrome.storage.onChanged.removeListener(changed);
};

/** Tells Chrome what a click on the toolbar icon does. An icon with a pop-up opens no side panel. */
export const applyOpens = async (opens: Opens): Promise<void> => {
  await chrome.action.setPopup({ popup: opens === 'popup' ? POPUP : '' });
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: opens === 'panel' });
};
