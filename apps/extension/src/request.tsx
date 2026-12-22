/**
 * The request's own window: it opens when a site asks and the side panel is closed. It shows the
 * lock screen first if the wallet is locked, and closes when no request is left. To close it is to
 * say no to the questions that it showed (the core refuses them).
 */
import { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { useStore } from '@ender/react';

import { usePagePalette } from './theme';
import { SiteRequestBody, requestTitle, siteName, useQuestion } from './screens/SiteRequest';
import { Unlock } from './screens/Unlock';
import { WalletProvider, useWallet } from './wallet';
import { createMockWallet } from './wallet/mock';
import { createRemoteWallet } from './wallet/remote';

const wallet = __MOCK__ ? createMockWallet() : createRemoteWallet();
if (__MOCK__) {
  // ponytail: the mock's stand-in for the core, which will hold the request before this window opens.
  const kind = new URLSearchParams(location.search).get('kind');
  if ((kind === 'connect' || kind === 'sign' || kind === 'transaction' || kind === 'calls') && wallet.vault.getState().status !== 'none') wallet.mock?.request(kind);
}

const RequestWindow = () => {
  const { status } = useStore(useWallet().vault);
  const { privateAddress } = useStore(useWallet().accounts);
  const palette = usePagePalette(status === 'unlocked' ? privateAddress : '');
  const { held } = useStore(useWallet().sites);
  const question = useQuestion();
  const { request } = question;
  // Answered here or in the side panel: this window has nothing more to show. A connect that waited
  // for the unlock is a question soon after it. A transaction that the user approved here stays
  // until the network's answer, and its refusal until the user closes it.
  useEffect(() => {
    if (!request && !held.length && status === 'unlocked') window.close();
  }, [request, held.length, status]);

  if (status === 'locked') {
    return (
      <>
        {held[0] && (
          <header className="bar">
            <h1 style={{ paddingLeft: 4 }} data-held>
              {siteName(held[0])} asks to connect
            </h1>
          </header>
        )}
        <Unlock palette={palette} />
      </>
    );
  }
  if (status !== 'unlocked' || !request) {
    return (
      <main className="page" style={{ justifyContent: 'center', alignItems: 'center', textAlign: 'center' }} data-screen="request-none">
        <img src="art/endy.svg" width="80" height="80" alt="Ender" />
        <p className="lead">{status === 'none' ? 'Open Ender from the toolbar to set up your wallet.' : held.length ? '' : 'No request is waiting.'}</p>
      </main>
    );
  }
  return (
    <>
      <header className="bar">
        <h1 style={{ paddingLeft: 4 }}>{requestTitle(request)}</h1>
      </header>
      <main className="scroll" data-screen="request">
        <SiteRequestBody key={request.id} question={{ ...question, request }} />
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
