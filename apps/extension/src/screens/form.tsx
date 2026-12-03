/**
 * The parts of a form that pays: what pays, its token on a network, and the amount. A payment, a
 * move between the two balances and a swap use them, with a review in a sheet.
 */
import { useEffect, useRef, useState } from 'react';
import type { ReactNode, Ref } from 'react';
import { amount, parseAmount, short, tokensFor, usd } from '@ender/design';
import { useStore } from '@ender/react';

import { sourcesOf } from '../send';
import type { Asset, Source } from '../send';
import { Disc, Icon, Row, Sigil, TokenMark, lessMotion } from '../ui';
import { PRIVATE, useWallet } from '../wallet';
import { listedAddresses, publicAddresses } from '../wallet/addresses';

/** The names of the tokens and the networks, as a form writes them. */
const useNames = () => {
  const wallet = useWallet();
  const { tokens } = useStore(wallet.portfolio);
  const { networks } = useStore(wallet.networks);
  return {
    tokens,
    networks,
    networkName: (key: string): string => networks.find((n) => n.key === key)?.shortName ?? key,
    tokenName: (symbol: string): string => tokens.find((t) => t.symbol === symbol)?.name ?? symbol,
    priceOf: (symbol?: string): number => tokens.find((t) => t.symbol === symbol)?.price ?? 0,
  };
};

/** The wallet's data as a form needs it: what can pay, and the names of things. */
export const useSources = () => {
  const wallet = useWallet();
  const names = useNames();
  const { holdings } = useStore(wallet.portfolio);
  const { accounts, active } = useStore(wallet.accounts);
  const { sites } = useStore(wallet.sites);
  const { phase } = useStore(wallet.transfers);
  const addresses = listedAddresses(accounts, sites, holdings);
  return {
    ...names,
    addresses,
    /** The private balance first, then each public address. */
    sources: sourcesOf(holdings, names.tokens, addresses),
    /**
     * A public address of the wallet, also one that the list has no more. A form finds the address
     * that it chose here: the choice must not go to another address when its last funds go.
     */
    addressOf: (address?: string) => publicAddresses(accounts, sites).find((a) => a.address === address),
    /** The address in use: the first choice where a form needs one public address. */
    inUse: accounts.find((a) => a.index === active)?.address,
    /** One transaction at a time: the user can leave the screen of one that runs. */
    busy: phase === 'proving' || phase === 'sending',
  };
};

/** The picture of a source: a shield for the private balance, the sigil of a public address. */
export const SourcePicture = ({ owner, size = 36 }: { owner: string; size?: number }) => (owner === PRIVATE ? <Disc icon="shield" size={size} /> : <Sigil seed={owner} size={size} />);

/** The mark of the present choice in a list. */
export const chosenMark = (
  <span className="mark" role="img" aria-label="Chosen">
    <Icon name="check" size={18} />
  </span>
);

/** One row of a form's card. With `onClick` it opens a sheet to choose from. */
export const Pick = ({ name, picture, title, meta, end, onClick }: { name: string; picture: ReactNode; title: string; meta?: ReactNode; end?: ReactNode; onClick?: () => void }) => {
  const body = (
    <>
      {picture}
      <span className="row-main">
        <span className="row-title">{title}</span>
        {meta && <span className="row-meta">{meta}</span>}
      </span>
      {end}
      {onClick && <Icon name="chevronDown" size={16} />}
    </>
  );
  return onClick ? (
    <button type="button" className="pick" aria-haspopup="dialog" data-pick={name} onClick={onClick}>
      {body}
    </button>
  ) : (
    <div className="pick" data-pick={name}>
      {body}
    </div>
  );
};

/** The row of a source in a form's card. */
export const SourcePick = ({ source, onClick }: { source: Source; onClick?: () => void }) => (
  <Pick name="source" picture={<SourcePicture owner={source.owner} />} title={source.label} meta={source.owner === PRIVATE ? undefined : <span className="mono">{short(source.owner)}</span>} onClick={onClick} />
);

/** The row of the token that pays, with its network and what the source has of it. */
export const AssetPick = ({ asset, onClick }: { asset: Asset; onClick: () => void }) => {
  const { tokenName, networkName } = useNames();
  return (
    <Pick
      name="asset"
      picture={<TokenMark symbol={asset.token} size={36} />}
      title={tokenName(asset.token)}
      meta={networkName(asset.network)}
      end={
        <span className="bal">
          {amount(asset.amount)} {asset.token}
        </span>
      }
      onClick={onClick}
    />
  );
};

/**
 * The content of the sheet that chooses what pays. `why` says why a source is not a choice now. A
 * source with nothing is never one.
 */
