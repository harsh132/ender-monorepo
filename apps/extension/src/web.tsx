/**
 * The web build's page (`app.ender.money`): the wallet's screens and the core in one page of a site.
 *
 * One tab at a time: two cores on one database would damage it. The tab that has the browser's lock
 * runs the wallet; another tab waits for the lock, and starts when the first one closes.
 */
import { createRoot } from 'react-dom/client';
import type { ReactNode } from 'react';

import './theme';
import { App } from './app';
import { Eye } from './ui';
import { WalletProvider } from './wallet';
import { createMockWallet } from './wallet/mock';
import { createRemoteWallet } from './wallet/remote';

const LOCK = 'ender-wallet';
const root = createRoot(document.getElementById('root')!);

const Waiting = () => (
  <div className="app">
    <main className="page" style={{ justifyContent: 'center', alignItems: 'center', textAlign: 'center', gap: 16 }} data-screen="other-tab">
      <Eye size={64} still label="Ender" />
      <h1 className="t-title">Ender is open in another tab</h1>
      <p className="dim">Use the wallet there, or close that tab: the wallet then opens here.</p>
    </main>
  </div>
);

const start = async (): Promise<void> => {
  // The browser can delete a site's data when the disk is full. A wallet's data asks to stay; the
  // browser decides, and the recovery phrase is the backup.
  void navigator.storage?.persist?.().catch(() => {});
  // The core starts only in the tab that holds the lock. The mock build has no core.
  if (!__MOCK__) await import('./core/offscreen');
  const wallet = __MOCK__ ? createMockWallet() : createRemoteWallet();
  render(
    <WalletProvider value={wallet}>
      <App />
    </WalletProvider>,
  );
};

const render = (node: ReactNode): void => root.render(node);

// The lock is held while the page is open: its promise never ends.
const hold = (): Promise<never> => new Promise(() => {});
void navigator.locks.request(LOCK, { ifAvailable: true }, async (lock) => {
  if (lock) {
    await start();
    return hold();
  }
  render(<Waiting />);
  // In the queue: the browser gives the lock when the other tab closes.
  void navigator.locks.request(LOCK, async () => {
    await start();
    return hold();
  });
});
