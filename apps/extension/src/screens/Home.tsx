/** Home: the eye on its stage, the total, the three actions, and the lists with the network selector. */
import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { amount, day, motion, usd } from '@ender/design';
import { useStore } from '@ender/react';

import { useNav } from '../nav';
import { Amount, Button, Eye, Icon, Menu, Row, Segmented, TokenMark, Veiled, lessMotion } from '../ui';
import { useWallet } from '../wallet';
import type { Activity } from '../wallet';
import { amountOf, networksUsed, worthOf } from '../wallet/holdings';
import { ActivityRow } from './rows';

const TABS = [
  { value: 'tokens', label: 'Tokens' },
  { value: 'nfts', label: 'NFTs' },
  { value: 'activity', label: 'Activity' },
] as const;
export type HomeTab = (typeof TABS)[number]['value'];

/** The network selector's value for every network. */
const ALL = '';

// The first show, in milliseconds from the start: the eye opens, then the rest comes and the total
// counts up, then the order of the parts is over.
const EYE_OPENS = 280;
const REST_COMES = 500;
const SETTLED = 2000;
const COUNT = 1150;

/** The place of a part in the order of the first show. */
const nth = (i: number): CSSProperties => ({ '--i': i }) as CSSProperties;

/**
 * The frame keeps the list that shows, the chosen network and the open token: the search changes
 * them too. `network`: the key of a network, or an empty text for every network.
 */
