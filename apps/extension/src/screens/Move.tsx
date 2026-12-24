/**
 * A move of the user's own funds between the private balance and one public address: "make private"
 * and "make public". The form of a payment, without a receiver to type: the other side is the
 * wallet's own.
 */
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { chainShowsMove, short } from '@ender/design';

import { useNav } from '../nav';
import { assetOf, onPrivateNetworks, sameAsset, sourceFor, wantOf } from '../send';
import type { Asset, Source, Want } from '../send';
import { Button, Caution, Help, Notice, Num, OnChain, Segmented, Sheet, Sigil, Signed, Stages, useFail } from '../ui';
import { NotYet, PRIVATE, useWallet } from '../wallet';
import type { MoveDraft, Review, Side } from '../wallet';
import { assetKey, tokenAt } from '../wallet/holdings';
import { AddressList, AmountInput, AssetList, AssetPick, Pick, ReviewAmount, ReviewLine, SourceList, SourcePick, SourcePicture, arrivesOf, feeText, useAmount, useSources } from './form';
import { APPROVE_SHOWS, Screen } from './parts';

const DIRECTIONS = [
  { value: 'private', label: 'Make private' },
  { value: 'public', label: 'Make public' },
] as const;
const SHEETS = { source: 'From', asset: 'Token', receiver: 'To', review: 'Check the move' } as const;

/** The transactions of a make private of a token, as the review shows them: `left` of them are left. */
const STEPS = { 2: ['Approve', 'Make private'], 3: ['Approve 0', 'Approve', 'Make private'] } as const;

/**
 * What the form has at its start: the direction, an asset (`token`: an `assetKey`), the public address of the move (the one
 * that pays into the private balance, or the one that receives from it), exactly one token at one
 * address (`only`), or a whole move to check again (`again`, which is for exactly its token too).
 */
