/**
 * A payment. The form asks one thing at a time: to whom, then from where, then how much. The review
 * is a sheet, and the transaction has its own screen (`Transfer`).
 */
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { addressKind, amount, chainShowsSend, day, parseAmount, short, usd } from '@ender/design';
import { useStore } from '@ender/react';

import { useNav } from '../nav';
import { assetOf, paidText, paidTo, receiversOf, sameReceiver, sourceFor, sourcesOf, tokensFor } from '../send';
import type { Asset, Source } from '../send';
import { Button, Disc, Fact, Icon, IconButton, Notice, Row, Sheet, Sigil, TokenMark, lessMotion } from '../ui';
import { PRIVATE, useWallet } from '../wallet';
import type { SendDraft } from '../wallet';
import { listedAddresses } from '../wallet/addresses';
import { Screen } from './parts';

const KIND = { private: 'A private address', public: 'A public address', name: 'A name for a public address' } as const;
const SHEETS = { source: 'Pay from', asset: 'Token', review: 'Check the payment' } as const;

/** A text that can still become an address or a name: the user is typing it. */
const UNFINISHED = /^(0x[0-9a-fA-F]{0,40}|0zk[0-9a-z]*|[a-z0-9-]+(\.[a-z0-9-]*)*)$/i;

/** A number for the amount field: at most `places` decimals, and no zeros at its end. */
const plain = (value: number, places: number): string => String(Number(value.toFixed(places)));

/** When the wallet paid a receiver last, for the end of a sentence. */
const onDay = (at: number): string => {
  const name = day(at);
  return name === 'Today' || name === 'Yesterday' ? name.toLowerCase() : `on ${name}`;
};

const mark = (
  <span className="mark" role="img" aria-label="Chosen">
    <Icon name="check" size={18} />
  </span>
);

/**
 * What the form has at its start: a receiver, a token, the owner that pays (`from`: the private
 * balance or a public address), or a whole payment to check again (`again`).
 */
