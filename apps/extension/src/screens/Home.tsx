import { useStore } from '@ender/react';

import { usd } from '../format';
import { Amount, Chip, Icon, IconButton, SectionHeader, Sigil } from '../ui';
import { useWallet } from '../wallet';
import { ActivityRow, TokenRow, tokenValue } from './rows';

export const Home = () => {
  const wallet = useWallet();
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
          <span className="acct">
            <Sigil seed={account.address} size={26} />
            {account.label}
          </span>
        )}
        <span className="grow" />
        <Chip tone={network.isTestnet ? 'warning' : 'neutral'} dot>
          {network.shortName}
        </Chip>
        <IconButton icon="lock" label="Lock the wallet" onClick={() => wallet.vault.lock()} />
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
              <div className="cell-value">{usd(privateValue)}</div>
            </div>
            <div className="cell">
              <div className="cell-label">Public</div>
              <div className="cell-value">{usd(publicValue)}</div>
            </div>
          </div>
        </section>
        <SectionHeader title="Tokens" />
        {tokens.map((t) => (
          <TokenRow key={t.symbol} token={t} share={total ? tokenValue(t) / total : 0} />
        ))}
        <SectionHeader title="Recent" />
        {activity.slice(0, 3).map((a) => (
          <ActivityRow key={a.id} activity={a} />
        ))}
      </main>
      <footer className="foot">
        <i className="dot" />
        <span className="grow">Sample data: this build makes no wallet</span>
        <span>Alpha</span>
      </footer>
    </>
  );
};
