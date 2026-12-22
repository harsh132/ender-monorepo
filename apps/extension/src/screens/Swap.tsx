/**
 * A swap of one token for another, inside the private balance or inside one public address. The
 * form of a payment: what pays, the amount, then what comes back. The review is a sheet: it is a
 * check, with the quote, as for a payment and a move.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { chainShowsSwap, divide, fromUnits, short, toUnits } from '@ender/design';

import { useNav } from '../nav';
import { assetOf, onPrivateNetworks, sameAsset, sameToken, sourceFor, wantOf } from '../send';
import type { Asset, Source, Want } from '../send';
import { Button, Caution, Help, Icon, Notice, Num, OnChain, Row, Sheet, Signed, Stages, TokenMark, useFail } from '../ui';
import { NotYet, PRIVATE, useWallet } from '../wallet';
import type { Review, Side, SwapDraft, SwapReview } from '../wallet';
import { assetKey, tokenAt } from '../wallet/holdings';
import { AmountInput, AssetList, AssetPick, Pick, ReviewAmount, ReviewLine, SourceList, SourcePick, chosenMark, feeText, useAmount, useSources } from './form';
import { APPROVE_SWAP_SHOWS, Screen } from './parts';

const SHEETS = { source: 'Swap in', asset: 'You pay', get: 'You get', review: 'Check the swap' } as const;

/** The transactions that are left of a public swap of a token, as the review shows them. On Uniswap, Permit2 is between the token and the router. */
const stepsOf = ({ left, spender, amount }: Review): string[] => {
  if (spender === 'Permit2') return ['Approve', 'Permit2', 'Swap'];
  if (spender === "Uniswap's router") return ['Permit2', 'Swap'];
  return left === 3 && amount === '0' ? ['Approve 0', 'Approve', 'Swap'] : ['Approve', 'Swap'];
};

