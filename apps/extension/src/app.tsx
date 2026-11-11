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
  // The setup flow goes on after the vault exists (the passkey offer), so it ends itself.
  const [setup, setSetup] = useState(false);
  if (status === 'none' && !setup) setSetup(true);

  return (
    <div className="app">
      {status === 'loading' ? (
        <main className="page" style={{ justifyContent: 'center', alignItems: 'center' }}>
          <Eye size={64} still label="Ender" />
        </main>
      ) : setup ? (
        <Onboarding onDone={() => setSetup(false)} />
      ) : status === 'locked' ? (
        <Unlock />
      ) : (
        <Home />
      )}
    </div>
  );
};
