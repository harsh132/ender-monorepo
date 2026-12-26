/** The list rows that more than one screen shows. */
import type { ReactNode } from 'react';
import { addressKind, clock, day, short, when } from '@ender/design';
import { useStore } from '@ender/react';

import { Disc, Num, Row, Sigil, Usd, Veiled } from '../ui';
import { useWallet } from '../wallet';
import type { Activity, TokenInfo } from '../wallet';
import { tokenAt } from '../wallet/holdings';
import { sentTitle } from '../wallet/nfts';
import { TokenNote } from './parts';
import { dappName } from '../registry';
import { siteName } from './SiteRequest';

/** The tokens of an activity: the one that it paid or got, and a swap's other side. */
export const tokensIn = (a: Activity, tokens: TokenInfo[]): { token: TokenInfo; to?: TokenInfo } => ({
  token: tokenAt(tokens, a.network, a.token),
  ...(a.toToken !== undefined && { to: tokenAt(tokens, a.network, a.toToken) }),
});

/** A token amount in a list: by the display rule, with no mark. The exact amount on hover, and in the activity's sheet. */
const listed = (count: string): ReactNode => <Num value={count} mark={false} />;

/**
 * What one activity says in a list: its title, its sub line and its value. With no dollar value at
 * that time, the value is the token amount.
 */
export const describe = (a: Activity, tokens: TokenInfo[]): { title: string; what: string; value: ReactNode; incoming: boolean } => {
  const mark = a.side === 'private' ? 'Private · ' : '';
  const { token, to } = tokensIn(a, tokens);
  const worth =
    a.usd === null ? (
      <>
        {listed(a.amount)} {token.symbol}
      </>
    ) : (
      <Usd value={a.usd} />
    );
  switch (a.kind) {
    // The mock does not keep the receiver that the user typed: after a reload, a payment has none.
    case 'send':
      return { title: a.counterparty ? short(a.counterparty) : `${token.symbol} payment`, what: `${mark}Sent`, value: <>−{worth}</>, incoming: false };
    // The sender of a private payment is only what the sender wrote: the details show it as that.
    case 'receive':
      return { title: a.counterparty && !claimed(a) ? short(a.counterparty) : `${token.symbol} payment`, what: `${mark}Received`, value: <>+{worth}</>, incoming: true };
    case 'swap':
      return {
        title: `${token.symbol} to ${to?.symbol}`,
        what: a.side === 'private' ? 'Private swap' : 'Swap',
        value: (
          <>
            {listed(a.amount)} {token.symbol}
          </>
        ),
        incoming: false,
      };
    case 'shield':
      return { title: 'Made private', what: 'From public', value: worth, incoming: false };
    case 'unshield':
      return { title: 'Made public', what: 'From private', value: worth, incoming: false };
    // Nothing left the address but its fee: the value is the allowance, in the token.
    case 'approve':
      return {
        title: `${token.symbol} approve`,
        what: a.approves === 'swap' ? 'For a swap' : 'For a make private',
        value: (
          <>
            {listed(a.amount)} {token.symbol}
          </>
        ),
        incoming: false,
      };
    // An NFT has no price and no token amount: how many, only when it is more than one.
    case 'nft':
      return { title: a.nft ? sentTitle(a.nft) : 'An NFT', what: `NFT sent${a.counterparty ? ` to ${short(a.counterparty)}` : ''}`, value: a.amount === '1' ? '' : <>−{listed(a.amount)}</>, incoming: false };
    // Sent for a site, from its own address. Its receiver is not a title: most of the time it is a contract.
    case 'site':
      return {
        title: a.site?.origin ? (dappName(a.site.origin) ?? siteName(a.site.origin)) : 'A site',
        what: a.site?.calls ? 'Calls for a site' : 'For a site',
        value: Number(a.amount) > 0 ? <>−{worth}</> : worth,
        incoming: false,
      };
  }
};

