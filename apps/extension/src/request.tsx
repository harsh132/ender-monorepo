/**
 * The request's own window: it opens when a site asks and the side panel is closed. It shows the
 * lock screen first if the wallet is locked, and closes when no request is left.
 */
import { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { useStore } from '@ender/react';

import './theme';
import { SiteRequestBody, requestTitle } from './screens/SiteRequest';
import { Unlock } from './screens/Unlock';
import { Eye } from './ui';
import { WalletProvider, useWallet } from './wallet';
import { createMockWallet } from './wallet/mock';
import { createRemoteWallet } from './wallet/remote';

const wallet = __MOCK__ ? createMockWallet() : createRemoteWallet();
if (__MOCK__) {
  // ponytail: the mock's stand-in for the core, which will hold the request before this window opens.
  const kind = new URLSearchParams(location.search).get('kind');
  if ((kind === 'connect' || kind === 'sign') && wallet.vault.getState().status !== 'none') wallet.mock?.request(kind);
}

const RequestWindow = () => {
  const { status } = useStore(useWallet().vault);
  const request = useStore(useWallet().sites).requests[0];
  // Answered here or in the side panel: this window has nothing more to show.
  useEffect(() => {
    if (!request && status === 'unlocked') window.close();
  }, [request, status]);

  if (status === 'locked') return <Unlock />;
  if (status !== 'unlocked' || !request) {
    return (
      <main className="page" style={{ justifyContent: 'center', alignItems: 'center', textAlign: 'center' }} data-screen="request-none">
        <Eye size={64} still label="Ender" />
        <p className="lead">{status === 'none' ? 'Open Ender from the toolbar to set up your wallet.' : 'No request is waiting.'}</p>
      </main>
    );
  }
  return (
    <>
      <header className="bar">
        <h1 style={{ paddingLeft: 4 }}>{requestTitle(request)}</h1>
      </header>
      <main className="scroll" data-screen="request">
        <SiteRequestBody request={request} />
      </main>
    </>
  );
};

createRoot(document.getElementById('root')!).render(
  <WalletProvider value={wallet}>
    <div className="app">
      <RequestWindow />
    </div>
  </WalletProvider>,
);
