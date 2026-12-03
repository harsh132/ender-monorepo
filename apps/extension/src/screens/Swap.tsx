/**
 * A swap of one token for another, inside the private balance or inside one public address. The
 * form of a payment: what pays, the amount, then what comes back. The review is a sheet.
 */
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { amount, chainShowsSwap } from '@ender/design';

import { useNav } from '../nav';
import { assetOf, sourceFor } from '../send';
import type { Asset, Source } from '../send';
import { Button, Fact, Notice, Row, Sheet, TokenMark } from '../ui';
import { PRIVATE, useWallet } from '../wallet';
import type { Quote, Side, SwapDraft } from '../wallet';
import { AmountInput, AssetList, AssetPick, Pick, ReviewAmount, ReviewLine, SourceList, SourcePick, chosenMark, useAmount, useSources } from './form';
import { Screen } from './parts';

const SHEETS = { source: 'Swap in', asset: 'You pay', get: 'You get', review: 'Check the swap' } as const;

/** What the form has at its start: the token to pay (`from`), or a whole swap to check again (`again`). */
export const Swap = ({ from: wantToken, again }: { from?: string; again?: SwapDraft }) => {
  const wallet = useWallet();
  const nav = useNav();
  const { sources, tokens, priceOf, networkName, busy } = useSources();

  // The choices at the start. After that, the user's.
  const [first] = useState(() => {
    const owner = again ? (again.side === 'private' ? PRIVATE : again.address) : undefined;
    const source = sourceFor(sources, { owner, token: again?.from ?? wantToken });
    return { owner: source?.owner ?? PRIVATE, asset: assetOf(source?.assets ?? [], { token: again?.from ?? wantToken, network: again?.network }) };
  });
  const [owner, setOwner] = useState(first.owner);
  const [chosen, setChosen] = useState<{ token: string; network: string } | undefined>(first.asset);
  // The token to get. None: the first one that is not the token to pay.
  const [wanted, setWanted] = useState(again?.to);
  const [sheet, setSheet] = useState<keyof typeof SHEETS | null>(again ? 'review' : null);
  // The last answer, with the question that it is for.
  const [quoted, setQuoted] = useState<{ of: string; quote: Quote } | null>(null);
  const amountInput = useRef<HTMLInputElement>(null);

  const source: Source | undefined = sources.find((s) => s.owner === owner) ?? sources[0];
  const asset = assetOf(source?.assets ?? [], chosen);
  const secret = source?.owner === PRIVATE;
  const side: Side = secret ? 'private' : 'public';
  const value = useAmount(source?.owner, asset, priceOf(asset?.token), again?.amount);
  // The review is of an amount: when the amount starts again, the review is over.
  const amountGone = sheet === 'review' && value.count === 0;
  useEffect(() => {
    if (amountGone) setSheet(null);
  }, [amountGone]);
  // One token cannot be on both sides.
  const others = tokens.filter((t) => t.symbol !== asset?.token);
  const get = others.find((t) => t.symbol === wanted) ?? others[0];

  const pay = asset?.token;
  const want = get?.symbol;
  const count = value.over || value.wrong ? 0 : value.count;
  const asked = `${side} ${pay} ${want} ${count}`;
  useEffect(() => {
    if (!pay || !want || count <= 0) return;
    // A newer amount or pair makes this answer stale.
    let current = true;
    wallet.transfers.quote({ side, from: pay, to: want, amount: count }).then(
      (quote) => current && setQuoted({ of: asked, quote }),
      () => {},
    );
    return () => {
      current = false;
    };
  }, [wallet, side, pay, want, count, asked]);
  // Only the answer to the present question shows: the answer for another pair has the wrong number, also for one moment.
  const quote = quoted?.of === asked ? quoted.quote : null;
  // The amount is the first thing to type.
  useEffect(() => amountInput.current?.focus({ preventScroll: true }), []);

  const ready = !!asset && !!get && count > 0 && quote !== null;
  const takeAsset = (next: Asset | undefined, from = source?.owner): void => {
    next?.token === asset?.token ? value.keep(from, next) : value.clear();
    // The other side takes the token that this side had.
    if (next && next.token === get?.symbol) setWanted(asset?.token);
    setChosen(next);
    setSheet(null);
  };
  const pickSource = (next: Source): void => {
    setOwner(next.owner);
    takeAsset(assetOf(next.assets, asset), next.owner);
  };
  const review = (e: FormEvent): void => {
    e.preventDefault();
    if (ready) setSheet('review');
  };
  const confirm = (): void => {
    if (!asset || !source || !get || busy) return;
    wallet.transfers.swap({ side, from: asset.token, to: get.symbol, amount: value.count, network: asset.network, ...(!secret && { address: source.owner }) });
    // The transaction has its own screen, and the form is over.
    nav.home({ name: 'transfer' });
  };

  const gets = quote && get ? `${amount(quote.toAmount, 6)} ${get.symbol}` : null;
  const rate = quote && asset && get ? `1 ${asset.token} = ${amount(quote.rate, 6)} ${get.symbol}` : '…';
  const least = quote && get ? `${amount(quote.minimum, 6)} ${get.symbol}` : '…';

  return (
    <form style={{ display: 'contents' }} onSubmit={review}>
      <Screen
        name="swap"
        title="Swap"
        footer={
          asset && get ? (
            <Button type="submit" size="lg" block disabled={!ready}>
              Review
            </Button>
          ) : undefined
        }
      >
        <h2 className="send-label">You pay</h2>
        <div className="send-card">
          {source && <SourcePick source={source} onClick={() => setSheet('source')} />}
          {asset && <AssetPick asset={asset} onClick={() => setSheet('asset')} />}
        </div>
        {!asset && <p className="send-hint">{sources.some((s) => s.assets.length > 0) ? 'This source has nothing. Choose another one.' : 'The wallet has nothing to swap. Receive a token first.'}</p>}
        {asset && source && <AmountInput value={value} asset={asset} holder={secret ? 'The private balance' : source.label} inputRef={amountInput} />}
        {asset && source && get && (
          <>
            <h2 className="send-label">You get</h2>
            <div className="send-card">
              <Pick
                name="get"
                picture={<TokenMark symbol={get.symbol} size={36} />}
                title={get.name}
                // The swap gives it where it takes the other one: the same source, on the same network.
                meta={networkName(asset.network)}
                end={
                  <output className="bal" aria-label="Amount to get" data-quote={quote ? 'ready' : 'none'}>
                    {gets ? `≈ ${gets}` : count > 0 ? '…' : ''}
                  </output>
                }
                onClick={() => setSheet('get')}
              />
            </div>
            <div className="send-facts">
              <Fact label="The chain shows">{chainShowsSwap(side)}</Fact>
              <ReviewLine label="Rate">{rate}</ReviewLine>
              <ReviewLine label="At least">{least}</ReviewLine>
              <ReviewLine label="Network fee">{wallet.transfers.fee(side)}</ReviewLine>
            </div>
          </>
        )}
      </Screen>

      <Sheet title={sheet ? SHEETS[sheet] : ''} open={!!sheet} onClose={() => setSheet(null)}>
        {sheet === 'source' && <SourceList sources={sources} chosen={source?.owner} onPick={pickSource} />}
        {sheet === 'asset' && source && <AssetList source={source} chosen={asset} onPick={takeAsset} />}
        {sheet === 'get' && (
          <div data-sheet="get">
            {others.map((t) => (
              <Row
                key={t.symbol}
                leading={<TokenMark symbol={t.symbol} />}
                title={t.name}
                meta={t.symbol}
                end={t.symbol === get?.symbol ? chosenMark : undefined}
                onClick={() => {
                  setWanted(t.symbol);
                  setSheet(null);
                }}
              />
            ))}
          </div>
        )}
        {sheet === 'review' && asset && source && get && (
          <div data-sheet="review">
            <ReviewAmount count={value.count} token={asset.token} worth={value.priced ? value.worth : undefined} />
            <div className="part">
              <ReviewLine label="You get">{gets ? `≈ ${gets}` : '…'}</ReviewLine>
              <ReviewLine label="At least">{least}</ReviewLine>
              <ReviewLine label="Rate">{rate}</ReviewLine>
              <ReviewLine label="In">
                {source.label} · {networkName(asset.network)}
              </ReviewLine>
              <ReviewLine label="Network fee">{wallet.transfers.fee(side)}</ReviewLine>
            </div>
            <div className="part">
              <Fact label="The chain shows">{chainShowsSwap(side)}</Fact>
            </div>
            <div className="sheet-pad">
              {busy && <Notice>Another transaction runs. Wait until it is over.</Notice>}
              <Button size="lg" block disabled={busy || !ready} onClick={confirm}>
                Swap {amount(value.count, 18)} {asset.token}
              </Button>
            </div>
          </div>
        )}
      </Sheet>
    </form>
  );
};
