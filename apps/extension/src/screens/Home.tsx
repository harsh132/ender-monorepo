import { useStore } from '@ender/react';

import { usd } from '../format';
import { useNav } from '../nav';
import { Amount, Button, Chip, Icon, IconButton, SectionHeader, Sigil } from '../ui';
import { useWallet } from '../wallet';
import { ActivityRow, TokenRow, tokenValue } from './rows';

export const Home = () => {
  const wallet = useWallet();
  const nav = useNav();
  const { accounts, active } = useStore(wallet.accounts);
  const network = useStore(wallet.networks).active;
  const { tokens } = useStore(wallet.portfolio);
  const activity = useStore(wallet.activity);

  const account = accounts.find((a) => a.index === active) ?? accounts[0];
  // Each part is rounded to cents first, so that the total is the sum of the two numbers below it.
  const cents = (value: number): number => Math.round(value * 100) / 100;
  const privateValue = cents(tokens.reduce((sum, t) => sum + t.private * t.price, 0));
  const publicValue = cents(tokens.reduce((sum, t) => sum + t.public * t.price, 0));
  const total = privateValue + publicValue;

  return (
    <>
      <header className="bar">
        {account && (
          <button type="button" className="acct" aria-label={`Account: ${account.label}`} onClick={() => nav.go({ name: 'accounts' })}>
            <Sigil seed={account.address} size={26} />
            <span className="acct-name">{account.label}</span>
            <Icon name="chevronDown" size={14} />
          </button>
        )}
        <span className="grow" />
        <Chip tone={network.isTestnet ? 'warning' : 'neutral'} dot>
          {network.shortName}
        </Chip>
        <IconButton icon="lock" label="Lock the wallet" onClick={() => wallet.vault.lock()} />
        <IconButton icon="settings" label="Settings" onClick={() => nav.go({ name: 'settings' })} />
      </header>
      <main className="scroll" data-screen="home">
        <section className="summary" aria-label="Balance">
          <Amount className="balance">{usd(total)}</Amount>
          <div className="split">
            <div className="cell">
              <div className="cell-label">
                <span className="accent">
                  <Icon name="shield" size={13} />
                </span>
                Private
              </div>
              <div className="cell-value" data-balance="private">
                {usd(privateValue)}
              </div>
            </div>
            <div className="cell">
              <div className="cell-label">
                <span className="grow">Public</span>
                {publicValue > 0 && (
                  <button type="button" className="link" onClick={() => nav.go({ name: 'move', to: 'private' })}>
                    Make private
                  </button>
                )}
              </div>
              <div className="cell-value" data-balance="public">
                {usd(publicValue)}
              </div>
            </div>
          </div>
          <div className="trio">
            <Button variant="secondary" icon="send" onClick={() => nav.go({ name: 'send' })}>
              Send
            </Button>
            <Button variant="secondary" icon="receive" onClick={() => nav.go({ name: 'receive' })}>
              Receive
            </Button>
            <Button variant="secondary" icon="swap" onClick={() => nav.go({ name: 'swap' })}>
              Swap
            </Button>
          </div>
        </section>
        <SectionHeader title="Tokens" />
        {tokens.map((t) => (
          <TokenRow key={t.symbol} token={t} share={total ? tokenValue(t) / total : 0} onClick={() => nav.go({ name: 'token', symbol: t.symbol })} />
        ))}
        <SectionHeader
          title="Recent"
          action={
            <button type="button" className="link" onClick={() => nav.go({ name: 'activity' })}>
              See all
            </button>
          }
        />
        {activity.slice(0, 3).map((a) => (
          <ActivityRow key={a.id} activity={a} onClick={() => nav.go({ name: 'activity-detail', id: a.id })} />
        ))}
        {activity.length === 0 && <p className="caption" style={{ padding: '6px 14px' }}>No activity yet.</p>}
      </main>
      <footer className="foot">
        <i className="dot" />
        <span className="grow">Sample data: this build makes no wallet</span>
        <span>Alpha</span>
      </footer>
    </>
  );
};
