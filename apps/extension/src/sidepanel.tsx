import { createRoot } from 'react-dom/client';

import { App } from './app';
import { WalletProvider } from './wallet';
import { createMockWallet } from './wallet/mock';

createRoot(document.getElementById('root')!).render(
  <WalletProvider value={createMockWallet()}>
    <App />
  </WalletProvider>,
);
