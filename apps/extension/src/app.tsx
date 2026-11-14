import { useMemo, useState } from 'react';
import { useStore } from '@ender/react';

import { NavContext } from './nav';
import type { Nav, Route } from './nav';
import { Activity, ActivityDetail } from './screens/Activity';
import { Home } from './screens/Home';
import { Move } from './screens/Move';
import { Onboarding } from './screens/Onboarding';
import { Security } from './screens/Security';
import { Accounts, Networks, Settings, Sites } from './screens/Settings';
import { SiteRequestBody, requestTitle } from './screens/SiteRequest';
import { Receive } from './screens/Receive';
import { Send } from './screens/Send';
import { Swap } from './screens/Swap';
import { TokenScreen } from './screens/TokenScreen';
import { Unlock } from './screens/Unlock';
import { Eye, Sheet } from './ui';
import { useWallet } from './wallet';

const HOME: Route = { name: 'home' };

const screenOf = (route: Route) => {
  switch (route.name) {
    case 'home':
      return <Home />;
    case 'receive':
      return <Receive />;
    case 'send':
      return <Send token={route.token} />;
    case 'move':
      return <Move to={route.to} token={route.token} />;
    case 'swap':
      return <Swap from={route.from} />;
    case 'token':
      return <TokenScreen symbol={route.symbol} />;
    case 'activity':
      return <Activity />;
    case 'activity-detail':
      return <ActivityDetail id={route.id} />;
    case 'settings':
      return <Settings />;
    case 'accounts':
      return <Accounts />;
    case 'networks':
      return <Networks />;
    case 'sites':
      return <Sites />;
    case 'security':
      return <Security />;
  }
};

/** One screen on the stack. The number is its React key: a screen that is opened again is a new one. */
type Layer = { id: number; route: Route };
let layers = 0;
const layer = (route: Route): Layer => ({ id: layers++, route });

/**
 * The open wallet: a stack of screens with home at the bottom. A lock unmounts it, so each unlock starts at home.
 *
 * The screens below the top one stay alive, and hidden. "Back" shows the screen below as the user
 * left it: its filter, its typed text, its scroll position. A screen that a button opens is new,
 * and the end of a flow (`home`) makes every screen new.
 */
const Wallet = () => {
  const [stack, setStack] = useState<Layer[]>(() => [layer(HOME)]);
  const nav = useMemo<Nav>(
    () => ({
      go: (route) => setStack((s) => [...s, layer(route)]),
      back: () => setStack((s) => (s.length > 1 ? s.slice(0, -1) : s)),
      home: (then) => setStack(then ? [layer(HOME), layer(then)] : [layer(HOME)]),
    }),
    [],
  );
  // A site's request comes over the screen, whatever it is, and the screen keeps its state below.
  const wallet = useWallet();
  const request = useStore(wallet.sites).requests[0];
  return (
    <NavContext.Provider value={nav}>
      {/* The top screen is first in the document, so a search of the page finds it before a hidden one. */}
      {stack
        .map((l, depth) => (
          <div key={l.id} className="layer" hidden={depth < stack.length - 1}>
            {screenOf(l.route)}
          </div>
        ))
        .reverse()}
      {/* To close the sheet is to say no: a request does not stay open behind the wallet. */}
      <Sheet title={request ? requestTitle(request) : ''} open={!!request} onClose={() => request && wallet.sites.answer(request.id, false)}>
        {request && <SiteRequestBody key={request.id} request={request} />}
      </Sheet>
    </NavContext.Provider>
  );
};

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
        <Wallet />
      )}
    </div>
  );
};
