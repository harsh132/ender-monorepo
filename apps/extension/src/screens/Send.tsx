/**
 * A payment. The form asks one thing at a time: to whom, then from where, then how much. The review
 * is a sheet, and the transaction has its own screen (`Transfer`).
 */
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { addressKind, addressKindText, chainShowsSend, day, exactAmount, paidText, short } from '@ender/design';
import { useStore } from '@ender/react';

import { useNav } from '../nav';
import { assetOf, paidTo, receiversOf, sameAsset, sameReceiver, sourceFor, wantOf } from '../send';
import type { Asset, Source, Want } from '../send';
import { Button, Fact, IconButton, Notice, Row, Sheet, Sigil } from '../ui';
import { PRIVATE, useWallet } from '../wallet';
import type { SendDraft } from '../wallet';
import { assetKey, tokenAt } from '../wallet/holdings';
import { AmountInput, AssetList, AssetPick, ReviewAmount, ReviewLine, SourceList, SourcePick, useAmount, useSources } from './form';
import { Screen } from './parts';

const SHEETS = { source: 'Pay from', asset: 'Token', review: 'Check the payment' } as const;

/** A text that can still become an address or a name: the user is typing it. */
const UNFINISHED = /^(0x[0-9a-fA-F]{0,40}|0zk[0-9a-z]*|[a-z0-9-]+(\.[a-z0-9-]*)*)$/i;

/** When the wallet paid a receiver last, for the end of a sentence. */
const onDay = (at: number): string => {
  const name = day(at);
  return name === 'Today' || name === 'Yesterday' ? name.toLowerCase() : `on ${name}`;
};

/**
 * What the form has at its start: a receiver, an asset (`token`: an `assetKey`), the owner that pays
 * (`from`: the private balance or a public address), or a whole payment to check again (`again`).
 */
