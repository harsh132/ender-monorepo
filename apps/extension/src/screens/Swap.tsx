import { useEffect, useState } from 'react';
import { amount, chainShowsSwap, parseAmount, plainAmount, usd } from '@ender/design';
import { useStore } from '@ender/react';

import { Button, Card, Fact, IconButton, KeyValue, Segmented } from '../ui';
import { useWallet } from '../wallet';
import type { Quote, Side } from '../wallet';
import { SIDE_OPTIONS, Screen, TokenSelect, TransferProgress, amountError } from './parts';

/** A swap inside one balance. Every fact is on the one page, so the button swaps. */
export const Swap = ({ from: first }: { from?: string }) => {
  const wallet = useWallet();
  const { tokens } = useStore(wallet.portfolio);
  const [running, setRunning] = useState(false);
  const [side, setSide] = useState<Side>('private');
  const [fromSymbol, setFromSymbol] = useState(first ?? tokens[0]?.symbol ?? '');
  const [toSymbol, setToSymbol] = useState(tokens.find((t) => t.symbol !== (first ?? tokens[0]?.symbol))?.symbol ?? '');
  const [text, setText] = useState('');
  const [quote, setQuote] = useState<Quote | null>(null);

  const value = parseAmount(text);
  useEffect(() => {
    setQuote(null);
    if (value === null || !fromSymbol || !toSymbol) return;
    // A newer amount or pair makes this answer stale.
    let current = true;
    wallet.transfers.quote({ side, from: fromSymbol, to: toSymbol, amount: value }).then(
      (q) => current && setQuote(q),
      () => {},
    );
    return () => {
      current = false;
    };
  }, [wallet, side, fromSymbol, toSymbol, value]);

  const from = tokens.find((t) => t.symbol === fromSymbol);
  const to = tokens.find((t) => t.symbol === toSymbol);
  if (!from || !to) return <Screen name="swap" title="Swap">{null}</Screen>;

  // One token cannot be on both sides: the other side takes the token that this side had.
  const pick = (which: 'from' | 'to', symbol: string): void => {
    if (which === 'from') {
      if (symbol === toSymbol) setToSymbol(fromSymbol);
      setFromSymbol(symbol);
    } else {
      if (symbol === fromSymbol) setFromSymbol(toSymbol);
      setToSymbol(symbol);
    }
  };
  const flip = (): void => {
    setFromSymbol(toSymbol);
    setToSymbol(fromSymbol);
    setText(quote ? plainAmount(quote.toAmount) : '');
  };

  const held = from[side];
  const error = amountError(text, held, from.symbol, side);
  // One transaction at a time: the user can leave the screen of a payment that runs.
  const { phase } = useStore(wallet.transfers);
  const busy = !running && (phase === 'proving' || phase === 'sending');
  const ready = value !== null && !error && quote !== null && !busy;
  const got = quote ? amount(quote.toAmount, 6) : value === null ? '0' : '…';
  // A long number gets smaller digits, so that it stays beside the token button. The limits are for
  // the dot font in the narrowest panel (360 pixels): each of its characters is 0.62 of its size wide.
  const long = (digits: string): 1 | 2 | undefined => (digits.length > 13 ? 2 : digits.length > 8 ? 1 : undefined);

  if (running) {
    return (
      <TransferProgress
        name="swap"
        doneTitle="Swapped"
        onAgain={() => setRunning(false)}
        summary={
          <>
            <KeyValue label="Paid">
              {amount(value ?? 0, 18)} {from.symbol}
            </KeyValue>
            <KeyValue label="Got">
              {quote ? amount(quote.toAmount) : ''} {to.symbol}
            </KeyValue>
          </>
        }
      />
    );
  }

  return (
    <Screen
      name="swap"
      title="Swap"
      footer={
        <Button
          size="lg"
          block
          disabled={!ready}
          onClick={() => {
            if (value === null) return;
            wallet.transfers.swap({ side, from: from.symbol, to: to.symbol, amount: value });
            setRunning(true);
          }}
        >
          {busy ? 'Another transaction runs' : value !== null && error ? `Not enough ${from.symbol}` : side === 'private' ? 'Swap privately' : 'Swap'}
        </Button>
      }
    >
      <div className="body" style={{ gap: 0 }}>
        <Segmented label="Balance to swap in" options={SIDE_OPTIONS} value={side} onChange={setSide} />
        <div className="swap-card" style={{ marginTop: 14 }}>
          <div className="swap-top">
            <span>You pay</span>
            <span>
              {amount(held)} {from.symbol}{' '}
              {held > 0 && (
                <button type="button" className="link" onClick={() => setText(plainAmount(held))}>
                  Use all
                </button>
              )}
            </span>
          </div>
          <div className="swap-row">
            <input className="swap-amount" data-long={long(text)} aria-label="Amount to pay" inputMode="decimal" autoComplete="off" placeholder="0" autoFocus value={text} onChange={(e) => setText(e.target.value)} />
            <TokenSelect label="Token to pay" tokens={tokens} value={from.symbol} side={side} onChange={(s) => pick('from', s)} />
          </div>
          <div className="caption">{text && value === null ? 'Type an amount, such as 0.5.' : usd((value ?? 0) * from.price)}</div>
        </div>
        <div className="flip">
          <IconButton icon="flip" label="Swap the two tokens" onClick={flip} />
        </div>
        <div className="swap-card">
          <div className="swap-top">
            <span>You get</span>
            <span>To your {side} balance</span>
          </div>
          <div className="swap-row">
            <output className="swap-amount" data-long={long(got)} aria-label="Amount to get" data-quote={quote ? 'ready' : 'none'}>
              {got}
            </output>
            <TokenSelect label="Token to get" tokens={tokens} value={to.symbol} side={side} onChange={(s) => pick('to', s)} />
          </div>
          <div className="caption">{usd((quote?.toAmount ?? 0) * to.price)}</div>
        </div>
        <Card className="swap-facts">
          <KeyValue label="Rate">{quote ? `1 ${from.symbol} = ${amount(quote.rate, 6)} ${to.symbol}` : '…'}</KeyValue>
          <KeyValue label="At least">{quote ? `${amount(quote.minimum, 6)} ${to.symbol}` : '…'}</KeyValue>
          <KeyValue label="Network fee">{wallet.transfers.fee(side)}</KeyValue>
          <Fact label="The chain shows">{chainShowsSwap(side)}</Fact>
        </Card>
      </div>
    </Screen>
  );
};
