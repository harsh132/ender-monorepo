/** Home: the eye on its stage, the total, the three actions, and the lists with the network selector. */
import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { motion, usd } from '@ender/design';
import { useStore } from '@ender/react';
import { etaText } from '@ender/sdk';

import { useNav } from '../nav';
import { Amount, Button, Disc, Eye, Help, Icon, Menu, Meter, Notice, Num, Row, Segmented, Stages, TokenMark, Usd, Veiled, lessMotion, useFail } from '../ui';
import { useWallet } from '../wallet';
import type { Activity, Holding, NetworksState, Scan, TokenInfo, TransferState } from '../wallet';
import { publicAddresses } from '../wallet/addresses';
import { amountOf, assetKey, holdingsOf, networksUsed, notCounted, tokenAt, unpriced, worthOf } from '../wallet/holdings';
import { entryKey } from '../wallet/nfts';
import { NftRow } from './Nfts';
import { OldMark, TokenNote, labelIn, stagesOf, transferParts } from './parts';
import { ActivityRow, claimed, dayOf } from './rows';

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

/** A transaction that the user must still see: one that runs, one that did not go through, or an approve whose make private is next. */
type Live = TransferState & { draft: NonNullable<TransferState['draft']> };

/** The transaction that runs, at the top of the activity. It opens the screen of the transaction. */
const Running = ({ state, labelOf, tokens, onOpen }: { state: Live; labelOf: (address: string) => string; tokens: TokenInfo[]; onOpen: () => void }) => {
  const parts = transferParts(state.draft, labelOf, tokens, state.approve);
  const failed = state.phase === 'failed';
  const next = state.phase === 'done';
  const head = failed ? (state.unclear ? 'No clear answer' : 'It did not go through') : next ? 'Next step' : 'In progress';
  return (
    <section aria-label={head}>
      <div className="sec">
        <h2>{head}</h2>
      </div>
      <div className={failed ? 'prog bad' : 'prog'} data-progress={state.phase}>
        <button type="button" className="prog-top" onClick={onOpen}>
          <Disc icon={parts.icon} />
          <span className="row-main">
            <span className="row-title">{parts.name}</span>
            <span className="row-meta">
              <Veiled unit={parts.token.symbol}>
                <Num value={state.approve ?? state.draft.amount} mark={false} />
              </Veiled>{' '}
              {parts.where}
            </span>
          </span>
          <span className="chev">
            <Icon name="chevronRight" size={16} />
          </span>
        </button>
        {failed ? (
          <p className="prog-note">
            {state.unclear ? 'It can still arrive: check the private balance before you send it again.' : `${state.activity ? 'It failed on the chain.' : 'Nothing left your wallet.'} Open it to try again.`}
          </p>
        ) : next ? (
          // `data-next`: the flow that the next step continues (the title of the row names it too), for the checks.
          <p className="prog-note" data-next={state.draft.kind}>
            Approved. Open it for the next step.
          </p>
        ) : (
          <Stages {...stagesOf(state, parts.proof)} />
        )}
      </div>
    </section>
  );
};

/**
 * The reads of the private balance that are not over: a network that failed, with a way to try again,
 * or the network that the wallet reads now. Nothing when each network is read.
 */
const Scans = ({ scans, networks }: { scans: Scan[]; networks: NetworksState['networks'] }) => {
  const wallet = useWallet();
  const fail = useFail();
  const name = (key: string): string => networks.find((n) => n.key === key)?.shortName ?? key;
  const failed = scans.filter((s) => s.status === 'failed');
  const reading = scans.find((s) => s.status === 'scanning') ?? scans.find((s) => s.status === 'waiting');
  if (!failed.length && !reading) return null;
  return (
    <div className="scans" data-scans={failed.length ? 'failed' : 'reading'}>
      {failed.map((s) => (
        <Notice key={s.network} tone="negative">
          The private balance on {name(s.network)} did not load. {s.error}{' '}
          <button type="button" className="link" onClick={() => void wallet.portfolio.refresh().catch(fail)}>
            Try again
          </button>
        </Notice>
      ))}
      {reading && (
        <div className="scan">
          <p className="caption">
            {reading.status === 'scanning' ? `Reading the private balance on ${name(reading.network)}` : `The private balance on ${name(reading.network)} waits for its read`}
          </p>
          <Meter value={reading.status === 'scanning' ? reading.progress : 0} label={`The read of the private balance on ${name(reading.network)}`} />
        </div>
      )}
    </div>
  );
};

/** The first reason of an old amount among some holdings. */
const oldOf = (holdings: Holding[]): string | undefined => holdings.find((h) => h.old)?.old;

/**
 * The frame keeps the list that shows and the chosen network: the search changes
 * them too. `network`: the key of a network, or an empty text for every network.
 */
