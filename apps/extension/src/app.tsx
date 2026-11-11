import { useState } from 'react';
import { useStore } from '@ender/react';

import { Home } from './screens/Home';
import { Onboarding } from './screens/Onboarding';
import { Unlock } from './screens/Unlock';
import { Eye } from './ui';
import { useWallet } from './wallet';

/** The vault decides the screen: no wallet, a locked wallet, or the wallet. */
export const App = () => {
  const wallet = useWallet();
  const { status } = useStore(wallet.vault);
  // The setup flow goes on after this page made the vault: it still offers the passkey.
  const [offer, setOffer] = useState(false);
  const [session, setSession] = useState(0);
  const [seen, setSeen] = useState(status);
  if (seen !== status) {
    setSeen(status);
    // Another page can lock or delete the wallet. The offer belongs to an open wallet, and a wallet
    // that is gone starts the setup again from its first page.
    if (status !== 'unlocked') setOffer(false);
    if (status === 'none') setSession(session + 1);
  }
  const setup = status === 'none' || (offer && status === 'unlocked');

  return (
    <div className="app">
      {status === 'loading' ? (
        <main className="page" style={{ justifyContent: 'center', alignItems: 'center' }}>
          <Eye size={64} still label="Ender" />
        </main>
      ) : setup ? (
        <Onboarding key={session} onOffer={setOffer} />
      ) : status === 'locked' ? (
        <Unlock />
      ) : (
        <Home />
      )}
    </div>
  );
};