export const Send = ({ token: wantToken, to: wantTo, from: wantOwner, again }: { token?: string; to?: string; from?: string; again?: SendDraft }) => {
  const wallet = useWallet();
  const nav = useNav();
  const activity = useStore(wallet.activity);
  const { sources, addresses, tokens, networkName, busy } = useSources();

  // The choices at the start. After that, the user's.
  const [first] = useState(() => {
    const owner = again ? (again.from === 'private' ? PRIVATE : again.address) : wantOwner;
    const want = again ? assetKey(tokenAt(tokens, again.network ?? '', again.token)) : wantToken;
    const source = sourceFor(sources, { owner, asset: want });
    return { owner: source?.owner ?? PRIVATE, asset: assetOf(source?.assets ?? [], { asset: want, network: again?.network }) };
  });
  const [to, setTo] = useState(again?.to ?? wantTo ?? '');
  const [owner, setOwner] = useState(first.owner);
  const [chosen, setChosen] = useState<Want | undefined>(wantOf(first.asset));
  const [sheet, setSheet] = useState<keyof typeof SHEETS | null>(again ? 'review' : null);
  const amountInput = useRef<HTMLInputElement>(null);

  const source: Source | undefined = sources.find((s) => s.owner === owner) ?? sources[0];
  const asset = assetOf(source?.assets ?? [], chosen);
  const secret = source?.owner === PRIVATE;
  const side = secret ? 'private' : 'public';
  const value = useAmount(source?.owner, asset, again?.amount);
  // The review is of an amount: when the amount starts again, the review is over.
  const amountGone = sheet === 'review' && value.count === null;
  useEffect(() => {
    if (amountGone) setSheet(null);
  }, [amountGone]);

  const receiver = to.trim();
  const kind = addressKind(receiver);
  const own = addresses.find((a) => sameReceiver(a.address, receiver));
  const paid = paidTo(activity, receiver);
  // A public address cannot pay itself.
  const self = !!kind && !secret && !!source && sameReceiver(source.owner, receiver);
  const ready = !!kind && !self && !!asset && value.count !== null && !value.over && !value.wrong;

  // The next thing to do gets the focus: the amount, when there is a receiver.
  const known = !!kind;
  useEffect(() => {
    if (known) amountInput.current?.focus({ preventScroll: true });
  }, [known]);

  const pickSource = (next: Source): void => {
    // The new source keeps the token if it has it. If not, the amount was for another token.
    const has = assetOf(next.assets, wantOf(asset));
    sameAsset(has, asset) ? value.keep(next.owner, has) : value.clear();
    setOwner(next.owner);
    setChosen(wantOf(has));
    setSheet(null);
  };
  const pickAsset = (next: Asset): void => {
    sameAsset(next, asset) ? value.keep(source?.owner, next) : value.clear();
    setChosen(wantOf(next));
    setSheet(null);
  };
  const review = (e: FormEvent): void => {
    e.preventDefault();
    if (ready) setSheet('review');
  };
  const confirm = (): void => {
    if (!asset || !source || value.count === null || busy) return;
    wallet.transfers.send({ from: side, to: receiver, token: asset.token.address, amount: value.count, network: asset.token.network, ...(!secret && { address: source.owner }) });
    // The transaction has its own screen, and the form is over.
    nav.home({ name: 'transfer' });
  };

  const receivers = receiversOf(activity).slice(0, 5);
  const hint = receiver && !kind && !UNFINISHED.test(receiver) ? 'This is not an address or a name.' : self ? 'This address pays. Choose another receiver, or another source.' : null;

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
                <span className="row-meta">{own ? `Your address · ${short(receiver)}` : `${addressKindText[kind]} · ${paidText(paid.times)}`}</span>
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
                    meta={addressKindText[addressKind(r) ?? 'public']}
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
              <SourcePick source={source} onClick={() => setSheet('source')} />
              <AssetPick asset={asset} onClick={() => setSheet('asset')} />
            </div>
            <AmountInput value={value} asset={asset} holder={secret ? 'The private balance' : source.label} inputRef={amountInput} />
            <div className="send-facts">
              <Fact label="The chain shows">{chainShowsSend(side, kind)}</Fact>
              <ReviewLine label="Network fee">{wallet.transfers.fee(side)}</ReviewLine>
            </div>
          </div>
        )}
      </Screen>

      <Sheet title={sheet ? SHEETS[sheet] : ''} open={!!sheet} onClose={() => setSheet(null)}>
        {sheet === 'source' && (
          <SourceList sources={sources} chosen={source?.owner} why={(s) => (s.owner !== PRIVATE && sameReceiver(s.owner, receiver) ? 'The receiver' : undefined)} onPick={pickSource} />
        )}
        {sheet === 'asset' && source && <AssetList source={source} chosen={asset} onPick={pickAsset} />}
        {sheet === 'review' && kind && asset && source && (
          <div data-sheet="review">
            <ReviewAmount count={value.count ?? '0'} token={asset.token} worth={value.worth} />
            <div className="part">
              <ReviewLine label="To">{own ? `${own.label} · ${short(receiver)}` : <span className="mono">{short(receiver)}</span>}</ReviewLine>
              {!own && <ReviewLine label="Paid before">{paid.last === null ? 'Never' : paid.times === 1 ? `One time, ${onDay(paid.last)}` : `${paid.times} times, last ${onDay(paid.last)}`}</ReviewLine>}
              <ReviewLine label="From">
                {source.label} · {networkName(asset.token.network)}
              </ReviewLine>
              <ReviewLine label="Network fee">{wallet.transfers.fee(side)}</ReviewLine>
            </div>
            <div className="part">
              <Fact label="The chain shows">{chainShowsSend(side, kind)}</Fact>
            </div>
            <div className="sheet-pad">
              {busy && <Notice>Another transaction runs. Wait until it is over.</Notice>}
              <Button size="lg" block disabled={busy || !ready} onClick={confirm}>
                Send {exactAmount(value.count ?? '0')} {asset.token.symbol}
              </Button>
            </div>
          </div>
        )}
      </Sheet>
    </form>
  );
};
