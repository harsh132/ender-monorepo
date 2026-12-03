/**
 * A move of the user's own funds between the private balance and one public address: "make private"
 * and "make public". The form of a payment, without a receiver to type: the other side is the
 * wallet's own.
 */
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { chainShowsMove, short } from '@ender/design';

import { useNav } from '../nav';
import { assetOf, sameAsset, sourceFor, wantOf } from '../send';
import type { Asset, Source, Want } from '../send';
import { Button, Fact, Notice, Segmented, Sheet, Sigil } from '../ui';
import { PRIVATE, useWallet } from '../wallet';
import type { MoveDraft, Side } from '../wallet';
import { assetKey, tokenAt } from '../wallet/holdings';
import { AddressList, AmountInput, AssetList, AssetPick, Pick, ReviewAmount, ReviewLine, SourceList, SourcePick, SourcePicture, useAmount, useSources } from './form';
import { Screen } from './parts';

const DIRECTIONS = [
  { value: 'private', label: 'Make private' },
  { value: 'public', label: 'Make public' },
] as const;
const SHEETS = { source: 'From', asset: 'Token', receiver: 'To', review: 'Check the move' } as const;

/**
 * What the form has at its start: the direction, an asset (`token`: an `assetKey`), the public address of the move (the one
 * that pays into the private balance, or the one that receives from it), or a whole move to check
 * again (`again`).
 */
export const Move = ({ to: firstTo, token: wantToken, address: wantAddress, again }: { to: Side; token?: string; address?: string; again?: MoveDraft }) => {
  const wallet = useWallet();
  const nav = useNav();
  const { sources, addresses, addressOf, tokens, networkName, inUse, busy } = useSources();
  const secret = sources.find((s) => s.owner === PRIVATE);
  const publics = sources.filter((s) => s.owner !== PRIVATE);

  const [to, setTo] = useState<Side>(again?.to ?? firstTo);
  const [want] = useState(() => (again ? assetKey(tokenAt(tokens, again.network ?? '', again.token)) : wantToken));
  // The public address of each direction: the one that pays, and the one that receives.
  const [payer, setPayer] = useState(() => sourceFor(publics, { owner: again?.address ?? wantAddress, asset: want })?.owner);
  const [receiver, setReceiver] = useState(() => again?.address ?? wantAddress ?? inUse);
  const [chosen, setChosen] = useState<Partial<Want> | undefined>({ asset: want, network: again?.network });
  const [sheet, setSheet] = useState<keyof typeof SHEETS | null>(again ? 'review' : null);
  const amountInput = useRef<HTMLInputElement>(null);

  const source: Source | undefined = to === 'private' ? (publics.find((s) => s.owner === payer) ?? publics.find((s) => s.assets.length > 0) ?? publics[0]) : secret;
  const asset = assetOf(source?.assets ?? [], chosen);
  const value = useAmount(source?.owner, asset, again?.amount);
  // The review is of an amount: when the amount starts again, the review is over.
  const amountGone = sheet === 'review' && value.count === null;
  useEffect(() => {
    if (amountGone) setSheet(null);
  }, [amountGone]);
  // The public side of the move. The address that receives stays the choice when the list has it no more.
  const other = to === 'private' ? addresses.find((a) => a.address === source?.owner) : (addressOf(receiver) ?? addresses[0]);
  // The side that pays the network fee.
  const from: Side = to === 'private' ? 'public' : 'private';
  const title = to === 'private' ? 'Make private' : 'Make public';
  const ready = !!asset && !!other && value.count !== null && !value.over && !value.wrong;

  // The amount is the one thing to type.
  useEffect(() => amountInput.current?.focus({ preventScroll: true }), []);

  const turn = (next: Side): void => {
    // The other balance pays now: the amount was for what this one has.
    value.clear();
    setTo(next);
  };
  const pickSource = (next: Source): void => {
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
  const review = (e: FormEvent): void => {
    e.preventDefault();
    if (ready) setSheet('review');
  };
  const confirm = (): void => {
    if (!asset || !other || value.count === null || busy) return;
    wallet.transfers.move({ to, token: asset.token.address, amount: value.count, network: asset.token.network, address: other.address });
    // The transaction has its own screen, and the form is over.
    nav.home({ name: 'transfer' });
  };
  const named = other ? `${other.label} · ${short(other.address)}` : '';

  return (
    <form style={{ display: 'contents' }} onSubmit={review}>
      <Screen
        name="move"
        title={title}
        footer={
          asset && other ? (
            <Button type="submit" size="lg" block disabled={!ready}>
              Review
            </Button>
          ) : undefined
        }
      >
        <div className="form-top">
          <Segmented label="Direction" options={DIRECTIONS} value={to} onChange={turn} />
          <p className="caption">
            {to === 'private'
              ? 'Private funds are yours only: the chain does not show what you hold or what you do with them.'
              : 'Public funds sit at your public address, where every site and every person can see them.'}
          </p>
        </div>
        <h2 className="send-label">From</h2>
        <div className="send-card">
          {source && <SourcePick source={source} onClick={to === 'private' && publics.length > 1 ? () => setSheet('source') : undefined} />}
          {asset && <AssetPick asset={asset} onClick={() => setSheet('asset')} />}
        </div>
        {!asset && <p className="send-hint">{to === 'public' ? 'The private balance has nothing.' : publics.some((s) => s.assets.length > 0) ? 'This address has nothing. Choose another one.' : 'No public address has funds.'}</p>}
        <h2 className="send-label">To</h2>
        <div className="send-card">
          {to === 'private' ? (
            <Pick name="receiver" picture={<SourcePicture owner={PRIVATE} />} title="Private balance" meta="Only you see what it has" />
          ) : (
            other && <Pick name="receiver" picture={<Sigil seed={other.address} size={36} />} title={other.label} meta={<span className="mono">{short(other.address)}</span>} onClick={addresses.some((a) => a.address !== other.address) ? () => setSheet('receiver') : undefined} />
          )}
        </div>
        {asset && source && <AmountInput value={value} asset={asset} holder={to === 'private' ? source.label : 'The private balance'} inputRef={amountInput} />}
        <div className="send-facts">
          <Fact label="The chain shows">{chainShowsMove(to)}</Fact>
          <ReviewLine label="Network fee">{wallet.transfers.fee(from)}</ReviewLine>
        </div>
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
        {sheet === 'review' && asset && other && (
          <div data-sheet="review">
            <ReviewAmount count={value.count ?? '0'} token={asset.token} worth={value.worth} />
            <div className="part">
              <ReviewLine label="From">{to === 'private' ? named : 'Private balance'}</ReviewLine>
              <ReviewLine label="To">{to === 'private' ? 'Private balance' : named}</ReviewLine>
              <ReviewLine label="Network">{networkName(asset.token.network)}</ReviewLine>
              <ReviewLine label="Network fee">{wallet.transfers.fee(from)}</ReviewLine>
            </div>
            <div className="part">
              <Fact label="The chain shows">{chainShowsMove(to)}</Fact>
            </div>
            <div className="sheet-pad">
              {busy && <Notice>Another transaction runs. Wait until it is over.</Notice>}
              <Button size="lg" block disabled={busy || !ready} onClick={confirm}>
                {title}
              </Button>
            </div>
          </div>
        )}
      </Sheet>
    </form>
  );
};
