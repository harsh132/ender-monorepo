import { useState } from 'react';
import type { FormEvent } from 'react';
import { amount, chainShowsMove, parseAmount, short, usd } from '@ender/design';
import { useStore } from '@ender/react';

import { Button, Card, Fact, KeyValue, Notice, Segmented } from '../ui';
import { useWallet } from '../wallet';
import type { Side } from '../wallet';
import { AmountField, Screen, TransferProgress, amountError } from './parts';

const DIRECTIONS = [
  { value: 'private', label: 'Make private' },
  { value: 'public', label: 'Make public' },
] as const;

/** A move of the user's own funds from one balance into the other. */
export const Move = ({ to: firstTo, token: first }: { to: Side; token?: string }) => {
  const wallet = useWallet();
  const { tokens } = useStore(wallet.portfolio);
  const { accounts, active } = useStore(wallet.accounts);
  const [step, setStep] = useState<'form' | 'review' | 'run'>('form');
  const [to, setTo] = useState<Side>(firstTo);
  const from: Side = to === 'private' ? 'public' : 'private';
  // Start on a token that the paying balance holds.
  const [symbol, setSymbol] = useState(first ?? tokens.find((t) => t[firstTo === 'private' ? 'public' : 'private'] > 0)?.symbol ?? tokens[0]?.symbol ?? '');
  const [text, setText] = useState('');
  // One transaction at a time: the user can leave the screen of a payment that runs.
  const { phase } = useStore(wallet.transfers);
  const busy = step !== 'run' && (phase === 'proving' || phase === 'sending');

  const token = tokens.find((t) => t.symbol === symbol) ?? tokens[0];
  if (!token) return <Screen name="move" title="Move">{null}</Screen>;

  const account = accounts.find((a) => a.index === active) ?? accounts[0];
  const value = parseAmount(text);
  const ready = value !== null && !amountError(text, token[from], token.symbol, from);
  const title = to === 'private' ? 'Make private' : 'Make public';
  const where = (side: Side): string => (side === 'private' ? 'Your private balance' : `${account?.label ?? 'Your public address'}`);

  if (step === 'run') {
    return (
      <TransferProgress
        name="move"
        doneTitle={to === 'private' ? 'Now private' : 'Now public'}
        onAgain={() => setStep('review')}
        summary={
          <>
            <KeyValue label="Amount">
              {amount(value ?? 0, 18)} {token.symbol}
            </KeyValue>
            <KeyValue label="Now in">{where(to)}</KeyValue>
          </>
        }
      />
    );
  }

  if (step === 'review' && value !== null) {
    return (
      <Screen
        name="move-review"
        title="Check the move"
        onBack={() => setStep('form')}
        footer={
          <Button
            size="lg"
            block
            disabled={busy}
            onClick={() => {
              wallet.transfers.move({ to, token: token.symbol, amount: value });
              setStep('run');
            }}
          >
            {title}
          </Button>
        }
      >
        <div className="body">
          {busy && <Notice>Another transaction runs. Wait until it is over.</Notice>}
          <Card>
            <KeyValue label="From">{where(from)}</KeyValue>
            <KeyValue label="To">{where(to)}</KeyValue>
            {account && (
              <KeyValue label="Public address">
                <span className="mono">{short(account.address)}</span>
              </KeyValue>
            )}
            <KeyValue label="Amount">
              {amount(value, 18)} {token.symbol}
            </KeyValue>
            <KeyValue label="Value">{usd(value * token.price)}</KeyValue>
            <KeyValue label="Network fee">{wallet.transfers.fee(from)}</KeyValue>
          </Card>
          <Card>
            <Fact label="The chain shows">{chainShowsMove(to)}</Fact>
          </Card>
        </div>
      </Screen>
    );
  }

  const review = (e: FormEvent): void => {
    e.preventDefault();
    if (ready) setStep('review');
  };
  return (
    <form style={{ display: 'contents' }} onSubmit={review}>
      <Screen
        name="move"
        title={title}
        footer={
          <Button type="submit" size="lg" block disabled={!ready}>
            Review
          </Button>
        }
      >
        <div className="body">
          <Segmented label="Direction" options={DIRECTIONS} value={to} onChange={setTo} />
          <p className="caption">
            {to === 'private'
              ? 'Private funds are yours only: the chain does not show what you hold or what you do with them.'
              : 'Public funds sit at your public address, where every site and every person can see them.'}
          </p>
          <AmountField tokens={tokens} token={token} side={from} text={text} onText={setText} onToken={setSymbol} />
        </div>
      </Screen>
    </form>
  );
};