export const SourceList = ({ sources, chosen, why, onPick }: { sources: Source[]; chosen?: string; why?: (source: Source) => string | undefined; onPick: (source: Source) => void }) => (
  <div data-sheet="source">
    {sources.map((s) => {
      const reason = why?.(s) ?? (s.assets.length === 0 ? 'Nothing to send' : undefined);
      return (
        <Row
          key={s.owner}
          leading={<SourcePicture owner={s.owner} size={40} />}
          title={s.label}
          meta={s.owner === PRIVATE ? 'Hides who pays' : <span className="mono">{short(s.owner)}</span>}
          end={
            <>
              <span className="row-value dim">{reason ?? usd(s.worth)}</span>
              {s.owner === chosen && chosenMark}
            </>
          }
          disabled={!!reason}
          onClick={() => onPick(s)}
        />
      );
    })}
  </div>
);

/** The content of the sheet that chooses a token: what the source has, on each network, with a choice of one network. */
export const AssetList = ({ source, chosen, onPick }: { source: Source; chosen?: Asset; onPick: (asset: Asset) => void }) => {
  const { networks, tokenName, networkName } = useNames();
  // The network of the list: none is all of them.
  const [only, setOnly] = useState('');
  const present = [...new Set(source.assets.map((a) => a.network))];
  return (
    <div data-sheet="asset">
      <p className="sheet-lead">What {source.owner === PRIVATE ? 'the private balance' : source.label} has.</p>
      {present.length > 1 && (
        <div className="chips">
          {['', ...present].map((key) => (
            <button key={key} type="button" className="chip-btn" aria-pressed={key === only} onClick={() => setOnly(key)}>
              {key && <i className="net-dot" style={{ background: networks.find((n) => n.key === key)?.color }} />}
              {key ? networkName(key) : 'All'}
            </button>
          ))}
        </div>
      )}
      {source.assets
        .filter((a) => !only || a.network === only)
        .map((a) => (
          <Row
            key={`${a.token} ${a.network}`}
            leading={<TokenMark symbol={a.token} />}
            title={tokenName(a.token)}
            meta={networkName(a.network)}
            trailing={`${amount(a.amount)} ${a.token}`}
            trailingMeta={usd(a.worth)}
            end={a.token === chosen?.token && a.network === chosen.network ? chosenMark : undefined}
            onClick={() => onPick(a)}
          />
        ))}
    </div>
  );
};

/** The content of the sheet that chooses one of the wallet's public addresses. */
export const AddressList = ({ addresses, chosen, onPick }: { addresses: { address: string; label: string }[]; chosen?: string; onPick: (address: string) => void }) => (
  <div data-sheet="address-list">
    {addresses.map((a) => (
      <Row key={a.address} leading={<Sigil seed={a.address} />} title={a.label} meta={<span className="mono">{short(a.address)}</span>} end={a.address === chosen ? chosenMark : undefined} onClick={() => onPick(a.address)} />
    ))}
  </div>
);

/**
 * A number for the amount field: at most `places` decimals, no zeros at its end, and no exponent.
 * JavaScript's own text of a number has an exponent below one millionth, which the field cannot read.
 */
const plain = (value: number, places: number): string => value.toLocaleString('en-US', { maximumFractionDigits: places, useGrouping: false });
/** A token amount for the field: 8 decimals. One below a millionth has all its digits: 8 decimals would cut most of it. */
const inToken = (value: number): string => plain(value, value < 1e-6 ? 18 : 8);
/** What an amount is for: one token on one network, of one source. */
const forWhat = (owner?: string, asset?: Asset): string => (owner && asset ? `${owner} ${asset.token} ${asset.network}` : '');

/**
 * The amount of a form: the typed text, in dollars or in the token, and what it is for `asset`
 * of the source `owner`. "Max" is the whole of what the source has, to its last unit, whatever the
 * field shows: the text of "Max" can be `0.00`, for a balance that is worth less than a cent.
 */
