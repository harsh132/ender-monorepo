import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { IconName } from '@ender/design';
import { useStore } from '@ender/react';

import { NavContext } from './nav';
import type { Nav, Route } from './nav';
import { ActivityDetail } from './screens/Activity';
import { Home } from './screens/Home';
import { Move } from './screens/Move';
import { Onboarding } from './screens/Onboarding';
import { Public } from './screens/Public';
import { Security } from './screens/Security';
import { Accounts, Networks, Settings, Sites } from './screens/Settings';
import { SiteRequestBody, requestTitle } from './screens/SiteRequest';
import { Receive } from './screens/Receive';
import { Send } from './screens/Send';
import { Swap } from './screens/Swap';
import { TokenScreen } from './screens/TokenScreen';
import { Unlock } from './screens/Unlock';
import { Eye, HiddenProvider, Icon, IconButton, Sheet, Sigil } from './ui';
import { useWallet } from './wallet';

const screenOf = (route: Route) => {
  switch (route.name) {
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
    case 'activity-detail':
      return <ActivityDetail id={route.id} />;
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

/** The views that the dock goes between, in the dock's order. */
const VIEWS = [
  { name: 'home', label: 'Home', icon: 'home' },
  { name: 'public', label: 'Public addresses', icon: 'globe' },
  { name: 'settings', label: 'Settings', icon: 'settings' },
] as const satisfies readonly { name: string; label: string; icon: IconName }[];
type View = (typeof VIEWS)[number]['name'];
const place = (view: View): number => VIEWS.findIndex((v) => v.name === view);

/** One screen on the stack. The number is its React key: a screen that is opened again is a new one. */
type Layer = { id: number; route: Route };
let layers = 0;
const layer = (route: Route): Layer => ({ id: layers++, route });

/** Where the choice to hide the balances stays: it is the same when the panel opens again. */
const HIDDEN_KEY = 'ender.hidden';

/**
 * The open wallet: the three views of the dock, and a stack of screens above them. A lock unmounts
 * it, so each unlock starts at home.
 *
 * The views and the screens below the top one stay alive, and hidden. "Back" shows the one below as
 * the user left it: its filter, its typed text, its scroll position. A screen that a button opens
 * is new.
 */
const Wallet = () => {
  const wallet = useWallet();
  const [stack, setStack] = useState<Layer[]>([]);
  const [view, setView] = useState<View>('home');
  // The side that a screen or a view comes in from: 1 from the right, -1 from the left, 0 at the start.
  const [dir, setDir] = useState(0);
  const [hidden, setHidden] = useState(() => localStorage.getItem(HIDDEN_KEY) === '1');
  const [search, setSearch] = useState(false);
  // The content is below the bar: the bar gets a ground.
  const [scrolled, setScrolled] = useState(false);
  const scroller = useRef<HTMLElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const searchButton = useRef<HTMLButtonElement>(null);

  const show = (to: View): void => {
    if (to === view) return;
    setDir(place(to) > place(view) ? 1 : -1);
    setView(to);
    scroller.current?.scrollTo(0, 0);
  };
  const nav = useMemo<Nav>(
    () => ({
      go: (route) => {
        setDir(1);
        setStack((s) => [...s, layer(route)]);
      },
      back: () => {
        setDir(-1);
        setStack((s) => s.slice(0, -1));
      },
      home: (then) => {
        setDir(then ? 1 : -1);
        setView('home');
        setStack(then ? [layer(then)] : []);
      },
    }),
    [],
  );
  const hide = (): void => {
    localStorage.setItem(HIDDEN_KEY, hidden ? '0' : '1');
    setHidden(!hidden);
  };

  const closeSearch = (): void => {
    if (searchInput.current) searchInput.current.value = '';
    setSearch(false);
    searchButton.current?.focus({ preventScroll: true });
  };
  // The field is in view only after the page has the open state: then it can take the focus.
  useEffect(() => {
    if (search) searchInput.current?.focus({ preventScroll: true });
  }, [search]);
  // The keys of the search: "/" or Ctrl+K opens it from a view, and Escape closes it.
  const based = stack.length === 0;
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        if (search) closeSearch();
        return;
      }
      const typing = /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName ?? '');
      const asks = (e.key === '/' && !typing) || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k');
      if (!asks || !based || document.querySelector('dialog[open], :popover-open')) return;
      e.preventDefault();
      setSearch(true);
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [search, based]);

  const name = useStore(wallet.walletName).name;
  const { privateAddress } = useStore(wallet.accounts);
  // A site's request comes over the screen, whatever it is, and the screen keeps its state below.
  const request = useStore(wallet.sites).requests[0];
  const side = { '--dir': dir } as CSSProperties;
  return (
    <NavContext.Provider value={nav}>
      <HiddenProvider value={hidden}>
        {/* The top screen is first in the document, so a search of the page finds it before a hidden one. */}
        {stack
          .map((l, depth) => (
            <div key={l.id} className="layer" hidden={depth < stack.length - 1} style={side}>
              {screenOf(l.route)}
            </div>
          ))
          .reverse()}
        <div className={`layer base${scrolled ? ' scrolled' : ''}${search ? ' search-open' : ''}${hidden ? ' is-hidden' : ''}`} hidden={!based} style={side}>
          <main ref={scroller} className="scroll" onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 6)} inert={search}>
            <header className="bar bar-top">
              <span className="wname">
                <Sigil seed={privateAddress} size={30} />
                <span>{name ?? 'My wallet'}</span>
              </span>
              <span className="grow" />
              <IconButton icon="lock" label="Lock the wallet" onClick={() => wallet.vault.lock()} />
            </header>
            {VIEWS.map((v) => (
              <section key={v.name} className="view" data-screen={v.name} aria-label={v.label} hidden={v.name !== view}>
                {v.name === 'home' ? <Home hidden={hidden} onHide={hide} /> : v.name === 'public' ? <Public /> : <Settings />}
              </section>
            ))}
          </main>
          <div className="scrim" />
          {/* A click on the view behind the search closes the search. Escape and the field's own button do the same. */}
          <div className="veil" onClick={closeSearch} />
          <nav className="dock" aria-label="Wallet">
            <div className="capsule" style={{ '--i': place(view) } as CSSProperties} inert={search}>
              <i className="lens" />
              {VIEWS.map((v) => (
                <button key={v.name} type="button" aria-label={v.label} title={v.label} aria-current={v.name === view ? 'page' : undefined} onClick={() => show(v.name)}>
                  <Icon name={v.icon} size={22} />
                </button>
              ))}
            </div>
            <button ref={searchButton} type="button" className="search-btn" aria-label="Search" title="Search ( / )" aria-expanded={search} tabIndex={search ? -1 : 0} onClick={() => setSearch(true)}>
              <Icon name="search" size={22} />
            </button>
            <div className="search-bar" role="search">
              <Icon name="search" size={20} />
              <input ref={searchInput} type="text" placeholder="Search Ender" aria-label="Search the wallet" autoComplete="off" autoCapitalize="off" spellCheck={false} />
              <IconButton icon="close" label="Close the search" onClick={closeSearch} />
            </div>
          </nav>
        </div>
        {/* To close the sheet is to say no: a request does not stay open behind the wallet. */}
        <Sheet title={request ? requestTitle(request) : ''} open={!!request} onClose={() => request && wallet.sites.answer(request.id, false)}>
          {request && <SiteRequestBody key={request.id} request={request} />}
        </Sheet>
      </HiddenProvider>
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
