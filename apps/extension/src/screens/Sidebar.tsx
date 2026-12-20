/**
 * The web build's sidebar, on a wide screen (`ui.css` shows it from 1024 px wide): the wallet with
 * its total and its three actions, the places of the wallet, the search, and where the RPC requests
 * go. On a narrow screen the dock and the search circle do this.
 */
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { IconName, WalletPalette } from '@ender/design';
import { usd } from '@ender/design';
import { useStore } from '@ender/react';

import { useNav } from '../nav';
import type { Route, View } from '../nav';
import { Amount, Button, Help, Icon, Sigil, Veiled } from '../ui';
import { useWallet } from '../wallet';
import { notCounted, unpriced, worthOf, worthText } from '../wallet/holdings';
import { NO_NAME } from './Settings';
import type { HomeTab } from './Home';

/** What the RPC line says: the mode, and the dot of its worker. */
const RPC_NAMES = { nox: 'Nox', nym: 'Nym', direct: 'no mixnet' } as const;

/** The sidebar's width in px: the user drags its edge. The browser keeps it (`--side` in `ui.css`). */
const WIDTH = { key: 'ender.side-width', min: 240, max: 420, start: 272, step: 16 };
const widthOf = (px: number): number => Math.round(Math.min(WIDTH.max, Math.max(WIDTH.min, px)));

/** The edge between the sidebar and the panel: a drag, the arrow keys, or a double-click (the start width). */
const Grip = () => {
  // The browser's storage can refuse (blocked, or full): the width then holds for this page only.
  const [width, setWidth] = useState(() => {
    try {
      return widthOf(Number(localStorage.getItem(WIDTH.key)) || WIDTH.start);
    } catch {
      return WIDTH.start;
    }
  });
  useEffect(() => {
    document.documentElement.style.setProperty('--side', `${width}px`);
  }, [width]);
  // A drag ends where the pointer goes up: the browser can join its last moves into that event.
  const dragged = useRef(false);
  const keep = (px: number): void => {
    try {
      localStorage.setItem(WIDTH.key, String(px));
    } catch {
      // Not kept.
    }
  };
  return (
    <div
      className="side-grip"
      role="separator"
      aria-orientation="vertical"
      aria-label="Sidebar width"
      aria-valuemin={WIDTH.min}
      aria-valuemax={WIDTH.max}
      aria-valuenow={width}
      tabIndex={0}
      onPointerDown={(e) => {
        dragged.current = false;
        e.currentTarget.setPointerCapture(e.pointerId);
        document.documentElement.classList.add('resizing');
      }}
      onPointerMove={(e) => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
        dragged.current = true;
        setWidth(widthOf(e.clientX));
      }}
      onPointerUp={(e) => {
        if (!dragged.current) return;
        const end = widthOf(e.clientX);
        setWidth(end);
        keep(end);
      }}
      onLostPointerCapture={() => document.documentElement.classList.remove('resizing')}
      onDoubleClick={() => {
        setWidth(WIDTH.start);
        keep(WIDTH.start);
      }}
      onKeyDown={(e) => {
        const by = e.key === 'ArrowLeft' ? -WIDTH.step : e.key === 'ArrowRight' ? WIDTH.step : 0;
        if (!by) return;
        e.preventDefault();
        const next = widthOf(width + by);
        setWidth(next);
        keep(next);
      }}
    />
  );
};

type Link = { label: string; icon: IconName; to: { view: View; tab?: HomeTab } | { screen: Route }; end?: ReactNode; accent?: boolean };