export const useAmount = (owner: string | undefined, asset: Asset | undefined, price: number, start?: number) => {
  const [unit, setUnit] = useState<'usd' | 'token'>(start === undefined ? 'usd' : 'token');
  const [text, setText] = useState(start === undefined ? '' : plain(start, 18));
  const [max, setMax] = useState(false);
  // What the amount is for can change with no choice of the user: the balance of the chosen token
  // went while the form was open, so the form shows another token, another network or another
  // source. The amount was not for that one, and "Max" would be all of it: the amount starts again.
  // A choice of the user says what is next (`keep`), so it is not such a change.
  const now = forWhat(owner, asset);
  const [was, setWas] = useState(now);
  if (now !== was) {
    setWas(now);
    if (was) {
      setText('');
      setMax(false);
    }
  }
  // A token without a price has no amount in dollars.
  const inUsd = unit === 'usd' && price > 0;
  const typed = parseAmount(text);
  const count = !asset ? 0 : max ? asset.amount : typed === null ? 0 : inUsd ? tokensFor(typed, price) : typed;
  return {
    text,
    inUsd,
    /** In whole tokens. */
    count,
    worth: !asset ? 0 : max ? asset.worth : count * price,
    /** The text is not a number. The text of "Max" is not read. */
    wrong: !max && text.trim() !== '' && typed === null,
    /** More than the source has. */
    over: !!asset && count > asset.amount * (1 + 1e-9),
    priced: price > 0,
    type: (next: string): void => {
      // Digits and the marks of a number only. `parseAmount` says if it is one.
      setText(next.replace(/[^\d.,]/g, ''));
      setMax(false);
    },
    /** The amount was for another token. */
    clear: (): void => {
      setText('');
      setMax(false);
    },
    /** The user chose another source or network for the same token: the text stays, and it is not "Max" any more. */
    keep: (nextOwner?: string, next?: Asset): void => {
      setMax(false);
      setWas(forWhat(nextOwner, next));
    },
    /** The same amount, in the other unit. */
    flip: (): void => {
      if (count > 0) setText(inUsd ? inToken(count) : (count * price).toFixed(2));
      setUnit(inUsd ? 'token' : 'usd');
    },
    all: (): void => {
      if (!asset) return;
      setMax(true);
      setText(inUsd ? asset.worth.toFixed(2) : inToken(asset.amount));
    },
  };
};

/**
 * The amount field of a form: large, with the switch to the other unit and "Max" below it. `holder`
 * is what has the asset, for the message of an amount that is too large.
 */
export const AmountInput = ({ value, asset, holder, inputRef }: { value: ReturnType<typeof useAmount>; asset: Asset; holder: string; inputRef?: Ref<HTMLInputElement> }) => {
  const { networkName } = useNames();
  const line = useRef<HTMLDivElement>(null);
  const { over, wrong, inUsd, text } = value;
  // The amount shakes one time, when it goes above what the source has.
  useEffect(() => {
    if (over && !lessMotion()) line.current?.animate({ transform: ['none', 'translateX(-7px)', 'translateX(6px)', 'translateX(-4px)', 'translateX(3px)', 'none'] }, 340);
  }, [over]);
  // The amount gets smaller as it gets longer. The "$" and the unit's name use room too.
  const letters = text.length + (inUsd ? 1 : Math.ceil(asset.token.length / 2) + 1);
  return (
    <div className={over || wrong ? 'amt bad' : 'amt'}>
      <div ref={line} className="amt-line" data-len={letters > 14 ? 'x' : letters > 10 ? 'l' : letters > 7 ? 'm' : 's'}>
        {inUsd && <span className="amt-cur">$</span>}
        <input
          ref={inputRef}
          className="amt-input"
          type="text"
          inputMode="decimal"
          placeholder="0"
          aria-label={inUsd ? 'Amount in dollars' : `Amount in ${asset.token}`}
          aria-invalid={over || wrong ? true : undefined}
          aria-describedby="amount-note"
          autoComplete="off"
          value={text}
          onChange={(e) => value.type(e.currentTarget.value)}
        />
        {!inUsd && <span className="amt-unit">{asset.token}</span>}
      </div>
      <div className="amt-tools">
        {value.priced && (
          <button type="button" className="tool" title={inUsd ? `Type the amount in ${asset.token}` : 'Type the amount in dollars'} data-tool="flip" onClick={value.flip}>
            <Icon name="flip" size={14} />
            {inUsd ? `${amount(value.count, 8)} ${asset.token}` : usd(value.worth)}
          </button>
        )}
        <button type="button" className="tool" data-tool="max" onClick={value.all}>
          Max
        </button>
      </div>
      <p id="amount-note" className="amt-note" role="status">
        {wrong ? 'Type an amount, such as 0.5.' : over ? `${holder} has ${amount(asset.amount)} ${asset.token} on ${networkName(asset.network)}.` : ''}
      </p>
    </div>
  );
};

/** The amount at the top of a review, with all its digits, and its value in dollars. */
export const ReviewAmount = ({ count, token, worth }: { count: number; token: string; worth?: number }) => (
  <p className="review-amt" data-len={amount(count, 18).length + token.length > 10 ? 'l' : 's'}>
    {amount(count, 18)} <i>{token}</i>
    {worth !== undefined && <small>{usd(worth)}</small>}
  </p>
);

/** A line of a review: a name and its value. */
export const ReviewLine = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="kvrow">
    <span className="k">{label}</span>
    <span className="q">{children}</span>
  </div>
);
