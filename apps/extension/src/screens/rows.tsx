/** The list rows that more than one screen shows. */
import { addressKind, amount, clock, short, usd, when } from '@ender/design';
import { Disc, Row, Sigil, Veiled } from '../ui';
import type { Activity } from '../wallet';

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

/** The tokens of an activity, for the line below its value: what a swap gave, or what a payment or a move was in tokens. */
const tokensOf = (a: Activity): { count: string; unit: string } => (a.kind === 'swap' && a.toToken ? { count: amount(a.toAmount ?? 0), unit: a.toToken } : { count: amount(a.amount), unit: a.token });

/** The icon of an activity that has no other side to draw. */
export const iconOf = (a: Activity) => (a.kind === 'swap' ? 'swap' : a.kind === 'send' ? 'send' : a.kind === 'receive' ? 'receive' : 'shield');

/**
 * `grouped`: the row is below the head of its day, and has the hour only. `own`: the name of the
 * other side, when it is one of the wallet's addresses.
 */
export const ActivityRow = ({ activity, grouped, own, onClick }: { activity: Activity; grouped?: boolean; own?: string; onClick?: () => void }) => {
  const d = describe(activity);
  return (
    <Row
      leading={activity.counterparty ? <Sigil seed={activity.counterparty} /> : <Disc icon={iconOf(activity)} />}
      // An address is in the font of addresses. A name is a word.
      title={own ?? (activity.counterparty && addressKind(activity.counterparty) !== 'name' ? <span className="addr">{d.title}</span> : d.title)}
      meta={`${d.what} · ${grouped ? clock(activity.at) : when(activity.at)}`}
      trailing={
        <span className={d.incoming ? 'accent' : undefined}>
          <Veiled>{d.value}</Veiled>
        </span>
      }
      trailingMeta={<Veiled unit={tokensOf(activity).unit}>{tokensOf(activity).count}</Veiled>}
      onClick={onClick}
    />
  );
};