export const Home = ({
  hidden,
  onHide,
  tab,
  onTab,
  network: chosen,
  onNetwork,
}: {
  hidden: boolean;
  onHide: () => void;
  tab: HomeTab;
  onTab: (tab: HomeTab) => void;
  network: string;
  onNetwork: (network: string) => void;
}) => {
  const wallet = useWallet();
  const nav = useNav();
  const { tokens, holdings, pending, loading, scans } = useStore(wallet.portfolio);
  const activity = useStore(wallet.activity);
  const { networks } = useStore(wallet.networks);
  const { accounts } = useStore(wallet.accounts);
  const { sites } = useStore(wallet.sites);
  const transfer = useStore(wallet.transfers);
  const nftState = useStore(wallet.nfts);
  const fail = useFail();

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
  const used = networksUsed(holdings, [...activity, ...nftState.nfts]);
  const network = used.has(chosen) ? chosen : ALL;
  const where = network ? { network } : {};
  const networkOptions = [
    { value: ALL, label: 'All networks', short: 'All', leading: <Icon name="globe" size={16} /> },
    ...networks.filter((n) => used.has(n.key)).map((n) => ({ value: n.key, label: n.shortName, leading: <i className="net-dot" style={{ background: n.color }} /> })),
  ];

  // A time to spend changes with the clock: home shows it again each half minute.
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!pending.length) return;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [pending.length]);

  const empty = holdings.length === 0 && pending.length === 0;
  // Before the first read ends, an empty wallet is not yet known to be empty.
  const reading = empty && loading;
  const waiting = pending.filter((p) => !network || p.network === network);
  // One row for each asset: a built-in token on several networks is one row, and a token that is not built in has its own.
  const held = [...new Map(tokens.map((t) => [assetKey(t), t])).entries()]
    .map(([key, t]) => ({
      key,
      token: t,
      held: amountOf(holdings, tokens, { asset: key, ...where }),
      worth: worthOf(holdings, tokens, { asset: key, ...where }),
      old: oldOf(holdingsOf(holdings, tokens, { asset: key, ...where })),
    }))
    .filter((t) => t.held !== '0')
    .sort((a, b) => b.worth - a.worth);
  const days = new Map<string, Activity[]>();
  // The rows of an unknown time are last: their group is last too.
  for (const a of activity.filter((a) => !network || a.network === network)) days.set(dayOf(a), [...(days.get(dayOf(a)) ?? []), a]);
  // A network whose private activity did not load: its rows can be old or missing.
  const unread = scans.filter((s) => s.history !== null && (!network || s.network === network));

  // The user can leave the screen of a transaction. Home then shows it: in the activity, and as a dot on that tab.
  const live: Live | null = transfer.draft && transfer.phase !== 'idle' && (transfer.phase !== 'done' || transfer.approve !== null) ? { ...transfer, draft: transfer.draft } : null;
  const stopped = live?.phase === 'failed';
  const tabs = TABS.map((t) => (t.value === 'activity' && live ? { ...t, signal: { label: stopped ? 'A transaction did not go through' : 'A transaction runs', bad: stopped } } : t));
  // Every address of the wallet has its name, also one that the list of the public addresses does not show.
  const addresses = publicAddresses(accounts, sites);
  const running = live && (!network || live.draft.network === network) ? <Running state={live} labelOf={labelIn(addresses)} tokens={tokens} onOpen={() => nav.go({ name: 'transfer' })} /> : null;
  /** The name of the other side of an activity, when it is one of the wallet's addresses. */
  const ownOf = (other?: string): string | undefined => addresses.find((a) => a.address.toLowerCase() === other?.toLowerCase())?.label;

  // An NFT is one row for each address that holds it: each address sends its own.
  const nfts = nftState.nfts.filter((x) => !network || x.network === network);
  const nftsReading = nftState.nfts.length === 0 && nftState.loading;
  const holderOf = (owner: string): string => addresses.find((a) => a.address.toLowerCase() === owner)?.label ?? owner;

  const lists: Record<HomeTab, ReactNode> = {
    tokens: empty ? (
      <>
        <div className="ghost">
          <i />
          {reading ? 'Reading your balances…' : 'Your tokens show here.'}
        </div>
        <div className="ghost">
          <i />
        </div>
        <div className="ghost">
          <i />
        </div>
      </>
    ) : held.length === 0 && waiting.length === 0 ? (
      <p className="list-note">No token on this network.</p>
    ) : (
      <>
        {held.map(({ key, token, held, worth, old }, i) => (
          <div key={key} style={nth(i + 4)}>
            <Row
              leading={<TokenMark symbol={token.symbol} builtIn={token.builtIn} />}
              title={token.name}
              meta={
                <>
                  {/* A list: rounded down with no mark. The sheet has the exact amount. */}
                  <Veiled unit={token.symbol}>
                    <Num value={held} round="down" mark={false} />
                  </Veiled>
                  {old && <OldMark reason={old} />}
                  {!token.builtIn && (
                    <>
                      <br />
                      <TokenNote token={token} />
                    </>
                  )}
                </>
              }
              // A token with no price has no dollar value.
              trailing={
                token.price === null ? undefined : (
                  <Veiled>
                    <Usd value={worth} round="down" />
                  </Veiled>
                )
              }
              onClick={() => nav.open({ token: key })}
            />
          </div>
        ))}
        {waiting.length > 0 && (
          <section aria-label="Not spendable yet" data-pending>
            <div className="sec">
              <h2>Not spendable yet</h2>
            </div>
            {waiting.map((p) => {
              const token = tokenAt(tokens, p.network, p.token);
              return (
                <Row
                  key={`${p.network} ${p.token}`}
                  leading={<TokenMark symbol={token.symbol} builtIn={token.builtIn} />}
                  title={token.name}
                  meta={etaText(p.readyAt, now) ?? 'Waits for proof of innocence'}
                  trailing={
                    <Veiled unit={token.symbol}>
                      <Num value={p.amount} round="down" mark={false} />
                    </Veiled>
                  }
                />
              );
            })}
          </section>
        )}
      </>
    ),
    nfts: (
      <>
        {nftState.error && (
          <div className="scans" data-nfts="failed">
            <Notice tone="negative">{nftState.error}</Notice>
          </div>
        )}
        {nftsReading ? (
          <>
            <div className="ghost">
              <i />
              Reading your NFTs…
            </div>
            <div className="ghost">
              <i />
            </div>
          </>
        ) : nftState.nfts.length === 0 ? (
          <div className="void">
            <Eye size={48} still shut={0.375} />
            <h2>No NFTs yet</h2>
            <p>An NFT that comes to your accounts shows here.</p>
          </div>
        ) : nfts.length === 0 ? (
          <p className="list-note">No NFT on this network.</p>
        ) : (
          nfts.map((x, i) => (
            <div key={entryKey(x)} style={nth(i + 4)}>
              <NftRow nft={x} holder={holderOf(x.owner)} onClick={() => nav.open({ nft: entryKey(x) })} />
            </div>
          ))
        )}
      </>
    ),
    activity:
      days.size === 0 && !running && !unread.length ? (
        <p className="list-note">{activity.length === 0 ? 'No activity yet.' : 'Nothing on this network yet.'}</p>
      ) : (
        <>
          {unread.length > 0 && (
            <div className="scans" data-history="failed">
              {unread.map((s) => (
                <Notice key={s.network} tone="negative">
                  The private activity on {networks.find((n) => n.key === s.network)?.shortName ?? s.network} did not load. {s.history}{' '}
                  <button type="button" className="link" onClick={() => void wallet.portfolio.refresh().catch(fail)}>
                    Try again
                  </button>
                </Notice>
              ))}
            </div>
          )}
          {running}
          {[...days].map(([name, rows]) => (
            <section key={name} aria-label={name}>
              <div className="sec">
                <h2>{name}</h2>
              </div>
              {rows.map((a) => (
                <ActivityRow key={a.id} activity={a} grouped own={claimed(a) ? undefined : ownOf(a.counterparty)} onClick={() => nav.open({ activity: a.id })} />
              ))}
            </section>
          ))}
        </>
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
      {/* What the user has: rounded down. A total of a million or more has all its digits on hover. */}
      <p className="total-line">
        <span className="total-wrap" title={total >= 1_000_000 ? usd(total, 'down', true) : undefined}>
          <Amount className="total">{usd(step < 2 ? 0 : step === 2 ? counted : total, 'down')}</Amount>
          {/* What the total does not count: information, behind the "?" at its end. */}
          {notCounted(unpriced(holdings, tokens)) && (
            <span className="total-note">
              <Help name="Not in the total">{notCounted(unpriced(holdings, tokens))}</Help>
            </span>
          )}
        </span>
      </p>
      {empty && !reading && (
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
      <Scans scans={scans} networks={networks} />
      <div className="tabrow stag" style={nth(3)}>
        <Segmented label="Lists" options={tabs} value={tab} onChange={onTab} />
        <Menu label="Network" options={networkOptions} value={network} onChange={onNetwork} />
      </div>
      <div ref={list} data-list={tab}>
        {lists[tab]}
      </div>
      {tab === 'tokens' && !reading && <Row leading={<Disc icon="plus" />} title="Add a token" meta="By its contract" onClick={() => nav.go({ name: 'add-token', ...(network && { network }) })} />}
      {tab === 'nfts' && !nftsReading && <Row leading={<Disc icon="plus" />} title="Add an NFT" meta="By its contract and token ID" onClick={() => nav.go({ name: 'add-nft', ...(network && { network }) })} />}
      <div className="tail" />
    </div>
  );
};