/**
 * The tokens of an activity, for the line below its value: what a swap gave, or what a payment or a
 * move was in tokens. Nothing when the value is the token amount already.
 */
const tokensOf = (a: Activity, tokens: TokenInfo[]): { count: string; unit: string } | null => {
  if (a.kind === 'nft') return null;
  const { token, to } = tokensIn(a, tokens);
  if (to && a.toAmount !== undefined) return { count: a.toAmount, unit: to.symbol };
  return a.usd === null ? null : { count: a.amount, unit: token.symbol };
};

/**
 * The sender's 0zk address and text of a payment into the private balance: the sender writes them
 * into the note, and no one checks them. A screen shows them as the sender's claim.
 */
export const claimed = (a: Activity): boolean => a.kind === 'receive' && a.side === 'private';

/** An activity with no time is of an unknown time: its group in a list, and its line. */
export const UNKNOWN_TIME = 'Time unknown';
export const dayOf = (a: Activity): string => (a.at === null ? UNKNOWN_TIME : day(a.at));

/** The state of an activity on the chain, in words for the user. With no hash, the wallet cannot see whether the network has it. */
export const statusOf = (a: Activity): string => (a.status === 'confirmed' ? 'Confirmed' : a.status === 'failed' ? 'Failed' : a.hash ? 'Waiting for a block' : 'Sent, waiting for the result');

/** The icon of an activity that has no other side to draw. */
export const iconOf = (a: Activity) =>
  a.kind === 'site' ? 'globe' : a.kind === 'nft' ? 'send' : a.kind === 'swap' || a.approves === 'swap' ? 'swap' : a.kind === 'send' ? 'send' : a.kind === 'receive' ? 'receive' : 'shield';

/**
 * `grouped`: the row is below the head of its day, and has the hour only. `own`: the name of the
 * other side, when it is one of the wallet's addresses.
 */
export const ActivityRow = ({ activity, grouped, own, onClick }: { activity: Activity; grouped?: boolean; own?: string; onClick?: () => void }) => {
  const { tokens } = useStore(useWallet().portfolio);
  const nft = activity.kind === 'nft';
  // A sent NFT's title is the NFT: the name of one of the wallet's addresses goes on its line.
  const d = { ...describe(activity, tokens), ...(nft && own && { what: `NFT sent to ${own}` }) };
  const below = tokensOf(activity, tokens);
  const { token } = tokensIn(activity, tokens);
  // A claimed sender gets no sigil: a sigil looks like an address that the wallet knows. A sent NFT's title is the NFT, and its receiver is on its line.
  const other = claimed(activity) || activity.kind === 'nft' ? undefined : activity.counterparty;
  // Below the head of the group "Time unknown", the row has no time.
  const time = activity.at === null ? (grouped ? null : UNKNOWN_TIME) : grouped ? clock(activity.at) : when(activity.at);
  return (
    <Row
      leading={other ? <Sigil seed={other} /> : <Disc icon={iconOf(activity)} />}
      // An address is in the font of addresses. A name is a word.
      title={nft ? d.title : (own ?? (other && addressKind(other) !== 'name' ? <span className="addr">{d.title}</span> : d.title))}
      meta={
        <>
          {`${d.what}${activity.nfts ? ' · NFTs too' : ''}${activity.status === 'confirmed' ? '' : ` · ${statusOf(activity)}`}${time ? ` · ${time}` : ''}`}
          {!token.builtIn && activity.kind !== 'nft' && (
            <>
              <br />
              <TokenNote token={token} />
            </>
          )}
        </>
      }
      trailing={
        d.value && (
          <span className={d.incoming ? 'accent' : undefined}>
            <Veiled>{d.value}</Veiled>
          </span>
        )
      }
      trailingMeta={below && <Veiled unit={below.unit}>{listed(below.count)}</Veiled>}
      onClick={onClick}
    />
  );
};
