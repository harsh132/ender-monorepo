import { useState } from 'react';
import type { FormEvent } from 'react';
import { addressKind, amount, chainShowsSend, parseAmount, short, usd } from '@ender/design';
import { useStore } from '@ender/react';

import { Button, Card, Fact, Field, KeyValue, Segmented } from '../ui';
import { useWallet } from '../wallet';
import type { Side } from '../wallet';
import { AmountField, SIDE_OPTIONS, Screen, TransferProgress, amountError } from './parts';

const KIND_HINT = { private: 'A private address.', public: 'A public address.', name: 'A name. It stands for a public address.' } as const;

/** A payment: the form, a review that says what the chain shows, then the transaction. */
/** `token` and `to`: what the form has at its start. */
export const Send = ({ token: first, to: receiverGiven = '' }: { token?: string; to?: string }) => {
  const wallet = useWallet();
  const { tokens } = useStore(wallet.portfolio);
  const [step, setStep] = useState<'form' | 'review' | 'run'>('form');
  const [from, setFrom] = useState<Side>('private');
  const [to, setTo] = useState(receiverGiven);
  const [symbol, setSymbol] = useState(first ?? tokens[0]?.symbol ?? '');
  const [text, setText] = useState('');

  const token = tokens.find((t) => t.symbol === symbol) ?? tokens[0];
  if (!token) return <Screen name="send" title="Send">{null}</Screen>;

  const receiver = to.trim();
  const kind = addressKind(receiver);
  const value = parseAmount(text);
  const ready = kind !== null && value !== null && !amountError(text, token[from], token.symbol, from);

  if (step === 'run') {
    return (
      <TransferProgress
        name="send"
        doneTitle="Sent"
        onAgain={() => setStep('review')}
        summary={
          <>
            <KeyValue label="To">
              <span className="mono">{short(receiver)}</span>
            </KeyValue>
            <KeyValue label="Amount">
              {amount(value ?? 0, 18)} {token.symbol}
            </KeyValue>
          </>
        }
      />
    );
  }

  if (step === 'review' && kind && value !== null) {
    return (
      <Screen
        name="send-review"
        title="Check the payment"
        onBack={() => setStep('form')}
        footer={
          <Button
            size="lg"
            block
            onClick={() => {
              wallet.transfers.send({ from, to: receiver, token: token.symbol, amount: value });
              setStep('run');
            }}
          >
            Send {amount(value, 18)} {token.symbol}
          </Button>
        }
      >
        <div className="body">
          <Card>
            <KeyValue label="From">Your {from} balance</KeyValue>
            <KeyValue label="To">
              <span className="mono">{short(receiver)}</span>
            </KeyValue>
            <KeyValue label="Amount">
              {amount(value, 18)} {token.symbol}
            </KeyValue>
            <KeyValue label="Value">{usd(value * token.price)}</KeyValue>
            <KeyValue label="Network fee">{wallet.transfers.fee(from)}</KeyValue>
          </Card>
          <Card>
            <Fact label="The chain shows">{chainShowsSend(from, kind)}</Fact>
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
        name="send"
        title="Send"
        footer={
          <Button type="submit" size="lg" block disabled={!ready}>
            Review
          </Button>
        }
      >
        <div className="body">
          <Segmented label="Pay from" options={SIDE_OPTIONS} value={from} onChange={setFrom} />
          <Field
            label="To"
            placeholder="0zk…, 0x… or a name"
            autoComplete="off"
            spellCheck={false}
            autoFocus
            value={to}
            onText={setTo}
            error={receiver && !kind ? 'This is not an address or a name.' : null}
            hint={kind ? KIND_HINT[kind] : null}
          />
          <AmountField tokens={tokens} token={token} side={from} text={text} onText={setText} onToken={setSymbol} />
        </div>
      </Screen>
    </form>
  );
};
