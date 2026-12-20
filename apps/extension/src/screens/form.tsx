/**
 * The parts of a form that pays: what pays, its token on a network, and the amount. A payment, a
 * move between the two balances and a swap use them, with a review in a sheet.
 */
import { useEffect, useRef, useState } from 'react';
import type { ReactNode, Ref } from 'react';
import { addressKindText, feeUsd, fromUnits, rounded, short, toUnits } from '@ender/design';
import type { AddressKind } from '@ender/design';
import { useStore } from '@ender/react';

import { countOf, sameToken, sourcesOf } from '../send';
import type { Asset, Source } from '../send';
import { Disc, Icon, IconButton, Num, Row, Signed, Sigil, TokenMark, Usd, lessMotion } from '../ui';
import { NetworkIcon } from '../ui/NetworkIcon';
import { PRIVATE, useWallet } from '../wallet';
import type { TokenInfo } from '../wallet';
import { listedAddresses, publicAddresses } from '../wallet/addresses';
import { TokenNote } from './parts';

/** The tokens and the names of the networks, as a form writes them. */
const useNames = () => {
  const wallet = useWallet();
  const { tokens } = useStore(wallet.portfolio);
  const { networks } = useStore(wallet.networks);
  return {
    tokens,
    networks,
    networkName: (key: string): string => networks.find((n) => n.key === key)?.shortName ?? key,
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
    /** One transaction is signed and sent at a time: the user can leave the screen of one that runs. */
    busy: phase === 'proving' || phase === 'sending',
  };
};

/** A text that can still become an address or a name: the user is typing it. */
export const UNFINISHED = /^(0x[0-9a-fA-F]{0,40}|0zk[0-9a-z]*|[a-z0-9-]+(\.[a-z0-9-]*)*)$/i;

/**
 * The receiver of a form: a field, or the receiver that the user chose (`chosen`, once the text is a
 * whole address or a name), with a way to change it. `hint`: a fault, in words for the user.
 */
export const ReceiverField = ({ to, onTo, chosen, placeholder, hint }: { to: string; onTo: (to: string) => void; chosen: { title: ReactNode; meta?: ReactNode } | null; placeholder: string; hint: string | null }) => (
  <>
    <div className="send-card">
      {chosen ? (
        <div className="to-row" data-to="chosen">
          <Sigil seed={to.trim()} size={36} />
          <span className="row-main">
            <span className="row-title">{chosen.title}</span>
            {chosen.meta && <span className="row-meta">{chosen.meta}</span>}
          </span>
          <IconButton icon="close" label="Change the receiver" onClick={() => onTo('')} />
        </div>
      ) : (
        <div className="to-row">
          <input
            className="to-input"
            type="text"
            aria-label="To"
            aria-invalid={hint ? true : undefined}
            aria-describedby="send-hint"
            placeholder={placeholder}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            autoFocus
            value={to}
            onChange={(e) => onTo(e.currentTarget.value)}
          />
        </div>
      )}
    </div>
    <p id="send-hint" className={hint ? 'send-hint bad' : 'send-hint'} role={hint ? 'alert' : undefined}>
      {hint ?? (to.trim() && !chosen ? 'Type the whole address, or a name such as mira.eth.' : '')}
    </p>
  </>
);

/** The kind of an address, as an icon: a private address, a public address, or a name. */
export const KindMark = ({ kind }: { kind: AddressKind }) => (
  <span className="kind" role="img" aria-label={addressKindText[kind]} title={addressKindText[kind]}>
    <Icon name={kind === 'private' ? 'shield' : kind === 'name' ? 'at' : 'globe'} size={13} />
  </span>
);

/** The mark of a receiver that the wallet never paid: it can be a mistake, or an address that only looks like a known one. */
export const NewTag = () => (
  <span className="tag" title="The wallet never paid this address">
    New
  </span>
);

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
  const { networkName } = useNames();
  return (
    <Pick
      name="asset"
      picture={<TokenMark symbol={asset.token.symbol} builtIn={asset.token.builtIn} size={36} />}
      title={asset.token.name}
      meta={<TokenWhere token={asset.token} />}
      // A picker is a list's row: rounded down, with no mark, and the exact amount on hover.
      end={
        <span className="bal">
          <Num value={asset.amount} round="down" mark={false} /> {asset.token.symbol}
        </span>
      }
      onClick={onClick}
    />
  );
};