/** What the form has at its start: the asset to pay (`from`: an `assetKey`), or a whole swap to check again (`again`). */
export const Swap = ({ from: wantToken, again }: { from?: string; again?: SwapDraft }) => {
  const wallet = useWallet();
  const fail = useFail();
  const nav = useNav();
  const { sources: all, tokens, networks, networkName, addressOf, busy } = useSources();
  // A network that the user added has no swap: its tokens are not offered.
  const sources = onPrivateNetworks(all, networks);

  // The choices at the start. After that, the user's.
  const [first] = useState(() => {
    const owner = again ? (again.side === 'private' ? PRIVATE : again.address) : undefined;
    const want = again ? assetKey(tokenAt(tokens, again.network ?? '', again.from)) : wantToken;
    const source = sourceFor(sources, { owner, asset: want });
    return {
      owner: source?.owner ?? PRIVATE,
      asset: assetOf(source?.assets ?? [], { asset: want, network: again?.network }),
      wanted: again && assetKey(tokenAt(tokens, again.network ?? '', again.to)),
    };
  });
  const [owner, setOwner] = useState(first.owner);
  const [chosen, setChosen] = useState<Want | undefined>(wantOf(first.asset));
  // The asset to get (an `assetKey`). None: the first one that is not the token to pay.
  const [wanted, setWanted] = useState(first.wanted);
  const [sheet, setSheet] = useState<keyof typeof SHEETS | null>(null);
  const amountInput = useRef<HTMLInputElement>(null);
  /** The check of the swap for its review, with the draft that it is for: `review` or the error, in words for the user. */
  const [checked, setChecked] = useState<{ key: string; review?: Review; estimate?: SwapReview | null; problem?: string } | null>(null);
  const [checking, setChecking] = useState<'estimate' | 'review' | null>(null);
  const request = useRef(0);

  const source: Source | undefined = sources.find((s) => s.owner === owner) ?? sources[0];
  const asset = assetOf(source?.assets ?? [], chosen);
  const secret = source?.owner === PRIVATE;
  const side: Side = secret ? 'private' : 'public';
  const value = useAmount(source?.owner, asset, again?.amount);
  // The swap gives a built-in token, on the network of the token that it pays. One token cannot be on both sides.
  const others = asset ? tokens.filter((t) => t.builtIn && t.network === asset.token.network && !sameToken(t, asset.token)) : [];
  const get = others.find((t) => assetKey(t) === wanted) ?? others[0];

  // A reversal can only spend the receiving token on this same network and source.
  const reverse = asset?.token.builtIn && source?.assets.find((a) => sameToken(a.token, get));
  const ready = !!asset && !!get && !!source && value.count !== null && !value.over && !value.wrong;
  const draft: SwapDraft | null =
    ready && asset && get && source && value.count !== null
      ? { side, from: asset.token.address, to: get.address, amount: value.count, network: asset.token.network, ...(!secret && { address: source.owner }), ...(value.max && { max: true }) }
      : null;
  const key = JSON.stringify(draft);
  // A review is of one draft: when the source, a token or the amount changes, it is over.
  const review = checked?.key === key ? checked.review : undefined;
  const estimate = checked?.key === key ? checked.estimate : undefined;
  const problem = checked?.key === key ? checked.problem : undefined;
  // RPC calls can outlive the form. Invalidate by request number even if
  // the user edits a draft and then returns to its original amount.
  useLayoutEffect(() => {
    setChecked(null);
    setChecking(null);
    return () => { request.current++; };
  }, [key]);
  const reviewGone = sheet === 'review' && !review;
  useEffect(() => {
    if (reviewGone) setSheet(null);
  }, [reviewGone]);
  // The amount is the first thing to type.
  useEffect(() => amountInput.current?.focus({ preventScroll: true }), []);

  const takeAsset = (next: Asset | undefined, from = source?.owner): void => {
    sameAsset(next, asset) ? value.keep(from, next) : value.clear();
    // The other side takes the token that this side had.
    if (next && get && assetKey(next.token) === assetKey(get)) setWanted(wantOf(asset)?.asset);
    setChosen(wantOf(next));
    setSheet(null);
  };
  const pickSource = (next: Source): void => {
    setOwner(next.owner);
    takeAsset(assetOf(next.assets, wantOf(asset)), next.owner);
  };
  /**
   * The check of the swap: the balance, the quote and the fees, and the next transaction (for a
   * token of a public address, the approves come first). A fault shows in the form; a swap that the
   * wallet cannot make yet, in a toast.
   */
  const check = async (estimateOnly = false): Promise<void> => {
    if (!draft || checking !== null) return;
    const id = ++request.current;
    setChecking(estimateOnly ? 'estimate' : 'review');
    setChecked(null);
    try {
      if (estimateOnly) {
        const estimate = await wallet.transfers.estimateSwap(draft);
        if (id === request.current) setChecked({ key, estimate });
      } else {
        // Always get a fresh quote before confirmation.
        const review = await wallet.transfers.review({ kind: 'swap', ...draft });
        if (id !== request.current) return;
        setChecked({ key, review, estimate: review.swap ?? null });
        setSheet('review');
      }
    } catch (e) {
      if (id !== request.current) return;
      if (e instanceof NotYet) fail(e);
      else setChecked({ key, problem: e instanceof Error ? e.message : String(e) });
    } finally {
      if (id === request.current) setChecking(null);
    }
  };
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    void check();
  };
  // A swap to try again, or the next step of a public swap of a token, opens at its review.
  const checkAgain = useRef(!!again);
  useEffect(() => {
    if (!checkAgain.current || !draft) return;
    checkAgain.current = false;
    void check();
  });
  const confirm = (): void => {
    if (!review || busy) return;
    // The transaction has its own screen, and the form is over.
    wallet.transfers.send(review.id).then(() => nav.home({ name: 'transfer' }), fail);
  };

  const native = asset && tokens.find((t) => t.network === asset.token.network && t.address === null);
  const symbol = asset?.token.symbol ?? '';
  const got = estimate && asset ? tokenAt(tokens, asset.token.network, estimate.token) : get;
  /** What the user gets, rounded down: the label says why ("At least"). */
  const of = (count: string) => (
    <>
      <Num value={count} round="down" /> {got?.symbol ?? ''}
    </>
  );
  // What the route swaps: the amount less RAILGUN's fee on the way out, exact, from the texts.
  const decimals = asset?.token.decimals ?? 18;
  const swapped = review ? fromUnits((toUnits(review.amount, decimals) ?? 0n) - (toUnits(review.railgunFee ?? '0', decimals) ?? 0n), decimals) : '0';
  // A rate rounds to the nearest. Decimal text: no floating-point number.
  const rate = review?.swap && swapped !== '0' ? divide(review.swap.quote, swapped) : null;
  // The account that pays the network fee of a private swap: the chain links it to the swap.
  const feePayer = secret && review?.from ? (addressOf(review.from)?.label ?? short(review.from)) : undefined;
  const steps = review && review.left > 1 ? stepsOf(review) : null;

  return (
    <form style={{ display: 'contents' }} onSubmit={submit}>
      <Screen
        name="swap"
        title="Swap"
        footer={
          asset && get ? (
            <Button type="submit" size="lg" block disabled={!ready || checking !== null}>
              {checking === 'estimate' ? 'Getting estimate…' : checking === 'review' ? 'Checking…' : 'Review'}
            </Button>
          ) : undefined
        }
      >
        {source && <div className="swap-source"><SourcePick source={source} onClick={() => setSheet('source')} /></div>}
        <div className="send-card swap-leg">
          <h2 className="send-label">You pay</h2>
          {asset && <AssetPick asset={asset} onClick={() => setSheet('asset')} />}
          {asset && source && <AmountInput value={value} asset={asset} holder={secret ? 'The private balance' : source.label} inputRef={amountInput} />}
          {!asset && <p className="send-hint">{sources.some((s) => s.assets.length > 0) ? 'This source has nothing. Choose another one.' : 'The wallet has nothing to swap. Receive a token first.'}</p>}
        </div>
        {asset && source && get && (
          <>
            {reverse && (
              <button className="swap-reverse" type="button" aria-label="Reverse tokens" onClick={() => takeAsset(reverse)}>
                <Icon name="swap" size={18} />
              </button>
            )}
            <div className="send-card swap-leg">
              <h2 className="send-label">You receive</h2>
              <Pick
                name="get"
                picture={<TokenMark symbol={get.symbol} builtIn={get.builtIn} size={36} />}
                title={get.name}
                // The swap gives it where it takes the other one: the same source, on the same network.
                meta={networkName(asset.token.network)}
                onClick={() => setSheet('get')}
              />
              <div className="swap-estimate">
                <span role="status">
                  {checking ? 'Getting quote…' : estimate ? (
                    <>{estimate.backFee ? 'Estimate before return fee' : 'Estimated'} <strong>{of(estimate.quote)}</strong></>
                  ) : estimate === null ? 'Quote available after approval' :
                    ready ? 'Quote available on request' : 'Enter an amount to get a quote'}
                </span>
                {ready && <button type="button" disabled={checking !== null} onClick={() => check(true)}>
                  {estimate ? 'Refresh' : 'Get estimate'}
                </button>}
              </div>
            </div>
            <p className="swap-info"><Icon name={secret ? 'shield' : 'globe'} size={17} />
              <span><strong>{secret ? 'Private swap' : 'Public swap'}</strong>Review updates the quote and shows the minimum received and fees.</span>
            </p>
          </>
        )}
        {problem && (
          <div data-problem role="alert">
            <Notice tone="negative">{problem}</Notice>
          </div>
        )}
      </Screen>

      <Sheet title={sheet ? SHEETS[sheet] : ''} open={!!sheet} onClose={() => setSheet(null)}>
        {sheet === 'source' && <SourceList sources={sources} chosen={source?.owner} onPick={pickSource} />}
        {sheet === 'asset' && source && <AssetList source={source} chosen={asset} onPick={takeAsset} />}
        {sheet === 'get' && (
          <div data-sheet="get">
            {others.map((t) => (
              <Row
                key={t.address ?? 'native'}
                leading={<TokenMark symbol={t.symbol} builtIn={t.builtIn} />}
                title={t.name}
                meta={t.symbol}
                end={sameToken(t, get) ? chosenMark : undefined}
                onClick={() => {
                  setWanted(assetKey(t));
                  setSheet(null);
                }}
              />
            ))}
          </div>
        )}
        {sheet === 'review' && review && asset && source && (
          <div data-sheet="review" data-kind={review.kind}>
            {/* An approve's amount is the allowance. "Max" of the native currency leaves the network fee. */}
            <ReviewAmount count={review.amount} token={asset.token} worth={review.kind === 'approve' || asset.token.price === null ? null : Number(review.amount) * asset.token.price} />
            {steps && (
              <div className="part" data-steps={review.left}>
                <p className="sheet-lead">
                  {review.left} transactions, each with its own fee.
                  <Help name="Why more than one">
                    {review.amount === '0' ? (
                      <>{symbol} refuses a change of an allowance that is not 0. This transaction sets it to 0, the next one to the amount, and the last one swaps.</>
                    ) : review.spender === 'Permit2' ? (
                      <>
                        This approve lets Permit2 move exactly <Signed value={review.amount} /> {symbol}. The next one lets Uniswap's router move it through Permit2 until the swap's deadline, and the
                        last one swaps.
                      </>
                    ) : review.spender === "Uniswap's router" ? (
                      <>
                        This transaction lets Uniswap's router move exactly <Signed value={review.amount} /> {symbol} through Permit2 until the swap's deadline. The next one swaps.
                      </>
                    ) : (
                      <>
                        This transaction lets {review.spender} move exactly <Signed value={review.amount} /> {symbol}. The next one swaps.
                      </>
                    )}{' '}
                    You confirm each one.
                  </Help>
                </p>
                <Stages steps={steps} at={0} />
              </div>
            )}
            <div className="part">
              {review.swap && (
                <>
                  {/* The quote: what the route gives now. "At least": the least that the swap takes. */}
                  <ReviewLine label="You get">{of(review.swap.quote)}</ReviewLine>
                  <ReviewLine label="At least">{of(review.swap.least)}</ReviewLine>
                  <ReviewLine label="Through">{review.swap.service}</ReviewLine>
                  {rate && (
                    <ReviewLine label="Rate">
                      1 {symbol} = <Num value={rate} /> {got?.symbol ?? ''}
                    </ReviewLine>
                  )}
                </>
              )}
              {/* The amount is the allowance, just above. */}
              {review.kind === 'approve' && (
                <ReviewLine label="Spender">
                  {review.spender} · <span className="mono">{short(review.to)}</span>
                </ReviewLine>
              )}
              {/* RAILGUN takes its fee on the way out and on what comes back. A fee rounds up. */}
              {review.railgunFee !== null && (
                <ReviewLine label="RAILGUN fee">
                  <Num value={review.railgunFee} round="up" /> {symbol}
                  {review.swap?.backFee ? ` + ${review.swap.backFee / 100}% of what comes back` : ''}
                </ReviewLine>
              )}
              {review.swap && review.swap.arrives !== review.swap.least && <ReviewLine label="Arrives private">At least {of(review.swap.arrives)}</ReviewLine>}
              <ReviewLine label="In">
                {source.label} · {networkName(asset.token.network)}
              </ReviewLine>
              <ReviewLine label="Network fee">{feeText(review.fee, native)}</ReviewLine>
            </div>
            <div className="part">
              <OnChain facts={review.kind === 'approve' ? APPROVE_SWAP_SHOWS : chainShowsSwap(side, feePayer)} />
            </div>
            <div className="sheet-pad">
              {busy && <Caution>Another transaction runs. Wait until it ends.</Caution>}
              {/* The verb only: the amount is just above. */}
              <Button size="lg" block disabled={busy} onClick={confirm}>
                {review.kind === 'approve' ? 'Approve' : 'Swap'}
              </Button>
            </div>
          </div>
        )}
      </Sheet>
    </form>
  );
};
