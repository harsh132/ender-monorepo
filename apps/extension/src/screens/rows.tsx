/** The list rows that more than one screen shows. */
import { amount, short, usd, when } from '@ender/design';
import { Disc, Row, Sigil, TokenMark } from '../ui';
import type { Activity, Token } from '../wallet';

export const tokenValue = (t: Token): number => (t.private + t.public) * t.price;

export const TokenRow = ({ token, share, onClick }: { token: Token; share: number; onClick?: () => void }) => {
  const held = token.private + token.public;
  return (
    <Row
      leading={<TokenMark symbol={token.symbol} />}
      title={token.name}
      meta={`${amount(held)} ${token.symbol} · ${held ? Math.round((token.private / held) * 100) : 0}% private`}
      trailing={usd(tokenValue(token))}
      trailingMeta={`${(share * 100).toFixed(1)}%`}
      onClick={onClick}
    />
  );
};

/** What one activity says in a list: its title, its sub line and its amount. */
export const describe = (a: Activity): { title: string; what: string; value: string; incoming: boolean } => {
  const mark = a.side === 'private' ? 'Private · ' : '';
  switch (a.kind) {
    // The mock does not keep the receiver that the user typed: after a reload, a payment has none.
    case 'send':
      return { title: a.counterparty ? short(a.counterparty) : `${a.token} payment`, what: `${mark}Sent`, value: `−${usd(a.usd)}`, incoming: false };
    case 'receive':
      return { title: a.counterparty ? short(a.counterparty) : `${a.token} payment`, what: `${mark}Received`, value: `+${usd(a.usd)}`, incoming: true };
    case 'swap':
      return { title: `${a.token} to ${a.toToken}`, what: a.side === 'private' ? 'Private swap' : 'Swap', value: `${amount(a.amount)} ${a.token}`, incoming: false };
    case 'shield':
      return { title: 'Made private', what: 'From public', value: usd(a.usd), incoming: false };
    case 'unshield':
      return { title: 'Made public', what: 'From private', value: usd(a.usd), incoming: false };
  }
};

export const ActivityRow = ({ activity, onClick }: { activity: Activity; onClick?: () => void }) => {
  const d = describe(activity);
  const icon = activity.kind === 'swap' ? 'swap' : activity.kind === 'send' ? 'send' : activity.kind === 'receive' ? 'receive' : 'shield';
  return (
    <Row
      leading={activity.counterparty ? <Sigil seed={activity.counterparty} /> : <Disc icon={icon} />}
      title={d.title}
      meta={`${d.what} · ${when(activity.at)}`}
      trailing={<span className={d.incoming ? 'accent' : undefined}>{d.value}</span>}
      onClick={onClick}
    />
  );
};
