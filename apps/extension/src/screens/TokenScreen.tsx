import { amount, usd } from '@ender/design';
import { useStore } from '@ender/react';

import { useNav } from '../nav';
import { Amount, Button, Icon, SectionHeader } from '../ui';
import { useWallet } from '../wallet';
import { Screen } from './parts';
import { ActivityRow } from './rows';

/** One token: what each balance holds of it, what to do with it, and its activity. */
export const TokenScreen = ({ symbol }: { symbol: string }) => {
  const wallet = useWallet();
  const nav = useNav();
  const token = useStore(wallet.portfolio).tokens.find((t) => t.symbol === symbol);
  const activity = useStore(wallet.activity).filter((a) => a.token === symbol || a.toToken === symbol);

  if (!token) {
    return (
      <Screen name="token" title={symbol}>
        <div className="empty" style={{ paddingTop: 48 }}>
          <h2>The wallet has no {symbol}</h2>
        </div>
      </Screen>
    );
  }
  const held = token.private + token.public;
  return (
    <Screen name="token" title={token.name}>
      <section className="summary" aria-label="Balance">
        <div>
          <Amount className="balance">{usd(held * token.price)}</Amount>
          <div className="caption" style={{ marginTop: 2 }}>
            {amount(held, 6)} {token.symbol} · {usd(token.price)} each
          </div>
        </div>
        <div className="split">
          <div className="cell">
            <div className="cell-label">
              <span className="accent">
                <Icon name="shield" size={13} />
              </span>
              Private
            </div>
            <div className="cell-value">
              {amount(token.private)} {token.symbol}
            </div>
            {token.private > 0 && (
              <button type="button" className="link" onClick={() => nav.go({ name: 'move', to: 'public', token: token.symbol })}>
                Make public
              </button>
            )}
          </div>
          <div className="cell">
            <div className="cell-label">Public</div>
            <div className="cell-value">
              {amount(token.public)} {token.symbol}
            </div>
            {token.public > 0 && (
              <button type="button" className="link" onClick={() => nav.go({ name: 'move', to: 'private', token: token.symbol })}>
                Make private
              </button>
            )}
          </div>
        </div>
        <div className="trio">
          <Button variant="secondary" icon="send" onClick={() => nav.go({ name: 'send', token: token.symbol })}>
            Send
          </Button>
          <Button variant="secondary" icon="receive" onClick={() => nav.go({ name: 'receive' })}>
            Receive
          </Button>
          <Button variant="secondary" icon="swap" onClick={() => nav.go({ name: 'swap', from: token.symbol })}>
            Swap
          </Button>
        </div>
      </section>
      <SectionHeader title="Activity" />
      {activity.map((a) => (
        <ActivityRow key={a.id} activity={a} onClick={() => nav.go({ name: 'activity-detail', id: a.id })} />
      ))}
      {activity.length === 0 && <p className="caption" style={{ padding: '6px 14px' }}>No activity with this token yet.</p>}
    </Screen>
  );
};
