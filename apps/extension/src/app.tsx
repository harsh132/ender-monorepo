import { useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { IconName, WalletPalette } from '@ender/design';
import { useStore } from '@ender/react';

import { useBrowserBack } from './back';
import { useForgetKeepPublic } from './keep-public';
import { NavContext } from './nav';
import type { Nav, Route, Target, View } from './nav';
import { ActivitySheet } from './screens/ActivitySheet';
import { LockButton, LockSheet } from './screens/LockSheet';
import { Home } from './screens/Home';
import type { HomeTab } from './screens/Home';
import { Move } from './screens/Move';
import { Onboarding } from './screens/Onboarding';
import { Public } from './screens/Public';
import type { PublicSheet } from './screens/Public';
import { Security } from './screens/Security';
import { NO_NAME, Settings, Sites } from './screens/Settings';
import { AddNetwork, Networks } from './screens/Networks';
import { AddToken, Tokens } from './screens/Tokens';
import { AddNft, NftSheet, SendNft } from './screens/Nfts';
import { NotificationsButton, NotificationsSheet } from './screens/Notifications';
import { SiteRequestBody, requestTitle, useQuestion } from './screens/SiteRequest';
import { AddFunds, Receive } from './screens/Receive';
import { Search } from './screens/Search';
import { Send } from './screens/Send';
import { Sidebar } from './screens/Sidebar';
import { Swap } from './screens/Swap';
import { GroupSheet } from './screens/GroupSheet';
import { TokenSheet } from './screens/TokenSheet';
import { Transfer } from './screens/Transfer';
import { Unlock } from './screens/Unlock';
import { usePagePalette } from './theme';
import { Button, HiddenProvider, Icon, Notice, Sheet, Sigil, ToastProvider, useSlide, wide } from './ui';
import { useWallet } from './wallet';

const screenOf = (route: Route) => {
  switch (route.name) {
    case 'receive':
      return <Receive address={route.address} />;
    case 'add-funds':
      return <AddFunds />;
    case 'send':
      return <Send token={route.token} to={route.to} from={route.from} again={route.again} />;
    case 'transfer':
      return <Transfer />;
    case 'move':
      return <Move to={route.to} only={route.only} token={route.token} address={route.address} again={route.again} />;
    case 'swap':
      return <Swap from={route.from} again={route.again} />;
    case 'networks':
      return <Networks />;
    case 'add-network':
      return <AddNetwork preset={route.preset} edit={route.edit} />;
    case 'tokens':
      return <Tokens />;
    case 'add-token':
      return <AddToken network={route.network} />;
    case 'add-nft':
      return <AddNft network={route.network} />;
    case 'send-nft':
      return <SendNft nft={route.nft} again={route.again} />;
    case 'sites':
      return <Sites />;
    case 'security':
      return <Security phrase={route.phrase} />;
  }
};

/** The views that the dock goes between, in the dock's order. */
const VIEWS = [
  { name: 'home', label: 'Home', icon: 'home' },
  { name: 'public', label: 'Public addresses', icon: 'globe' },
  { name: 'settings', label: 'Settings', icon: 'settings' },
] as const satisfies readonly { name: View; label: string; icon: IconName }[];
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
const Wallet = ({ privateAddress, palette, first }: { privateAddress: string; palette?: WalletPalette; first?: Route }) => {
  const wallet = useWallet();
  const [stack, setStack] = useState<Layer[]>(() => (first ? [layer(first)] : []));
  const [view, setView] = useState<View>('home');
  // Each transition belongs to the destination. The old screen becomes inert immediately.
  const [motion, setMotion] = useState<'unlock' | 'push' | 'back' | 'left' | 'right'>('unlock');
  const [hidden, setHidden] = useState(() => localStorage.getItem(HIDDEN_KEY) === '1');
  const [search, setSearch] = useState(false);
  // The content is below the bar: the bar gets a ground.
  const [scrolled, setScrolled] = useState(false);
  const scroller = useRef<HTMLElement>(null);
  // What the views show, and the search can change: home's list and its network (none: all of them),
  // the token whose sheet is open and the group below it, and the sheet of the public addresses.
  const [tab, setTab] = useState<HomeTab>('tokens');
  const [network, setNetwork] = useState('');
  const [token, setToken] = useState<string | null>(null);
  const [group, setGroup] = useState<string | null>(null);
  const [sheet, setSheet] = useState<PublicSheet>(null);
  // The activity whose details are open, and the NFT whose sheet is open.
  const [activity, setActivity] = useState<string | null>(null);
  const [nft, setNft] = useState<string | null>(null);
  // The sheet of the notifications.
  const [notes, setNotes] = useState(false);
  // The question before a lock that interrupts a transaction.
  const [locking, setLocking] = useState(false);
  // `nav` does not change, and `open` reads the present view: the newest `open` is here.
  const opener = useRef<(to: Target) => void>(() => {});

  const show = (to: View): void => {
    if (to === view) return;
    setMotion(place(to) > place(view) ? 'right' : 'left');
    setView(to);
    scroller.current?.scrollTo(0, 0);
  };
  // The pointer can carry the lens of the dock to a view.
  const dock = useSlide<HTMLDivElement>(VIEWS.length, place(view), (to) => show(VIEWS[to]!.name));
  const nav = useMemo<Nav>(
    () => ({
      go: (route) => {
        setMotion('push');
        // The sheet of a token closes itself. The group that it came from can still be open below it.
        setGroup(null);
        setStack((s) => [...s, layer(route)]);
      },
      back: () => {
        setMotion('back');
        setStack((s) => s.slice(0, -1));
      },
      home: (then) => {
        setMotion(then ? 'push' : 'back');
        setGroup(null);
        setView('home');
        setStack(then ? [layer(then)] : []);
      },
      open: (to) => opener.current(to),
    }),
    [],
  );
  const hide = (): void => {
    localStorage.setItem(HIDDEN_KEY, hidden ? '0' : '1');
    setHidden(!hidden);
  };

  const lock = (): void => (wallet.locker.getState().running ? setLocking(true) : wallet.vault.lock());

  /** Opens a target: a screen, a view, or a sheet over what shows now. */
  opener.current = (to) => {
    if ('screen' in to) nav.go(to.screen);
    else if ('view' in to) show(to.view);
    else if ('token' in to) setToken(to.token);
    else if ('group' in to) setGroup(to.group);
    else if ('activity' in to) setActivity(to.activity);
    else if ('nft' in to) setNft(to.nft);
    else if ('address' in to) {
      show('public');
      setSheet({ kind: 'address', address: to.address });
    } else if ('network' in to) {
      show('home');
      setTab('tokens');
      setNetwork(to.network);
    } else if ('url' in to) {
      // The site does not learn where the user came from, and gets no handle on this page.
      window.open(to.url, '_blank', 'noopener,noreferrer');
    } else lock();
  };
  const based = stack.length === 0;
  /** The web build's sidebar: a view with no screen above it, and home's list. */
  const toView = (to: View, list?: HomeTab): void => {
    setSearch(false);
    if (!based) setMotion('back');
    setStack([]);
    show(to);
    if (list) setTab(list);
  };

  const name = useStore(wallet.walletName).name;
  // A site's request comes over the screen, whatever it is, and the screen keeps its state below.
  // On a wide screen the search opens from a screen too: home comes under it.
  const openSearch = (open: boolean): void => {
    if (open && wide()) setStack([]);
    setSearch(open);
  };
  // The search is over the view, a screen is over both, and home is the first view.
  useBrowserBack(stack.length + (search ? 1 : 0) + (view === 'home' ? 0 : 1), () => (search ? setSearch(false) : stack.length ? nav.back() : show('home')));
  const question = useQuestion();
  const { request } = question;
  return (
    <NavContext.Provider value={nav}>
      <HiddenProvider value={hidden}>
        {__WEB__ && (
          <Sidebar
            palette={palette}
            view={view}
            tab={tab}
            screen={stack.at(-1)?.route}
            onView={toView}
            onSearch={() => openSearch(true)}
            hidden={hidden}
            onHide={hide}
            inert={search}
          />
        )}
        {/* The top screen is first in the document, so a search of the page finds it before a hidden one. */}
        {stack
          .map((l, depth) => (
            <div key={l.id} className="layer" hidden={depth < stack.length - 1} data-motion={motion}>
              {screenOf(l.route)}
            </div>
          ))
          .reverse()}
        <div className={`layer base${scrolled ? ' scrolled' : ''}${search ? ' search-open' : ''}${hidden ? ' is-hidden' : ''}`} hidden={!based} data-motion={motion} data-view={view}>
          <main ref={scroller} className="scroll" onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 6)} inert={search}>
            <header className="bar bar-top">
              <span className="wname">
                <Sigil seed={privateAddress} palette={palette} size={30} />
                <span>{name ?? NO_NAME}</span>
              </span>
              <span className="grow" />
              <NotificationsButton onOpen={() => setNotes(true)} />
              <LockButton onLock={lock} />
            </header>
            {VIEWS.map((v) => (
              <section key={v.name} className="view" data-screen={v.name} aria-label={v.label} hidden={v.name !== view}>
                {v.name === 'home' ? (
                  <Home palette={palette} hidden={hidden} onHide={hide} tab={tab} onTab={setTab} network={network} onNetwork={setNetwork} />
                ) : v.name === 'public' ? (
                  <Public open={sheet} onOpen={setSheet} />
                ) : (
                  <Settings />
                )}
              </section>
            ))}
          </main>
          <div className="scrim" />
          <nav className="dock" aria-label="Wallet">
            <div ref={dock} className="capsule" style={{ '--i': place(view) } as CSSProperties} inert={search}>
              <i className="lens" />
              {VIEWS.map((v) => (
                <button key={v.name} type="button" aria-label={v.label} title={v.label} aria-current={v.name === view ? 'page' : undefined} onClick={() => show(v.name)}>
                  <Icon name={v.icon} size={20} />
                  {view === v.name && <span>{v.name === 'public' ? 'Public' : v.label}</span>}
                </button>
              ))}
            </div>
          </nav>
          {/* On a wide screen the search opens from a screen too, as the sidebar's search does: home under it. */}
          <Search open={search} ready={based || wide()} onOpen={openSearch} />
        </div>
        <GroupSheet id={group} onClose={() => setGroup(null)} />
        <TokenSheet asset={token} onClose={() => setToken(null)} />
        <ActivitySheet id={activity} onClose={() => setActivity(null)} />
        <NftSheet entry={nft} onClose={() => setNft(null)} />
        <LockSheet open={locking} onClose={() => setLocking(false)} />
        <NotificationsSheet open={notes} onClose={() => setNotes(false)} />
        {/* To close the sheet is to say no: a request does not stay open behind the wallet. */}
        {/* A transaction that the user approved stays until the network's answer, or until the user closes it: it goes on, and the lock button is free. */}
        <Sheet title={request ? requestTitle(request) : ''} open={!!request} onClose={() => (question.error !== null ? question.dismiss() : question.sending ? question.leave() : question.answer(false))}>
          {request && <SiteRequestBody key={request.id} question={{ ...question, request }} />}
        </Sheet>
      </HiddenProvider>
    </NavContext.Provider>
  );
};

