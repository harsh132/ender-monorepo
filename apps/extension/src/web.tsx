/**
 * The web build's page (`app.ender.money`): the wallet's screens and the core in one page of a site.
 *
 * One tab at a time: two cores on one database would damage it. The tab that has the browser's lock
 * runs the wallet; another tab waits for the lock, and starts when the first one closes.
 */
import { createRoot } from 'react-dom/client';
import type { ReactNode } from 'react';

import { usePagePalette } from './theme';
import { App } from './app';
import { WalletProvider } from './wallet';
import { createMockWallet } from './wallet/mock';
import { createRemoteWallet } from './wallet/remote';

const LOCK = 'ender-wallet';
const root = createRoot(document.getElementById('root')!);

/** Waiting for another tab or for the user to retry a failed start. */
const Notice = ({ screen, title, text }: { screen: string; title: string; text: string }) => {
  usePagePalette();
  return (
    <div className="app">
      <main className="page" style={{ justifyContent: 'center', alignItems: 'center', textAlign: 'center', gap: 16 }} data-screen={screen}>
        <img src="art/endy.svg#sleep" width="104" height="104" alt="Ender" />
        <h1 className="t-title">{title}</h1>
        <p className="dim">{text}</p>
      </main>
    </div>
  );
};

const start = async (): Promise<void> => {
  // The browser can delete a site's data when the disk is full. A wallet's data asks to stay; the
  // browser decides, and the recovery phrase is the backup.
  void navigator.storage?.persist?.().catch(() => {});
  // The core starts only in the tab that holds the lock. The mock build has no core.
  if (!__MOCK__) await (await import('./core/offscreen')).started;
  const wallet = __MOCK__ ? createMockWallet() : createRemoteWallet();
  // The core is this tab: a close during a proof or a send stops the transaction. The browser asks
  // first. After `sending`, the network has it.
  addEventListener('beforeunload', (e) => {
    const { phase } = wallet.transfers.getState();
    if (phase === 'proving' || phase === 'sending') e.preventDefault();
  });
  render(
    <WalletProvider value={wallet}>
      <App />
    </WalletProvider>,
  );
};

const render = (node: ReactNode): void => root.render(node);

const failed = (error: unknown): void => {
  console.error(error);
  render(<Notice screen="failed" title="Ender did not start" text="Load the page again. If it fails again, update the browser." />);
};

// The lock is held while the page is open: its promise never ends. A start that fails keeps it too:
// a part of that core can still have the database open.
const hold = (): Promise<never> => new Promise(() => {});
const run = async (): Promise<never> => {
  await start().catch(failed);
  return hold();
};
if (!navigator.locks) failed(new Error('This browser has no Web Locks.'));
else
  navigator.locks
    .request(LOCK, { ifAvailable: true }, async (lock) => {
      if (lock) return run();
      render(<Notice screen="other-tab" title="Ender is open in another tab" text="Use the wallet there, or close that tab: the wallet then opens here." />);
      // In the queue: the browser gives the lock when the other tab closes.
      navigator.locks.request(LOCK, run).catch(failed);
    })
    .catch(failed);