/** The network of a token, and on a line of its own, the mark of one that is not built in: a row has no room for both on one line. */
const TokenWhere = ({ token }: { token: TokenInfo }) => {
  const { networkName } = useNames();
  return (
    <>
      {networkName(token.network)}
      {!token.builtIn && (
        <>
          <br />
          <TokenNote token={token} />
        </>
      )}
    </>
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
          meta={s.owner === PRIVATE ? undefined : <span className="mono">{short(s.owner)}</span>}
          end={
            <>
              <span className="row-value dim">{reason ?? s.worth}</span>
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
  const { networks, networkName } = useNames();
  // The network of the list: none is all of them.
  const [only, setOnly] = useState('');
  const present = [...new Set(source.assets.map((a) => a.token.network))];
  return (
    <div data-sheet="asset">
      <p className="sheet-lead">What {source.owner === PRIVATE ? 'the private balance' : source.label} has.</p>
      {present.length > 1 && (
        <div className="chips">
          {['', ...present].map((key) => (
            <button key={key} type="button" className="chip-btn" aria-pressed={key === only} onClick={() => setOnly(key)}>
              {key && <NetworkIcon network={networks.find((n) => n.key === key) ?? { chainId: 0, name: networkName(key) }} size={16} />}
              {key ? networkName(key) : 'All'}
            </button>
          ))}
        </div>
      )}
      {source.assets
        .filter((a) => !only || a.token.network === only)
        .map((a) => (
          <Row
            key={`${a.token.network} ${a.token.address}`}
            leading={<TokenMark symbol={a.token.symbol} builtIn={a.token.builtIn} />}
            title={a.token.name}
            meta={<TokenWhere token={a.token} />}
            // A list: what the source has, rounded down, with no mark. The exact amount on hover.
            trailing={
              <>
                <Num value={a.amount} round="down" mark={false} /> {a.token.symbol}
              </>
            }
            // A token with no price has no dollar value.
            trailingMeta={a.token.price === null ? undefined : <Usd value={a.worth} round="down" />}
            end={sameToken(a.token, chosen?.token) ? chosenMark : undefined}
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
 * Decimal text for the amount field: 8 decimals at most, rounded, with no exponent. Below one
 * millionth, all its digits: 8 decimals would cut most of it.
 */
const inToken = (text: string): string => (Number(text) < 1e-6 ? text : new Intl.NumberFormat('en-US', { maximumFractionDigits: 8, useGrouping: false }).format(text as unknown as number));
/** What an amount is for: one token on one network, of one source. */
const forWhat = (owner?: string, asset?: Asset): string => (owner && asset ? `${owner} ${asset.token.network} ${asset.token.address}` : '');

/**
 * The amount of a form: the typed text, in dollars or in the token, and what it is for `asset`
 * of the source `owner`. "Max" is the whole of what the source has, to its last unit, whatever the
 * field shows: the text of "Max" can be `0.00`, for a balance that is worth less than a cent.
 *
 * `count` is what the form gives to the wallet (`countOf`): decimal text in whole tokens, or null.
 */
export const useAmount = (owner: string | undefined, asset: Asset | undefined, start?: string) => {
  const [unit, setUnit] = useState<'usd' | 'token'>(start === undefined ? 'usd' : 'token');
  const [text, setText] = useState(start ?? '');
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
  const price = asset?.token.price ?? 0;
  // A token without a price has no amount in dollars.
  const priced = price > 0;
  const inUsd = unit === 'usd' && priced;
  // `wrong`: the text is not a number, or it has more decimals than the token (`fine`: the note
  // says how many it can have). The text of "Max" is not read. `over`: more than the source has.
  const { count, wrong, fine, over } = countOf(asset, text, inUsd, max);
  return {
    text,
    inUsd,
    count,
    /** "Max": the whole of what the source has. */
    max,
    /** Only for show. Null: the token has no price. */
    worth: !asset || !priced ? null : max ? asset.worth : count === null ? 0 : Number(count) * price,
    wrong,
    fine,
    over,
    priced,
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
      if (count !== null) setText(inUsd ? inToken(count) : (Number(count) * price).toFixed(2));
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
  const symbol = asset.token.symbol;
  const letters = text.length + (inUsd ? 1 : Math.ceil(symbol.length / 2) + 1);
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
          aria-label={inUsd ? 'Amount in dollars' : `Amount in ${symbol}`}
          aria-invalid={over || wrong ? true : undefined}
          aria-describedby="amount-note"
          autoComplete="off"
          value={text}
          onChange={(e) => value.type(e.currentTarget.value)}
        />
        {!inUsd && <span className="amt-unit">{symbol}</span>}
      </div>
      <div className="amt-tools">
        {value.priced && (
          <button type="button" className="tool" title={inUsd ? `Type the amount in ${symbol}` : 'Type the amount in dollars'} data-tool="flip" onClick={value.flip}>
            <Icon name="flip" size={14} />
            {inUsd ? (
              <>
                <Num value={value.count ?? '0'} /> {symbol}
              </>
            ) : (
              <Usd value={value.worth ?? 0} />
            )}
          </button>
        )}
        <button type="button" className="tool" data-tool="max" onClick={value.all}>
          Max
        </button>
      </div>
      <p id="amount-note" className="amt-note" role="status">
        {value.fine ? (
          `An amount of ${symbol} can have ${asset.token.decimals} decimals at most.`
        ) : wrong ? (
          'Type an amount, such as 0.5.'
        ) : over ? (
          <>
            {holder} has <Num value={asset.amount} round="down" /> {symbol} on {networkName(asset.token.network)}.
          </>
        ) : (
          ''
        )}
      </p>
    </div>
  );
};

/** The count of characters of an amount with all its digits: a long one takes a smaller font. */
export const lengthOf = (count: string): number => rounded(count).exact.length;

/**
 * The amount at the top of a review, with all its digits from its text (those after the rounded
 * ones dim), and its value in dollars (none for a token with no price). A token that is not built
 * in has its mark and its contract.
 */
export const ReviewAmount = ({ count, token, worth }: { count: string; token: TokenInfo; worth: number | null }) => (
  <p className="review-amt" data-len={lengthOf(count) + token.symbol.length > 10 ? 'l' : 's'}>
    <Signed value={count} /> <i>{token.symbol}</i>
    {!token.builtIn && (
      <small>
        <TokenNote token={token} />
      </small>
    )}
    {worth !== null && (
      <small>
        <Usd value={worth} />
      </small>
    )}
  </p>
);

/**
 * The network fee of a review: the most that it can be, in dollars rounded up to the cent, or with
 * no price, in the native currency (`native`) rounded up. The exact fee on hover. Null: a sponsor
 * pays. It never names the payer: the "From" line names an account that pays, and the lines of what
 * the chain shows name an account whose fee payment the chain links.
 */
export const feeText = (fee: string | null, native: TokenInfo | undefined): ReactNode =>
  fee === null ? (
    'Sponsored'
  ) : (
    // `data-fee`: the exact most fee, for the checks; the text rounds it up.
    <span data-fee={fee}>
      {'≤ '}
      {native?.price ? (
        <span title={`${rounded(fee).exact} ${native.symbol}`}>{feeUsd(fee, native.price)}</span>
      ) : (
        <>
          <Num value={fee} round="up" mark={false} /> {native?.symbol ?? ''}
        </>
      )}
    </span>
  );

/** What arrives of an amount, after RAILGUN's fee: exact, from the texts. */
export const arrivesOf = (count: string, railgunFee: string, decimals: number): string => fromUnits(toUnits(count, decimals)! - toUnits(railgunFee, decimals)!, decimals);

/** A line of a review: a name and its value. */
export const ReviewLine = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="kvrow">
    <span className="k">{label}</span>
    <span className="q">{children}</span>
  </div>
);