export const Move = ({ to: firstTo, token: wantToken, address: wantAddress, only, again }: { to: Side; token?: string; address?: string; only?: { token: string; network: string; address: string }; again?: MoveDraft }) => {
  const wallet = useWallet();
  const nav = useNav();
  const { sources, addresses, addressOf, tokens, networks, networkName, inUse, busy } = useSources();
  const secret = sources.find((s) => s.owner === PRIVATE);
  // A make private pays from a public address, on a network with a private balance: not on a network that the user added.
  const publics = onPrivateNetworks(sources.filter((s) => s.owner !== PRIVATE), networks);

  const [to, setTo] = useState<Side>(again?.to ?? firstTo);
  const [want] = useState(() => (again ? assetKey(tokenAt(tokens, again.network ?? '', again.token)) : (only?.token ?? wantToken)));
  // The public address of each direction: the one that pays, and the one that receives.
  const exact = again?.network && again.address ? again : only;
  const [payer, setPayer] = useState(() => exact?.address ?? sourceFor(publics, { owner: again?.address ?? wantAddress, asset: want })?.owner);
  const [receiver, setReceiver] = useState(() => again?.address ?? only?.address ?? wantAddress ?? inUse);
  // `only`: the form was opened for this token. If it goes while the form is open, nothing takes its
  // place (another token, network or address) until the user chooses.
  const [chosen, setChosen] = useState<(Partial<Want> & { only?: boolean }) | undefined>({ asset: want, network: exact?.network ?? again?.network, only: !!exact });
  const [sheet, setSheet] = useState<keyof typeof SHEETS | null>(null);
  const amountInput = useRef<HTMLInputElement>(null);
  const fail = useFail();
  /** The check of the move for its review, with the draft that it is for: `review` or the error, in words for the user. */
  const [checked, setChecked] = useState<{ key: string; review?: Review; problem?: string } | null>(null);
  const [checking, setChecking] = useState<string | null>(null);

  const source: Source | undefined = to === 'private' ? (publics.find((s) => s.owner === payer) ?? (chosen?.only ? undefined : (publics.find((s) => s.assets.length > 0) ?? publics[0]))) : secret;
  const asset = assetOf(source?.assets ?? [], chosen);
  const gone = !!chosen?.only && !asset;
  const value = useAmount(source?.owner, asset, again?.amount);
  // The public side of the move. The address that receives stays the choice when the list has it no more.
  const other = to === 'private' ? addresses.find((a) => a.address === source?.owner) : (addressOf(receiver) ?? addresses[0]);
  const title = to === 'private' ? 'Make private' : 'Make public';
  const ready = !!asset && !!other && value.count !== null && !value.over && !value.wrong;
  const draft: MoveDraft | null =
    ready && asset && other && value.count !== null ? { to, token: asset.token.address, amount: value.count, network: asset.token.network, address: other.address, ...(value.max && { max: true }) } : null;
  const key = JSON.stringify(draft);
  // A review is of one draft: when the direction, the address, the token or the amount changes, it is over.
  const review = checked?.key === key ? checked.review : undefined;
  const problem = checked?.key === key ? checked.problem : undefined;
  const reviewGone = sheet === 'review' && !review;
  useEffect(() => {
    if (reviewGone) setSheet(null);
  }, [reviewGone]);

  // A move to try again, or the next step of a make private, opens at its review: once, and not after a choice of the user.
  const checkAgain = useRef(!!again);

  // The amount is the one thing to type.
  useEffect(() => amountInput.current?.focus({ preventScroll: true }), []);

  const turn = (next: Side): void => {
    checkAgain.current = false;
    // The other balance pays now: the amount was for what this one has.
    value.clear();
    setTo(next);
    setChosen(chosen && { ...chosen, only: false });
  };
  const pickSource = (next: Source): void => {
    checkAgain.current = false;
    // The new address keeps the token if it has it. If not, the amount was for another token. The
    // token of the form is the choice from now on: the next address must not go back to an older one.
    const has = assetOf(next.assets, wantOf(asset));
    sameAsset(has, asset) ? value.keep(next.owner, has) : value.clear();
    setPayer(next.owner);
    setChosen(wantOf(has));
    setSheet(null);
  };
  const pickAsset = (next: Asset): void => {
    sameAsset(next, asset) ? value.keep(source?.owner, next) : value.clear();
    setChosen(wantOf(next));
    setSheet(null);
  };
  /**
   * The check of the move: the balance with the fees, and the next transaction (for a token, an
   * approve comes first). A fault shows in the form; a move that the wallet cannot make yet, in a toast.
   */
  const check = (): void => {
    if (!draft || checking === key) return;
    setChecking(key);
    wallet.transfers
      .review({ kind: 'move', ...draft })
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
  useEffect(() => {
    if (!checkAgain.current || !draft) return;
    checkAgain.current = false;
    check();
  });
  /** The token that the form was for is gone: the user chooses from what there is. The amount was not for that. */
  const chooseOther = (): void => {
    checkAgain.current = false;
    value.clear();
    setChosen(undefined);
    // An address with nothing has no token to choose: another address first.
    setSheet(to === 'public' || source?.assets.length ? 'asset' : 'source');
  };
  const confirm = (): void => {
    if (!review || busy) return;
    // The transaction has its own screen, and the form is over.
    wallet.transfers.send(review.id).then(() => nav.home({ name: 'transfer' }), fail);
  };
  const native = asset && tokens.find((t) => t.network === asset.token.network && t.address === null);
  // What arrives in the other balance: the amount less RAILGUN's fee, exact.
  const arrives = review?.railgunFee && asset ? arrivesOf(review.amount, review.railgunFee, asset.token.decimals) : null;
  // The account that pays the network fee of a make public: the chain links it to the move.
  const feePayer = to === 'public' && review?.from ? (addressOf(review.from)?.label ?? short(review.from)) : undefined;
  const symbol = asset?.token.symbol ?? '';

  return (
    <form style={{ display: 'contents' }} onSubmit={submit}>
      <Screen
        name="move"
        title={title}
        footer={
          asset && other ? (
            <Button type="submit" size="lg" block disabled={!ready || checking === key}>
              {checking === key ? 'Checking…' : 'Review'}
            </Button>
          ) : undefined
        }
      >
        <div className="form-top">
          <Segmented label="Direction" options={DIRECTIONS} value={to} onChange={turn} />
        </div>
        <h2 className="send-label">From</h2>
        {source && (
          <div className="send-card">
            <SourcePick source={source} onClick={to === 'private' && publics.length > 1 ? () => setSheet('source') : undefined} />
            {asset && <AssetPick asset={asset} onClick={() => setSheet('asset')} />}
          </div>
        )}
        {gone && (
          <div data-gone role="status">
            <Notice tone="warning">
              {tokens.find((t) => assetKey(t) === chosen?.asset && t.network === chosen.network)?.symbol ?? 'This token'} on {networkName(chosen?.network ?? '')} is not {to === 'private' ? 'at this address' : 'in the private balance'} any more.{' '}
              {(to === 'private' ? publics : [secret]).some((s) => s?.assets.length) && (
                <button type="button" className="link" onClick={chooseOther}>
                  Choose another token
                </button>
              )}
            </Notice>
          </div>
        )}
        {!asset && !gone && <p className="send-hint">{to === 'public' ? 'The private balance has nothing.' : publics.some((s) => s.assets.length > 0) ? 'This address has nothing. Choose another one.' : 'No public address has funds.'}</p>}
        <h2 className="send-label">
          To
          {/* What the two balances are: an explanation, behind the "?". */}
          <Help name="Private and public">
            {to === 'private'
              ? 'Private funds are yours only: the chain does not show what you hold or what you do with them.'
              : 'Public funds sit at your public address, where every site and every person can see them.'}
          </Help>
        </h2>
        <div className="send-card">
          {to === 'private' ? (
            <Pick name="receiver" picture={<SourcePicture owner={PRIVATE} />} title="Private balance" />
          ) : (
            other && <Pick name="receiver" picture={<Sigil seed={other.address} size={36} />} title={other.label} meta={<span className="mono">{short(other.address)}</span>} onClick={addresses.some((a) => a.address !== other.address) ? () => setSheet('receiver') : undefined} />
          )}
        </div>
        {asset && source && <AmountInput value={value} asset={asset} holder={to === 'private' ? source.label : 'The private balance'} inputRef={amountInput} />}
        {problem && (
          <div data-problem role="alert">
            <Notice tone="negative">{problem}</Notice>
          </div>
        )}
      </Screen>

      <Sheet title={sheet ? SHEETS[sheet] : ''} open={!!sheet} onClose={() => setSheet(null)}>
        {sheet === 'source' && <SourceList sources={publics} chosen={source?.owner} onPick={pickSource} />}
        {sheet === 'asset' && source && <AssetList source={source} chosen={asset} onPick={pickAsset} />}
        {sheet === 'receiver' && (
          <AddressList
            addresses={addresses}
            chosen={other?.address}
            onPick={(address) => {
              setReceiver(address);
              setSheet(null);
            }}
          />
        )}
        {sheet === 'review' && review && asset && other && (
          <div data-sheet="review" data-kind={review.kind}>
            {/* An approve's amount is the allowance. "Max" of the native currency leaves the network fee. */}
            <ReviewAmount count={review.amount} token={asset.token} worth={review.kind === 'approve' || asset.token.price === null ? null : Number(review.amount) * asset.token.price} />
            {review.left > 1 && (
              <div className="part" data-steps={review.left}>
                <p className="sheet-lead">
                  {review.left} transactions, each with its own fee.
                  <Help name="Why more than one">
                    {review.left === 3 ? (
                      <>
                        This token must have its old allowance set to 0 first. Then an approve lets RAILGUN move exactly <Signed value={draft?.amount ?? '0'} /> {symbol}, and the last one makes it private.
                      </>
                    ) : (
                      <>
                        This approve lets RAILGUN move exactly <Signed value={review.amount} /> {symbol}, and the next one makes it private.
                      </>
                    )}{' '}
                    You confirm each one.
                  </Help>
                </p>
                <Stages steps={STEPS[review.left as 2 | 3]} at={0} />
              </div>
            )}
            <div className="part">
              {/* The public side only: the title names the private one. The account that pays is named from the address that the core checked, not from the form's choice. */}
              {to === 'private' ? (
                <ReviewLine label="From">
                  {review.from ? (addressOf(review.from)?.label ?? short(review.from)) : other.label} · {networkName(asset.token.network)}
                </ReviewLine>
              ) : (
                <ReviewLine label="To">
                  {other.label} · {networkName(asset.token.network)}
                </ReviewLine>
              )}
              {/* The amount is the allowance, just above: the line names who may move it. */}
              {review.kind === 'approve' && (
                <ReviewLine label="Spender">
                  RAILGUN · <span className="mono">{short(review.to)}</span>
                </ReviewLine>
              )}
              {/* RAILGUN's fee rounds up, and what arrives rounds down. The exact values on hover. */}
              {review.railgunFee !== null && (
                <>
                  <ReviewLine label="RAILGUN fee">
                    <Num value={review.railgunFee} round="up" /> {symbol}
                  </ReviewLine>
                  <ReviewLine label={to === 'private' ? 'Arrives private' : 'Arrives'}>
                    <Num value={arrives ?? '0'} round="down" /> {symbol}
                  </ReviewLine>
                </>
              )}
              <ReviewLine label="Network fee">{feeText(review.fee, native)}</ReviewLine>
            </div>
            <div className="part">
              <OnChain facts={review.kind === 'approve' ? APPROVE_SHOWS : chainShowsMove(to, feePayer)} />
            </div>
            <div className="sheet-pad">
              {busy && <Caution>Another transaction runs. Wait until it ends.</Caution>}
              {/* The verb only: the amount is just above. */}
              <Button size="lg" block disabled={busy} onClick={confirm}>
                {review.kind !== 'approve' ? title : 'Approve'}
              </Button>
            </div>
          </div>
        )}
      </Sheet>
    </form>
  );
};
