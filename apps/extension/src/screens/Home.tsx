/** Home: Endy, the total, the three actions, and the lists with the network selector. */
import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { motion, usd, type WalletPalette } from '@ender/design';
import { useStore } from '@ender/react';
import { etaText } from '@ender/sdk';

import { useNav } from '../nav';
import { WebEndy } from './WebEndy';
import { Amount, Button, Disc, FADE, Help, Icon, Menu, Notice, Num, Row, Segmented, Stages, TokenMark, Trace, Usd, Veiled, lessMotion, useCount, useFail, useLandscape, useWide } from '../ui';
import { NetworkIcon } from '../ui/NetworkIcon';
import { PRIVATE, useWallet } from '../wallet';
import type { Activity, Holding, TokenInfo, TransferState } from '../wallet';
import { publicAddresses } from '../wallet/addresses';
import { amountOf, assetKey, firstPublic, holdingsOf, networksUsed, notCounted, tokenAt, unpriced, worthOf, worthText } from '../wallet/holdings';
import { entryKey } from '../wallet/nfts';
import { NftRow } from './Nfts';
import { BlockedHelp, OldMark, TokenNote, labelIn, stagesOf, transferParts } from './parts';
import { Way } from './Receive';
import { ActivityRow, claimed, dayOf } from './rows';

const TABS = [
  { value: 'tokens', label: 'Tokens' },
  { value: 'nfts', label: 'NFTs' },
  { value: 'activity', label: 'Activity' },
] as const;
export type HomeTab = (typeof TABS)[number]['value'];

/** "BSC", "BSC and Polygon", "Ethereum, BSC, and Polygon". */
const AND = new Intl.ListFormat('en');

/** The network selector's value for every network. */
const ALL = '';

const REST_COMES = 110;
const SETTLED = 1050;
const COUNT = 760;
/** The time of the count when the total changes after the first show. */
const CHANGE = 700;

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
            {state.unclear ? 'It can still arrive: the activity shows the result.' : `${state.activity ? 'It failed on the chain.' : 'Nothing left your wallet.'} Open it to try again.`}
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
 * A wallet that a passkey opens, with something to lose and no written phrase. It blocks nothing:
 * "Later" hides it until the next unlock (home is new then).
 */
const SavePhrase = ({ synced, onLater }: { synced: boolean; onLater: () => void }) => {
  const nav = useNav();
  return (
    <section className="next-card" data-next-card="phrase" aria-label="Save your recovery phrase">
      <h2>Save your recovery phrase</h2>
      <p>{synced ? 'If your passkey is deleted' : 'If you lose this device'}, these 12 words are the only way back to your funds.</p>
      <div>
        <Button onClick={() => nav.go({ name: 'security', phrase: true })}>Show the words</Button>
        <Button variant="secondary" onClick={onLater}>
          Later
        </Button>
      </div>
    </section>
  );
};

/** The user keeps the first deposit public: home does not ask again. A new wallet starts without it. */
export const KEEP_PUBLIC = 'ender.keepPublic';

/** The first deposit is public. This wallet's reason is to change that, and the user decides: both ways are here, with the cost and the wait. */
const FirstDeposit = ({ deposit: { holding, token } }: { deposit: NonNullable<ReturnType<typeof firstPublic>> }) => {
  const nav = useNav();
  const [kept, setKept] = useState(() => localStorage.getItem(KEEP_PUBLIC) === '1');
  if (kept) return null;
  return (
    <section className="next-card" data-next-card="private" aria-label="Your deposit is public">
      <h2>
        Your{' '}
        <Veiled unit={token.symbol}>
          <Num value={holding.amount} round="down" mark={false} />
        </Veiled>{' '}
        is public
      </h2>
      <p>Anyone can see it. To make it private, RAILGUN takes 0.25%, and its check can take an hour before you can spend it.</p>
      <div>
        <Button onClick={() => nav.go({ name: 'move', to: 'private', token: assetKey(token), address: holding.owner })}>Make it private</Button>
        <Button
          variant="secondary"
          onClick={() => {
            localStorage.setItem(KEEP_PUBLIC, '1');
            setKept(true);
          }}
        >
          Keep it public
        </Button>
      </div>
    </section>
  );
};