export const Sidebar = ({
  palette,
  view,
  tab,
  screen,
  onView,
  onSearch,
  hidden,
  onHide,
  inert,
}: {
  palette?: WalletPalette;
  view: View;
  tab: HomeTab;
  /** The current screen above the views, if any. */
  screen?: Route;
  /** Shows a view (and home's list), with no screen above it. */
  onView: (view: View, tab?: HomeTab) => void;
  onSearch: () => void;
  hidden: boolean;
  onHide: () => void;
  /** The search is open over the wallet: the sidebar takes no focus and no click. */
  inert: boolean;
}) => {
  const wallet = useWallet();
  const nav = useNav();
  const { holdings, tokens, scans, loading } = useStore(wallet.portfolio);
  const name = useStore(wallet.walletName).name;
  const { privateAddress } = useStore(wallet.accounts);
  const { mode, worker } = useStore(wallet.rpc);
  const total = worthText(holdings, tokens);
  const open = worthOf(holdings, tokens, { side: 'public' });
  // As home: a token with no price is not "$0.00", and the total says what it does not count.
  const missing = notCounted(unpriced(holdings, tokens));
  const shutText = worthText(holdings, tokens, { side: 'private' }) ?? 'no price';
  const openText = worthText(holdings, tokens, { side: 'public' }) ?? 'no price';
  // The private part is not yet known while a network's read runs, and not known after it failed.
  const unread = scans.some((s) => s.status === 'failed') ? 'not read' : scans.some((s) => s.status !== 'done') ? 'reading' : null;

  const go = (to: Link['to']): void => ('view' in to ? onView(to.view, to.tab) : nav.home(to.screen));
  const current = (to: Link['to']): boolean => {
    if ('view' in to) return !screen && to.view === view && (to.tab === undefined || to.tab === tab);
    if (to.screen.name === 'move') return screen?.name === 'move' && screen.to === to.screen.to;
    return screen?.name === to.screen.name;
  };
  const links = (list: Link[]) => (
    <nav className="side-nav">
      {list.map((l) => (
        <button key={l.label} type="button" aria-current={current(l.to) ? 'page' : undefined} onClick={() => go(l.to)}>
          <Icon name={l.icon} size={18} />
          <span>{l.label}</span>
          {l.end !== undefined && <em className={l.accent ? 'accent' : undefined}>{l.end}</em>}
        </button>
      ))}
    </nav>
  );
  const working = mode !== 'direct' && worker === 'booting';
  const failed = mode !== 'direct' && worker === 'error';

  return (
    <>
      <aside className="side" aria-label="Wallet" inert={inert}>
        <div className="side-brand">
          <img src="art/iris.svg" width="32" height="32" alt="" />
          <span>Ender</span>
        </div>
        <button type="button" className="side-find" onClick={onSearch}>
          <Icon name="search" size={17} />
          <span>Search Ender</span>
          <kbd>Ctrl K</kbd>
        </button>

        <div className="side-wallet">
          <div className="side-who">
            <Sigil seed={privateAddress} palette={palette} size={30} />
            <b>{name ?? NO_NAME}</b>
          </div>
          <div className="side-total">
            <Amount>{loading && !holdings.length ? '…' : total ?? '—'}</Amount>
            {missing && <Help name="Not in the total">{missing}</Help>}
            <button type="button" className="icon-btn" aria-pressed={hidden} aria-label={hidden ? 'Show the balances' : 'Hide the balances'} title={hidden ? 'Show the balances' : 'Hide the balances'} onClick={onHide}>
              <Icon name="show" size={17} />
            </button>
          </div>
          <p className="side-split">
            <span>
              <i className="dot-private" />
              Private {unread && <em>{unread}</em>} <Veiled>{shutText}</Veiled>
            </span>
            <span>
              <i className="dot-public" />
              Public <Veiled>{openText}</Veiled>
            </span>
          </p>
          <div className="side-acts">
            <Button variant="secondary" icon="send" onClick={() => nav.home({ name: 'send' })}>
              Send
            </Button>
            <Button variant="secondary" icon="receive" onClick={() => nav.home({ name: 'receive' })}>
              Receive
            </Button>
            <Button variant="secondary" icon="swap" onClick={() => nav.home({ name: 'swap' })}>
              Swap
            </Button>
          </div>
        </div>

        {links([
          { label: 'Home', icon: 'home', to: { view: 'home', tab: 'tokens' } },
          { label: 'NFTs', icon: 'archive', to: { view: 'home', tab: 'nfts' } },
          { label: 'Activity', icon: 'sync', to: { view: 'home', tab: 'activity' } },
          { label: 'Public addresses', icon: 'globe', to: { view: 'public' } },
        ])}
        <i className="side-rule" />
        {links([
          { label: 'Make private', icon: 'shield', to: { screen: { name: 'move', to: 'private' } }, ...(open > 0 && { end: <Veiled>{usd(open, 'down')}</Veiled>, accent: true }) },
          { label: 'Networks', icon: 'nodes', to: { screen: { name: 'networks' } } },
        ])}

        <div className="side-foot">
          <button type="button" className="side-rpc" data-worker={mode === 'direct' ? 'off' : worker} onClick={() => onView('settings')}>
            <i className={failed ? 'live bad' : working || worker === 'ready' ? 'live' : 'live off'} />
            <span>
              RPC through <b>{RPC_NAMES[mode]}</b>
              {failed ? ': did not start' : working ? ': starting' : ''}
            </span>
          </button>
          {links([
            { label: 'Security', icon: 'lock', to: { screen: { name: 'security' } } },
            { label: 'Settings', icon: 'settings', to: { view: 'settings' } },
          ])}
        </div>
      </aside>
      {!inert && <Grip />}
    </>
  );
};