export const Home = ({
  hidden,
  onHide,
  tab,
  onTab,
  network: chosen,
  onNetwork,
  onToken,
}: {
  hidden: boolean;
  onHide: () => void;
  tab: HomeTab;
  onTab: (tab: HomeTab) => void;
  network: string;
  onNetwork: (network: string) => void;
  /** Opens the sheet of a token. */
  onToken: (symbol: string) => void;
}) => {
  const wallet = useWallet();
  const nav = useNav();
  const { tokens, holdings } = useStore(wallet.portfolio);
  const activity = useStore(wallet.activity);
  const { networks } = useStore(wallet.networks);

  // 0: the eye is shut and the rest is not in view. 1: the eye opens. 2: the rest comes. 3: over.
  const [step, setStep] = useState(() => (lessMotion() ? 3 : 0));
  // The total while it counts up.
  const [counted, setCounted] = useState(0);
  const total = worthOf(holdings, tokens);
  const target = useRef(total);
  target.current = total;
  useEffect(() => {
    if (step === 3) return;
    const timers = [setTimeout(() => setStep(1), EYE_OPENS), setTimeout(() => setStep(2), REST_COMES), setTimeout(() => setStep(3), SETTLED)];
    return () => timers.forEach(clearTimeout);
    // Once, at the first show.
  }, []);
  useEffect(() => {
    if (step !== 2) return;
    let frame = 0;
    const start = performance.now();
    const tick = (now: number): void => {
      const k = Math.min(1, (now - start) / COUNT);
      // Fast at the start, and slow to its end.
      setCounted(target.current * (k === 1 ? 1 : 1 - 2 ** (-10 * k)));
      if (k < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [step]);

  // The list of a tab comes in from the side of its tab.
  const list = useRef<HTMLDivElement>(null);
  const shown = useRef(tab);
  useEffect(() => {
    if (shown.current === tab) return;
    const from = TABS.findIndex((t) => t.value === tab) > TABS.findIndex((t) => t.value === shown.current) ? 20 : -20;
    shown.current = tab;
    if (!lessMotion()) list.current?.animate([{ opacity: 0, transform: `translateX(${from}px)` }, {}], { duration: 450, easing: `cubic-bezier(${motion.ease.join(',')})` });
  }, [tab]);

  // The selector has each network that the wallet has something on. It is a filter on the lists, not on the total.
  const used = networksUsed(holdings, activity);
  const network = used.has(chosen) ? chosen : ALL;
  const where = network ? { network } : {};
  const networkOptions = [
    { value: ALL, label: 'All networks', short: 'All', leading: <Icon name="globe" size={16} /> },
    ...networks.filter((n) => used.has(n.key)).map((n) => ({ value: n.key, label: n.shortName, leading: <i className="net-dot" style={{ background: n.color }} /> })),
  ];

  const empty = holdings.length === 0;
  const held = tokens
    .map((t) => ({ ...t, held: amountOf(holdings, { token: t.symbol, ...where }), worth: worthOf(holdings, tokens, { token: t.symbol, ...where }) }))
    .filter((t) => t.held > 0)
    .sort((a, b) => b.worth - a.worth);
  const days = new Map<string, Activity[]>();
  for (const a of activity.filter((a) => !network || a.network === network)) days.set(day(a.at), [...(days.get(day(a.at)) ?? []), a]);

  const lists: Record<HomeTab, ReactNode> = {
    tokens: empty ? (
      <>
        <div className="ghost">
          <i />
          Your tokens show here.
        </div>
        <div className="ghost">
          <i />
        </div>
        <div className="ghost">
          <i />
        </div>
      </>
    ) : held.length === 0 ? (
      <p className="list-note">No token on this network.</p>
    ) : (
      held.map((t, i) => (
        <div key={t.symbol} style={nth(i + 4)}>
          <Row
            leading={<TokenMark symbol={t.symbol} />}
            title={t.name}
            meta={<Veiled unit={t.symbol}>{amount(t.held)}</Veiled>}
            trailing={<Veiled>{usd(t.worth)}</Veiled>}
            onClick={() => onToken(t.symbol)}
          />
        </div>
      ))
    ),
    nfts: (
      <div className="void">
        <Eye size={48} still shut={0.375} />
        <h2>No NFTs yet</h2>
        <p>An NFT that comes to one of your addresses shows here.</p>
      </div>
    ),
    activity:
      days.size === 0 ? (
        <p className="list-note">{activity.length === 0 ? 'No activity yet.' : 'Nothing on this network yet.'}</p>
      ) : (
        [...days].map(([name, rows]) => (
          <section key={name} aria-label={name}>
            <div className="sec">
              <h2>{name}</h2>
            </div>
            {rows.map((a) => (
              <ActivityRow key={a.id} activity={a} grouped onClick={() => nav.go({ name: 'activity-detail', id: a.id })} />
            ))}
          </section>
        ))
      ),
  };

  return (
    <div className={`home${step < 2 ? ' pre' : ''}${step === 3 ? ' settled' : ''}`}>
      <div className="stage-bg" aria-hidden="true" />
      <div className="stage">
        <button type="button" className="stage-eye" aria-pressed={hidden} aria-label={hidden ? 'Show the balances' : 'Hide the balances'} title={hidden ? 'Show the balances' : 'Hide the balances'} onClick={onHide}>
          <Eye size={128} shut={hidden || step === 0} />
        </button>
        <i className="floor" aria-hidden="true" />
      </div>
      <p>
        <Amount className="total">{usd(step < 2 ? 0 : step === 2 ? counted : total)}</Amount>
      </p>
      {empty && (
        <div className="total-none">
          <h2>Nothing here yet</h2>
          <p>Receive a token to start.</p>
        </div>
      )}
      <div className="acts">
        <Button variant="secondary" icon="send" className="stag" style={nth(0)} onClick={() => nav.go({ name: 'send' })}>
          Send
        </Button>
        {/* An empty wallet has one thing to do. */}
        <Button variant={empty ? 'primary' : 'secondary'} icon="receive" className="stag" style={nth(1)} onClick={() => nav.go({ name: 'receive' })}>
          Receive
        </Button>
        <Button variant="secondary" icon="swap" className="stag" style={nth(2)} onClick={() => nav.go({ name: 'swap' })}>
          Swap
        </Button>
      </div>
      <div className="tabrow stag" style={nth(3)}>
        <Segmented label="Lists" options={TABS} value={tab} onChange={onTab} />
        <Menu label="Network" options={networkOptions} value={network} onChange={onNetwork} />
      </div>
      <div ref={list} data-list={tab}>
        {lists[tab]}
      </div>
      <div className="tail" />
    </div>
  );
};