/** What to do with a new, empty wallet. */
const GetStarted = ({ phrase }: { phrase: boolean }) => {
  const nav = useNav();
  return (
    <section className="get-started" aria-label="Get started">
      <h2>Get started</h2>
      <div className="ways">
        <Way icon="receive" title="Add funds" meta="From an exchange or another wallet." onClick={() => nav.go({ name: 'add-funds' })} />
        <Way icon="shield" title="Make them private" meta="After your first deposit." disabled onClick={() => {}} />
        {phrase && <Way icon="words" title="Save your recovery phrase" meta="Your backup if you lose your passkey." onClick={() => nav.go({ name: 'security', phrase: true })} />}
      </div>
    </section>
  );
};

/** The first reason of an old amount among some holdings. */
const oldOf = (holdings: Holding[]): string | undefined => holdings.find((h) => h.old)?.old;

/**
 * The frame keeps the list that shows and the chosen network: the search changes
 * them too. `network`: the key of a network, or an empty text for every network.
 */
export const Home = ({
  palette,
  hidden,
  onHide,
  tab,
  onTab,
  network: chosen,
  onNetwork,
}: {
  palette?: WalletPalette;
  hidden: boolean;
  onHide: () => void;
  tab: HomeTab;
  onTab: (tab: HomeTab) => void;
  network: string;
  onNetwork: (network: string) => void;
}) => {
  const wallet = useWallet();
  const nav = useNav();
  const { tokens, allTokens, holdings, pending, blocked, loading, scans, unread: notRead } = useStore(wallet.portfolio);
  const { mode } = useStore(wallet.rpc);
  const { passkey } = useStore(wallet.vault);
  const activity = useStore(wallet.activity);
  const { networks } = useStore(wallet.networks);
  const { accounts, privateAddress } = useStore(wallet.accounts);
  const landscape = useLandscape(privateAddress, useWide() ? 'panorama' : 'home', palette);
  const { sites } = useStore(wallet.sites);
  const transfer = useStore(wallet.transfers);
  const nftState = useStore(wallet.nfts);
  const fail = useFail();

  // Stage the list once on unlock, never on a return from another page.
  const [step, setStep] = useState<'pre' | 'show' | 'settled'>(() => lessMotion() ? 'settled' : 'pre');
  const total = worthOf(holdings, tokens);
  const privateTotal = worthText(holdings, tokens, { side: 'private' });
  // The total in view: it counts up from 0 at the first show, and from the old total at each change after it.
  const counted = useCount(step === 'pre' ? 0 : total, step === 'settled' ? CHANGE : COUNT);
  useEffect(() => {
    if (step === 'settled') return;
    const timers = [setTimeout(() => setStep('show'), REST_COMES), setTimeout(() => setStep('settled'), SETTLED)];
    return () => timers.forEach(clearTimeout);
    // Once, at the first show.
  }, []);

  // The list of a tab comes in from the side of its tab.
  const list = useRef<HTMLDivElement>(null);
  const shown = useRef(tab);
  useEffect(() => {
    if (shown.current === tab) return;
    const from = TABS.findIndex((t) => t.value === tab) > TABS.findIndex((t) => t.value === shown.current) ? 20 : -20;
    shown.current = tab;
    if (lessMotion()) list.current?.animate([{ opacity: 0 }, {}], { duration: FADE });
    else list.current?.animate([{ opacity: 0, transform: `translateX(${from}px)` }, {}], { duration: 260, easing: `cubic-bezier(${motion.ease.join(',')})` });
  }, [tab]);

  // The selector has each network that the wallet has something on. It is a filter on the lists, not on the total.
  const used = networksUsed(holdings, [...activity, ...nftState.nfts]);
  const network = used.has(chosen) && networks.some((n) => n.key === chosen) ? chosen : ALL;
  const where = network ? { network } : {};
  const networkOptions = [
    { value: ALL, label: 'All networks', short: 'All', leading: <Icon name="globe" size={16} /> },
    ...networks.filter((n) => used.has(n.key)).map((n) => ({ value: n.key, label: n.shortName, leading: <NetworkIcon network={n} size={18} /> })),
  ];

  // A time to spend changes with the clock: home shows it again each half minute.
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!pending.length) return;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [pending.length]);

  const empty = holdings.length === 0 && pending.length === 0 && blocked.length === 0;
  // Test funds are nothing to lose.
  const hasFunds = [...holdings, ...pending, ...blocked, ...nftState.nfts].some((x) => !networks.find((n) => n.key === x.network)?.isTestnet);
  const unsaved = !!passkey && !passkey.saved;
  const [later, setLater] = useState(false);
  // Only until the wallet has had something private: the user knows it then.
  const wasPrivate = pending.length > 0 || blocked.length > 0 || holdings.some((h) => h.owner === PRIVATE) || activity.some((a) => a.kind === 'shield');
  const deposit = wasPrivate ? null : firstPublic(holdings, tokens, networks, accounts.map((a) => a.address));
  const nameOf = (key: string): string => networks.find((n) => n.key === key)?.shortName ?? key;
  // The networks whose public balances did not load. The mixnet can be the cause: then it is one problem, not one for each network.
  const failed = notRead.filter((u) => !network || u.network === network);
  const silent = failed.filter((u) => !u.mixnet).map((u) => nameOf(u.network));
  const offline = failed.some((u) => u.mixnet);
  const mixnet = mode === 'nym' ? 'Nym' : 'Nox';
  const waiting = pending.filter((p) => !network || p.network === network);
  const refused = blocked.filter((b) => !network || b.network === network);
  // One row for each asset: a built-in token on several networks is one row, and a token that is not built in has its own.
  const held = [...new Map(tokens.map((t) => [assetKey(t), t])).entries()]
    .map(([key, t]) => ({
      key,
      token: t,
      held: amountOf(holdings, tokens, { asset: key, ...where }),
      worth: worthOf(holdings, tokens, { asset: key, ...where }),
      privatePart: amountOf(holdings, tokens, { asset: key, ...where, side: 'private' }) !== '0',
      publicPart: amountOf(holdings, tokens, { asset: key, ...where, side: 'public' }) !== '0',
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
  const running = live && (!network || live.draft.network === network) ? <Running state={live} labelOf={labelIn(addresses)} tokens={allTokens} onOpen={() => nav.go({ name: 'transfer' })} /> : null;
  /** The name of the other side of an activity, when it is one of the wallet's addresses. */
  const ownOf = (other?: string): string | undefined => addresses.find((a) => a.address.toLowerCase() === other?.toLowerCase())?.label;

  // An NFT is one row for each address that holds it: each address sends its own.
  const nfts = nftState.nfts.filter((x) => !network || x.network === network);
  const holderOf = (owner: string): string => addresses.find((a) => a.address.toLowerCase() === owner)?.label ?? owner;

  const lists: Record<HomeTab, ReactNode> = {
    // A list with nothing in it is one line, the same on each tab. It does not wait for the networks: what a read finds then shows.
    tokens: held.length === 0 && waiting.length === 0 && refused.length === 0 ? (
      !loading && <p className="list-note">{empty ? 'No tokens yet.' : 'No tokens on this network.'}</p>
    ) : (
      <>
        {held.map(({ key, token, held, worth, old, privatePart, publicPart }, i) => (
          <Trace key={key} of={held} style={nth(i + 4)}>
            <Row
              leading={<TokenMark symbol={token.symbol} builtIn={token.builtIn} />}
              title={token.isTestnet ? `${token.name} · Testnet` : token.name}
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
              trailing={token.price !== null && <Veiled><Usd value={worth} round="down" /></Veiled>}
              trailingMeta={
                <span className="holding-kind">
                  <Icon name={privatePart ? 'shield' : 'globe'} size={12} />
                  {privatePart ? (publicPart ? 'Mixed' : 'Private') : 'Public'}
                </span>
              }
              onClick={() => nav.open({ token: key })}
            />
          </Trace>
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
        {refused.length > 0 && (
          <section aria-label="Blocked" data-blocked>
            <div className="sec">
              <h2>
                Blocked <BlockedHelp />
              </h2>
            </div>
            {refused.map((b) => {
              const token = tokenAt(tokens, b.network, b.token);
              return (
                <Row
                  key={`${b.network} ${b.token}`}
                  leading={<TokenMark symbol={token.symbol} builtIn={token.builtIn} />}
                  title={token.name}
                  meta="Proof of innocence refused it"
                  trailing={
                    <Veiled unit={token.symbol}>
                      <Num value={b.amount} round="down" mark={false} />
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
        {nfts.length === 0 ? (
          !nftState.loading && !nftState.error && <p className="list-note">{nftState.nfts.length === 0 ? 'No NFTs yet.' : 'No NFTs on this network.'}</p>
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
        <p className="list-note">{activity.length === 0 ? 'No activity yet.' : 'No activity on this network.'}</p>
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
    <div className={`home${step === 'pre' ? ' pre' : ''}${step === 'settled' ? ' settled' : ''}`}>
      <div className="scenery landscape" style={landscape}>
        {__WEB__ ? <WebEndy /> : <button type="button" className="endy" aria-label="Say hello to Endy" onClick={(event) => {
          if (!lessMotion()) event.currentTarget.animate(
            [{ transform: 'none' }, { transform: 'translateY(-9px) rotate(-10deg)' }, { transform: 'rotate(5deg)' }, { transform: 'none' }],
            { duration: 560, easing: 'ease-in-out' },
          );
        }} />}
        <button type="button" className="balance-toggle" aria-pressed={hidden} aria-label={hidden ? 'Show the balances' : 'Hide the balances'} onClick={onHide}>
          Total balance <Icon name="show" size={16} />
        </button>
        {/* What the user has: rounded down. A total of a million or more has all its digits on hover. */}
        {/* `data-counts`: the total in view is not yet the total, because it counts. */}
        <p className="total-line" data-counts={counted !== total || undefined}>
          <span className="total-wrap" title={!hidden && total >= 1_000_000 ? usd(total, 'down', true) : undefined}>
            <Amount className="total">{worthText(holdings, tokens) === null ? '—' : usd(counted, 'down')}</Amount>
            {/* What the total does not count: information, behind the "?" at its end. */}
            {notCounted(unpriced(holdings, tokens)) && (
              <span className="total-note">
                <Help name="Not in the total">{notCounted(unpriced(holdings, tokens))}</Help>
              </span>
            )}
          </span>
        </p>
        {!empty && (
          <span className="private-total"><Icon name="shield" size={14} /><Veiled>{privateTotal ?? '—'}</Veiled> private</span>
        )}
      </div>
      <div className="acts">
        <Button variant={empty ? 'secondary' : 'primary'} icon="send" className="stag" style={nth(0)} onClick={() => nav.go({ name: 'send' })}>
          Send
        </Button>
        {/* An empty wallet has one thing to do. */}
        <Button variant={empty ? 'primary' : 'secondary'} icon="receive" className="stag" style={nth(1)} onClick={() => nav.go({ name: empty ? 'add-funds' : 'receive' })}>
          {empty ? 'Add funds' : 'Receive'}
        </Button>
        <Button variant="secondary" icon="swap" className="stag" style={nth(2)} onClick={() => nav.go({ name: 'swap' })}>
          Swap
        </Button>
      </div>
      {/* One thing at a time: the phrase first, as it is what a user can lose. */}
      {unsaved && hasFunds && !later ? <SavePhrase synced={passkey.synced} onLater={() => setLater(true)} /> : deposit ? <FirstDeposit deposit={deposit} /> : empty && !loading && activity.length === 0 ? <GetStarted phrase={unsaved} /> : null}
      {/* The reads of the private balance, and the ones that failed, are in the notifications (the top bar). */}
      <div className="tabrow stag" style={nth(3)}>
        <Segmented label="Lists" options={tabs} value={tab} onChange={onTab} />
        <Menu label="Network" options={networkOptions} value={network} onChange={onNetwork} />
      </div>
      {tab === 'tokens' && failed.length > 0 && (
        <div className="scans" data-balances="failed">
          {[
            offline && `${mixnet} is not connected, so your public balances did not load.`,
            silent.length > 0 && `${AND.format(silent)} ${silent.length > 1 ? 'are' : 'is'} not answering${mode === 'direct' ? '' : ` through ${mixnet}`}. Your public balances there can be missing or old.`,
          ].map((text) => text && (
            <Notice key={text} tone="negative">
              {text}{' '}
              <button type="button" className="link" onClick={() => void wallet.portfolio.refresh().catch(fail)}>
                Try again
              </button>
            </Notice>
          ))}
        </div>
      )}
      <div ref={list} data-list={tab}>
        {lists[tab]}
      </div>
      {tab === 'tokens' && <Row leading={<Disc icon="plus" />} title="Add a token" meta="By its contract" onClick={() => nav.go({ name: 'add-token', ...(network && { network }) })} />}
      {tab === 'nfts' && <Row leading={<Disc icon="plus" />} title="Add an NFT" meta="By its contract and token ID" onClick={() => nav.go({ name: 'add-nft', ...(network && { network }) })} />}
      <div className="tail" />
    </div>
  );
};