/** The vault decides the screen: no wallet, a locked wallet, the wallet while its data opens, or the wallet. */
export const App = () => {
  const wallet = useWallet();
  const { status } = useStore(wallet.vault);
  const { privateAddress } = useStore(wallet.accounts);
  const palette = usePagePalette(status === 'unlocked' ? privateAddress : '', status === 'none');
  const data = useStore(wallet.session);
  useForgetKeepPublic(status === 'none');
  // The setup flow goes on after this page made the vault: it still offers the passkey.
  const [offer, setOffer] = useState(false);
  // The screen that the setup ends with, for the first show of the wallet only.
  const [first, setFirst] = useState<Route>();
  const [session, setSession] = useState(0);
  const [seen, setSeen] = useState(status);
  if (seen !== status) {
    setSeen(status);
    // Another page can lock or delete the wallet. The offer belongs to an open wallet, and a wallet
    // that is gone starts the setup again from its first page.
    if (status !== 'unlocked') {
      setOffer(false);
      setFirst(undefined);
    }
    if (status === 'none') setSession(session + 1);
  }
  const setup = status === 'none' || (offer && status === 'unlocked');

  // The core is not there yet, or the wallet's data opens after an unlock: home shows after that.
  const opening = status === 'loading' || (status === 'unlocked' && data.status !== 'open');

  return (
    <ToastProvider>
      <div className="app">
        {setup ? (
          <Onboarding
            key={session}
            onOffer={(active, then) => {
              setFirst(then);
              setOffer(active);
            }}
          />
        ) : opening ? (
          <main className="page" style={{ justifyContent: 'center', alignItems: 'center', textAlign: 'center' }} data-screen="opening">
            <img src="art/endy.svg" alt="Ender" width="92" height="92" />
            {data.status === 'error' && (
              <div className="page-actions">
                <Notice tone="negative">{data.error ?? 'The wallet could not open.'}</Notice>
                <Button size="lg" variant="secondary" block onClick={() => wallet.vault.lock()}>
                  Lock the wallet
                </Button>
              </div>
            )}
          </main>
        ) : status === 'locked' ? (
          <Unlock palette={palette} />
        ) : (
          <Wallet privateAddress={privateAddress} palette={palette} first={first} />
        )}
      </div>
    </ToastProvider>
  );
};
