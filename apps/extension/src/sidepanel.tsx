import { createRoot } from 'react-dom/client';

import './theme';
import { App } from './app';
import type { MockRequestArrived } from './background';
import { WalletProvider } from './wallet';
import { createMockWallet } from './wallet/mock';
import { createRemoteWallet } from './wallet/remote';

// The pop-up of the toolbar icon has this page too. Chrome gives a pop-up the size of its page: the mark gives the page one (`ui.css`).
if (new URLSearchParams(location.search).has('popup')) document.documentElement.classList.add('popup');

// The mock build has the sample wallet. The build drops the other one.
const wallet = __MOCK__ ? createMockWallet() : createRemoteWallet();
if (__MOCK__) {
  // ponytail: the mock's stand-in for the core. The service worker says that a site's request is here.
  chrome.runtime.onMessage.addListener((message: MockRequestArrived) => {
    if (message?.type === 'mock-request-arrived') wallet.mock?.request(message.kind);
  });
}

createRoot(document.getElementById('root')!).render(
  <WalletProvider value={wallet}>
    <App />
  </WalletProvider>,
);