export const Send = ({ token: wantToken, to: wantTo, from: wantOwner, again }: { token?: string; to?: string; from?: string; again?: SendDraft }) => {
  const wallet = useWallet();
  const nav = useNav();
  const { tokens, holdings } = useStore(wallet.portfolio);
  const { accounts } = useStore(wallet.accounts);
  const { sites } = useStore(wallet.sites);
  const { networks } = useStore(wallet.networks);
  const activity = useStore(wallet.activity);
  const transfer = useStore(wallet.transfers);

  const addresses = listedAddresses(accounts, sites, holdings);
  const sources = sourcesOf(holdings, tokens, addresses);
  // The choices at the start. After that, the user's.
  const [first] = useState(() => {
    const owner = again ? (again.from === 'private' ? PRIVATE : again.address) : wantOwner;
    const source = sourceFor(sources, { owner, token: again?.token ?? wantToken });
    return { owner: source?.owner ?? PRIVATE, asset: assetOf(source?.assets ?? [], { token: again?.token ?? wantToken, network: again?.network }) };
  });
  const [to, setTo] = useState(again?.to ?? wantTo ?? '');
  const [owner, setOwner] = useState(first.owner);
  const [chosen, setChosen] = useState<{ token: string; network: string } | undefined>(first.asset);
  const [unit, setUnit] = useState<'usd' | 'token'>(again ? 'token' : 'usd');
  const [text, setText] = useState(again ? plain(again.amount, 18) : '');
  // "Max": the whole of what the source has, to its last unit, whatever the field shows.
  const [max, setMax] = useState(false);
  const [sheet, setSheet] = useState<keyof typeof SHEETS | null>(again ? 'review' : null);
  // The network of the token list: none is all of them.
  const [only, setOnly] = useState('');
  const amountInput = useRef<HTMLInputElement>(null);
  const line = useRef<HTMLDivElement>(null);

  const source: Source | undefined = sources.find((s) => s.owner === owner) ?? sources[0];
  const asset = assetOf(source?.assets ?? [], chosen);
  const secret = source?.owner === PRIVATE;
  const side = secret ? 'private' : 'public';
  const networkName = (key: string): string => networks.find((n) => n.key === key)?.shortName ?? key;

  const receiver = to.trim();
  const kind = addressKind(receiver);
  const own = addresses.find((a) => sameReceiver(a.address, receiver));
  const paid = paidTo(activity, receiver);
  // A public address cannot pay itself.
  const self = !!kind && !secret && !!source && sameReceiver(source.owner, receiver);

  const price = tokens.find((t) => t.symbol === asset?.token)?.price ?? 0;
  // A token without a price has no amount in dollars.
  const inUsd = unit === 'usd' && price > 0;
  const typed = parseAmount(text);
  const count = !asset ? 0 : max ? asset.amount : typed === null ? 0 : inUsd ? tokensFor(typed, price) : typed;
  const worth = !asset ? 0 : max ? asset.worth : count * price;
  const wrong = text.trim() !== '' && typed === null;
  const over = !!asset && count > asset.amount * (1 + 1e-9);
  const ready = !!kind && !self && !!asset && count > 0 && !over && !wrong;
  // One transaction at a time.
  const busy = transfer.phase === 'proving' || transfer.phase === 'sending';

  // The next thing to do gets the focus: the amount, when there is a receiver.
  const known = !!kind;
  useEffect(() => {
    if (known) amountInput.current?.focus({ preventScroll: true });
  }, [known]);
  // The amount shakes one time, when it goes above what the source has.
  useEffect(() => {
    if (over && !lessMotion()) line.current?.animate({ transform: ['none', 'translateX(-7px)', 'translateX(6px)', 'translateX(-4px)', 'translateX(3px)', 'none'] }, 340);
  }, [over]);

  const pickSource = (next: Source): void => {
    // The new source keeps the token if it has it. If not, the amount was for another token.
    const has = assetOf(next.assets, asset);
    if (has?.token !== asset?.token) setText('');
    setOwner(next.owner);
    setChosen(has);
    setMax(false);
    setSheet(null);
  };
  const pickAsset = (next: Asset): void => {
    if (next.token !== asset?.token) setText('');
    setChosen(next);
    setMax(false);
    setSheet(null);
  };
  /** The same amount, in the other unit. */
  const flip = (): void => {
    if (count > 0) setText(inUsd ? plain(count, 8) : worth.toFixed(2));
    setUnit(inUsd ? 'token' : 'usd');
    amountInput.current?.focus({ preventScroll: true });
  };
  const useAll = (): void => {
    if (!asset) return;
    setMax(true);
    setText(inUsd ? asset.worth.toFixed(2) : plain(asset.amount, 8));
  };
  const review = (e: FormEvent): void => {
    e.preventDefault();
    if (ready) setSheet('review');
  };
  const confirm = (): void => {
    if (!asset || !source || busy) return;
    wallet.transfers.send({ from: side, to: receiver, token: asset.token, amount: count, network: asset.network, ...(!secret && { address: source.owner }) });
    // The transaction has its own screen, and the form is over.
    nav.home({ name: 'transfer' });
  };

  const sourcePicture = (s: Source) => (s.owner === PRIVATE ? <Disc icon="shield" size={36} /> : <Sigil seed={s.owner} size={36} />);
  const receivers = receiversOf(activity).slice(0, 5);
  // The amount gets smaller as it gets longer. The "$" and the unit's name use room too.
  const letters = text.length + (inUsd ? 1 : Math.ceil((asset?.token.length ?? 0) / 2) + 1);
  const hint = receiver && !kind && !UNFINISHED.test(receiver) ? 'This is not an address or a name.' : self ? 'This address pays. Choose another receiver, or another source.' : null;
  const netsOfSource = [...new Set(source?.assets.map((a) => a.network))];
  const shown = (source?.assets ?? []).filter((a) => !only || a.network === only);

  return (
    <form style={{ display: 'contents' }} onSubmit={review}>
      <Screen
        name="send"
        title="Send"
        footer={
          kind && asset ? (
            <Button type="submit" size="lg" block disabled={!ready}>
              Review
            </Button>
          ) : undefined
        }
      >
        <h2 className="send-label">To</h2>
        <div className="send-card">
          {kind ? (
            <div className="to-row" data-to="chosen">
              <Sigil seed={receiver} size={36} />
              <span className="row-main">
                <span className="row-title">{own ? own.label : <span className="addr">{short(receiver)}</span>}</span>
                <span className="row-meta">{own ? `Your address · ${short(receiver)}` : `${KIND[kind]} · ${paidText(paid.times)}`}</span>
              </span>
              <IconButton icon="close" label="Change the receiver" onClick={() => setTo('')} />
            </div>
          ) : (
            <div className="to-row">
              <input
                className="to-input"
                type="text"
                aria-label="To"
                aria-invalid={hint ? true : undefined}
                aria-describedby="send-hint"
                placeholder="0zk…, 0x… or a name"
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                autoFocus
                value={to}
                onChange={(e) => setTo(e.currentTarget.value)}
              />
            </div>
          )}
        </div>
        <p id="send-hint" className={hint ? 'send-hint bad' : 'send-hint'} role={hint ? 'alert' : undefined}>
          {hint ?? (receiver && !kind ? 'Type the whole address, or a name such as mira.eth.' : '')}
        </p>

        {!receiver && (
          <>
            {receivers.length > 0 && (
              <section aria-label="Recent">
                <h2 className="send-label">Recent</h2>
                {receivers.map((r) => (
                  <Row
                    key={r}
                    leading={<Sigil seed={r} />}
                    title={<span className="addr">{short(r)}</span>}
                    meta={KIND[addressKind(r) ?? 'public']}
                    end={<span className="row-value dim">{paidText(paidTo(activity, r).times)}</span>}
                    onClick={() => setTo(r)}
                  />
                ))}
              </section>
            )}
            {addresses.length > 0 && (
              <section aria-label="Your addresses">
                <h2 className="send-label">Your addresses</h2>
                {addresses.map((a) => (
                  <Row key={a.address} leading={<Sigil seed={a.address} />} title={a.label} meta={<span className="mono">{short(a.address)}</span>} onClick={() => setTo(a.address)} />
                ))}
              </section>
            )}
          </>
        )}

        {kind && !asset && <p className="send-hint">The wallet has nothing to send. Receive a token first.</p>}
        {kind && asset && source && (
          <div className="send-rest">
            <h2 className="send-label">From</h2>
            <div className="send-card">
              <button type="button" className="pick" aria-haspopup="dialog" data-pick="source" onClick={() => setSheet('source')}>
                {sourcePicture(source)}
                <span className="row-main">
                  <span className="row-title">{source.label}</span>
                  {!secret && <span className="row-meta mono">{short(source.owner)}</span>}
                </span>
                <Icon name="chevronDown" size={16} />
              </button>
              <button type="button" className="pick" aria-haspopup="dialog" data-pick="asset" onClick={() => setSheet('asset')}>
                <TokenMark symbol={asset.token} size={36} />
                <span className="row-main">
                  <span className="row-title">{tokens.find((t) => t.symbol === asset.token)?.name ?? asset.token}</span>
                  <span className="row-meta">{networkName(asset.network)}</span>
                </span>
                <span className="bal">
                  {amount(asset.amount)} {asset.token}
                </span>
                <Icon name="chevronDown" size={16} />
              </button>
            </div>
            <div className={over || wrong ? 'amt bad' : 'amt'}>
              <div ref={line} className="amt-line" data-len={letters > 14 ? 'x' : letters > 10 ? 'l' : letters > 7 ? 'm' : 's'}>
                {inUsd && <span className="amt-cur">$</span>}
                <input
                  ref={amountInput}
                  className="amt-input"
                  type="text"
                  inputMode="decimal"
                  placeholder="0"
                  aria-label={inUsd ? 'Amount in dollars' : `Amount in ${asset.token}`}
                  aria-invalid={over || wrong ? true : undefined}
                  aria-describedby="send-note"
                  autoComplete="off"
                  value={text}
                  onChange={(e) => {
                    // Digits and the marks of a number only. `parseAmount` says if it is one.
                    setText(e.currentTarget.value.replace(/[^\d.,]/g, ''));
                    setMax(false);
                  }}
                />
                {!inUsd && <span className="amt-unit">{asset.token}</span>}
              </div>
              <div className="amt-tools">
                {price > 0 && (
                  <button type="button" className="tool" title={inUsd ? `Type the amount in ${asset.token}` : 'Type the amount in dollars'} data-tool="flip" onClick={flip}>
                    <Icon name="flip" size={14} />
                    {inUsd ? `${amount(count, 8)} ${asset.token}` : usd(worth)}
                  </button>
                )}
                <button type="button" className="tool" data-tool="max" onClick={useAll}>
                  Max
                </button>
              </div>
              <p id="send-note" className="amt-note" role="status">
                {wrong ? 'Type an amount, such as 0.5.' : over ? `${secret ? 'The private balance' : source.label} has ${amount(asset.amount)} ${asset.token} on ${networkName(asset.network)}.` : ''}
              </p>
            </div>
            <div className="send-facts">
              <Fact label="The chain shows">{chainShowsSend(side, kind)}</Fact>
              <div className="kvrow">
                <span className="k">Network fee</span>
                <span className="q">{wallet.transfers.fee(side)}</span>
              </div>
            </div>
          </div>
        )}
      </Screen>

      <Sheet title={sheet ? SHEETS[sheet] : ''} open={!!sheet} onClose={() => setSheet(null)}>
        {sheet === 'source' && (
          <div data-sheet="source">
            {sources.map((s) => {
              const receives = s.owner !== PRIVATE && sameReceiver(s.owner, receiver);
              return (
                <Row
                  key={s.owner}
                  leading={sourcePicture(s)}
                  title={s.label}
                  meta={s.owner === PRIVATE ? 'Hides who pays' : <span className="mono">{short(s.owner)}</span>}
                  end={
                    <>
                      <span className="row-value dim">{receives ? 'The receiver' : s.assets.length > 0 ? usd(s.worth) : 'Nothing to send'}</span>
                      {s.owner === source?.owner && mark}
                    </>
                  }
                  disabled={receives || s.assets.length === 0}
                  onClick={() => pickSource(s)}
                />
              );
            })}
          </div>
        )}
        {sheet === 'asset' && source && (
          <div data-sheet="asset">
            <p className="sheet-lead">What {secret ? 'the private balance' : source.label} has.</p>
            {netsOfSource.length > 1 && (
              <div className="chips">
                {['', ...netsOfSource].map((key) => (
                  <button key={key} type="button" className="chip-btn" aria-pressed={key === only} onClick={() => setOnly(key)}>
                    {key && <i className="net-dot" style={{ background: networks.find((n) => n.key === key)?.color }} />}
                    {key ? networkName(key) : 'All'}
                  </button>
                ))}
              </div>
            )}
            {shown.map((a) => (
              <Row
                key={`${a.token} ${a.network}`}
                leading={<TokenMark symbol={a.token} />}
                title={tokens.find((t) => t.symbol === a.token)?.name ?? a.token}
                meta={networkName(a.network)}
                trailing={`${amount(a.amount)} ${a.token}`}
                trailingMeta={usd(a.worth)}
                end={a.token === asset?.token && a.network === asset.network ? mark : undefined}
                onClick={() => pickAsset(a)}
              />
            ))}
          </div>
        )}
        {sheet === 'review' && kind && asset && source && (
          <div data-sheet="review">
            <p className="review-amt" data-len={amount(count, 18).length + asset.token.length > 10 ? 'l' : 's'}>
              {amount(count, 18)} <i>{asset.token}</i>
              {price > 0 && <small>{usd(worth)}</small>}
            </p>
            <div className="part">
              <div className="kvrow">
                <span className="k">To</span>
                <span className="q">{own ? `${own.label} · ${short(receiver)}` : <span className="mono">{short(receiver)}</span>}</span>
              </div>
              {!own && (
                <div className="kvrow">
                  <span className="k">Paid before</span>
                  <span className="q">{paid.last === null ? 'Never' : paid.times === 1 ? `One time, ${onDay(paid.last)}` : `${paid.times} times, last ${onDay(paid.last)}`}</span>
                </div>
              )}
              <div className="kvrow">
                <span className="k">From</span>
                <span className="q">
                  {source.label} · {networkName(asset.network)}
                </span>
              </div>
              <div className="kvrow">
                <span className="k">Network fee</span>
                <span className="q">{wallet.transfers.fee(side)}</span>
              </div>
            </div>
            <div className="part">
              <Fact label="The chain shows">{chainShowsSend(side, kind)}</Fact>
            </div>
            <div className="sheet-pad">
              {busy && <Notice>Another transaction runs. Wait until it is over.</Notice>}
              <Button size="lg" block disabled={busy || !ready} onClick={confirm}>
                Send {amount(count, 18)} {asset.token}
              </Button>
            </div>
          </div>
        )}
      </Sheet>
    </form>
  );
};
