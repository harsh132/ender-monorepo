/** The list rows that more than one screen shows. */
import { addressKind, amount, clock, short, usd, when } from '@ender/design';
import { useStore } from '@ender/react';

import { Disc, Row, Sigil, Veiled } from '../ui';
import { useWallet } from '../wallet';
import type { Activity, TokenInfo } from '../wallet';
import { tokenAt } from '../wallet/holdings';

/** The tokens of an activity: the one that it paid or got, and a swap's other side. */
export const tokensIn = (a: Activity, tokens: TokenInfo[]): { token: TokenInfo; to?: TokenInfo } => ({
  token: tokenAt(tokens, a.network, a.token),
  ...(a.toToken !== undefined && { to: tokenAt(tokens, a.network, a.toToken) }),
});

/**
 * What one activity says in a list: its title, its sub line and its value. With no dollar value at
 * that time, the value is the token amount.
 */
export const describe = (a: Activity, tokens: TokenInfo[]): { title: string; what: string; value: string; incoming: boolean } => {
  const mark = a.side === 'private' ? 'Private · ' : '';
  const { token, to } = tokensIn(a, tokens);
  const worth = a.usd === null ? `${amount(a.amount)} ${token.symbol}` : usd(a.usd);
  switch (a.kind) {
    // The mock does not keep the receiver that the user typed: after a reload, a payment has none.
    case 'send':
      return { title: a.counterparty ? short(a.counterparty) : `${token.symbol} payment`, what: `${mark}Sent`, value: `−${worth}`, incoming: false };
    case 'receive':
      return { title: a.counterparty ? short(a.counterparty) : `${token.symbol} payment`, what: `${mark}Received`, value: `+${worth}`, incoming: true };
    case 'swap':
      return { title: `${token.symbol} to ${to?.symbol}`, what: a.side === 'private' ? 'Private swap' : 'Swap', value: `${amount(a.amount)} ${token.symbol}`, incoming: false };
    case 'shield':
      return { title: 'Made private', what: 'From public', value: worth, incoming: false };
    case 'unshield':
      return { title: 'Made public', what: 'From private', value: worth, incoming: false };
    // Nothing left the address but its fee: the value is the allowance, in the token.
    case 'approve':
      return { title: `${token.symbol} approve`, what: a.approves === 'swap' ? 'For a swap' : 'For a make private', value: `${amount(a.amount)} ${token.symbol}`, incoming: false };
  }
};

/**
 * The tokens of an activity, for the line below its value: what a swap gave, or what a payment or a
 * move was in tokens. Nothing when the value is the token amount already.
 */
const tokensOf = (a: Activity, tokens: TokenInfo[]): { count: string; unit: string } | null => {
  const { token, to } = tokensIn(a, tokens);
  if (to && a.toAmount !== undefined) return { count: amount(a.toAmount), unit: to.symbol };
  return a.usd === null ? null : { count: amount(a.amount), unit: token.symbol };
};

/** The state of an activity on the chain, in words for the user. */
export const STATUS: Record<Activity['status'], string> = { pending: 'Waiting for a block', confirmed: 'Confirmed', failed: 'Failed' };

/** The icon of an activity that has no other side to draw. */
export const iconOf = (a: Activity) => (a.kind === 'swap' || a.approves === 'swap' ? 'swap' : a.kind === 'send' ? 'send' : a.kind === 'receive' ? 'receive' : 'shield');

/**
 * `grouped`: the row is below the head of its day, and has the hour only. `own`: the name of the
 * other side, when it is one of the wallet's addresses.
 */
export const ActivityRow = ({ activity, grouped, own, onClick }: { activity: Activity; grouped?: boolean; own?: string; onClick?: () => void }) => {
  const { tokens } = useStore(useWallet().portfolio);
  const d = describe(activity, tokens);
  const below = tokensOf(activity, tokens);
  return (
    <Row
      leading={activity.counterparty ? <Sigil seed={activity.counterparty} /> : <Disc icon={iconOf(activity)} />}
      // An address is in the font of addresses. A name is a word.
      title={own ?? (activity.counterparty && addressKind(activity.counterparty) !== 'name' ? <span className="addr">{d.title}</span> : d.title)}
      meta={`${d.what}${activity.status === 'confirmed' ? '' : ` · ${STATUS[activity.status]}`} · ${grouped ? clock(activity.at) : when(activity.at)}`}
      trailing={
        <span className={d.incoming ? 'accent' : undefined}>
          <Veiled>{d.value}</Veiled>
        </span>
      }
      trailingMeta={below && <Veiled unit={below.unit}>{below.count}</Veiled>}
      onClick={onClick}
    />
  );
};
