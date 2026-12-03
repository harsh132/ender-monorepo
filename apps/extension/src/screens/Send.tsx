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
import { Button, Fact, IconButton, Notice, Row, Sheet, Sigil, useFail } from '../ui';
import { NotYet, PRIVATE, useWallet } from '../wallet';
import type { Review, SendDraft } from '../wallet';
import { assetKey, tokenAt } from '../wallet/holdings';
import { AmountInput, AssetList, AssetPick, ReviewAmount, ReviewLine, SourceList, SourcePick, arrivesOf, feeText, useAmount, useSources } from './form';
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
  const { sources, addresses, addressOf, tokens, networkName, busy } = useSources();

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
  const [sheet, setSheet] = useState<keyof typeof SHEETS | null>(null);
  const amountInput = useRef<HTMLInputElement>(null);
  const fail = useFail();
  /** The check of the payment for its review, with the draft that it is for: `review` or the error, in words for the user. */
  const [checked, setChecked] = useState<{ key: string; review?: Review; problem?: string } | null>(null);
  const [checking, setChecking] = useState<string | null>(null);

  const source: Source | undefined = sources.find((s) => s.owner === owner) ?? sources[0];
  const asset = assetOf(source?.assets ?? [], chosen);
  const secret = source?.owner === PRIVATE;
  const side = secret ? 'private' : 'public';
  const value = useAmount(source?.owner, asset, again?.amount);

  const receiver = to.trim();
  const kind = addressKind(receiver);
  const own = addresses.find((a) => sameReceiver(a.address, receiver));
  const paid = paidTo(activity, receiver);
  // A public address cannot pay itself.
  const self = !!kind && !secret && !!source && sameReceiver(source.owner, receiver);
  const ready = !!kind && !self && !!asset && value.count !== null && !value.over && !value.wrong;
  const draft: SendDraft | null =
    ready && asset && source && value.count !== null
      ? { from: side, to: receiver, token: asset.token.address, amount: value.count, network: asset.token.network, ...(!secret && { address: source.owner }), ...(value.max && { max: true }) }
      : null;
  const key = JSON.stringify(draft);
  // A review is of one draft: when the receiver, the source, the token or the amount changes, it is over.
  const review = checked?.key === key ? checked.review : undefined;
  const problem = checked?.key === key ? checked.problem : undefined;
  const reviewGone = sheet === 'review' && !review;
  useEffect(() => {
    if (reviewGone) setSheet(null);
  }, [reviewGone]);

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
  /**
   * The check of the payment: the receiver (a name gives its address now), the balance with the fee,
   * and the fee. A fault shows in the form; a payment that the wallet cannot make yet, in a toast.
   */
  const check = (): void => {
    if (!draft || checking === key) return;
    setChecking(key);
    wallet.transfers
      .review({ kind: 'send', ...draft })
      .then(
        (r) => {
          setChecked({ key, review: r });
          setSheet('review');
        },
        (e: unknown) => {
          if (e instanceof NotYet) fail(e);
          else setChecked({ key, problem: e instanceof Error ? e.message : String(e) });
        },
      )
      .finally(() => setChecking((k) => (k === key ? null : k)));
  };
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    check();
  };
  // A payment to try again opens at its review.
  const checkAgain = useRef(!!again);
  useEffect(() => {
    if (!checkAgain.current || !draft) return;
    checkAgain.current = false;
    check();
  });
  const confirm = (): void => {
    if (!review || busy) return;
    // The transaction has its own screen, and the form is over.
    wallet.transfers.send(review.id).then(() => nav.home({ name: 'transfer' }), fail);
  };
  const native = asset && tokens.find((t) => t.network === asset.token.network && t.address === null);
  // The account that pays the network fee of a payment from the private balance: the chain links it.
  const payer = secret && review?.from ? (addressOf(review.from)?.label ?? short(review.from)) : undefined;
  // A name can give a 0zk address: the review says what it pays.
  const paysTo = review?.kind === 'transfer' ? 'private' : kind;

  const receivers = receiversOf(activity).slice(0, 5);
  const hint = receiver && !kind && !UNFINISHED.test(receiver) ? 'This is not an address or a name.' : self ? 'This address pays. Choose another receiver, or another source.' : null;

  return (
    <form style={{ display: 'contents' }} onSubmit={submit}>
      <Screen
        name="send"
        title="Send"
        footer={
          kind && asset ? (
            <Button type="submit" size="lg" block disabled={!ready || checking === key}>
              {checking === key ? 'Checking…' : 'Review'}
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
            {problem && (
              <div data-problem role="alert">
                <Notice tone="negative">{problem}</Notice>
              </div>
            )}
          </div>
        )}
      </Screen>

      <Sheet title={sheet ? SHEETS[sheet] : ''} open={!!sheet} onClose={() => setSheet(null)}>
        {sheet === 'source' && (
          <SourceList sources={sources} chosen={source?.owner} why={(s) => (s.owner !== PRIVATE && sameReceiver(s.owner, receiver) ? 'The receiver' : undefined)} onPick={pickSource} />
        )}
        {sheet === 'asset' && source && <AssetList source={source} chosen={asset} onPick={pickAsset} />}
        {sheet === 'review' && review && kind && asset && source && (
          <div data-sheet="review">
            {/* The amount of the review: "Max" of the native currency leaves the fee. */}
            <ReviewAmount count={review.amount} token={asset.token} worth={asset.token.price === null ? null : Number(review.amount) * asset.token.price} />
            <div className="part">
              {/* The address that the wallet pays: for a name, the address that it gave. */}
              <ReviewLine label="To">
                {own ? `${own.label} · ${short(review.to)}` : kind === 'name' ? `${receiver} · ${short(review.to)}` : <span className="mono">{short(review.to)}</span>}
              </ReviewLine>
              {!own && <ReviewLine label="Paid before">{paid.times === 0 ? 'Never' : `${paid.times === 1 ? 'One time' : `${paid.times} times`}${paid.last === null ? '' : `, ${paid.times === 1 ? '' : 'last '}${onDay(paid.last)}`}`}</ReviewLine>}
              <ReviewLine label="From">
                {source.label} · {networkName(asset.token.network)}
              </ReviewLine>
              {/* A payment from the private balance to a public address leaves it: RAILGUN keeps its fee from the amount. */}
              {review.railgunFee !== null && (
                <>
                  <ReviewLine label="RAILGUN fee">
                    {exactAmount(review.railgunFee)} {asset.token.symbol}
                  </ReviewLine>
                  <ReviewLine label="Arrives">
                    {exactAmount(arrivesOf(review.amount, review.railgunFee, asset.token.decimals))} {asset.token.symbol}
                  </ReviewLine>
                </>
              )}
              <ReviewLine label="Network fee">{feeText(review.fee, native, payer)}</ReviewLine>
            </div>
            <div className="part">
              <Fact label="The chain shows">{chainShowsSend(side, paysTo ?? 'public', payer)}</Fact>
            </div>
            <div className="sheet-pad">
              {busy && <Notice>Another transaction runs. Wait until it is over.</Notice>}
              <Button size="lg" block disabled={busy} onClick={confirm}>
                Send {exactAmount(review.amount)} {asset.token.symbol}
              </Button>
            </div>
          </div>
        )}
      </Sheet>
    </form>
  );
};
