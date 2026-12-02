/** The parts that the screens of the open wallet share: the frame, the token choice, the amount, a transaction's progress. */
import { useEffect, useState } from 'react';
import type { ComponentProps, ReactNode } from 'react';
import { amount, parseAmount, plainAmount, usd } from '@ender/design';
import { useStore } from '@ender/react';

import { useNav } from '../nav';
import { Button, Card, Disclosure, Eye, Field, Icon, IconButton, Meter, Notice, Row, Sheet, TokenMark } from '../ui';
import { useWallet } from '../wallet';
import type { Side, Token } from '../wallet';

/**
 * A button that copies `text`. It says "Copied" for a short time. The browser can refuse the
 * clipboard, for example to a page that does not have the focus: the button then says so.
 */
export const CopyButton = ({ text, children, ...button }: { text: string; children: string } & Pick<ComponentProps<typeof Button>, 'variant' | 'size' | 'block'>) => {
  const [state, setState] = useState<'idle' | 'copied' | 'refused'>('idle');
  useEffect(() => {
    if (state !== 'copied') return;
    const timer = setTimeout(() => setState('idle'), 1600);
    return () => clearTimeout(timer);
  }, [state]);
  const copy = (): void =>
    void navigator.clipboard.writeText(text).then(
      () => setState('copied'),
      () => setState('refused'),
    );
  return (
    <>
      {state === 'refused' && <Notice tone="negative">The browser did not allow the copy.</Notice>}
      <Button {...button} icon={state === 'copied' ? 'check' : 'copy'} onClick={copy}>
        {state === 'copied' ? 'Copied' : children}
      </Button>
    </>
  );
};

/**
 * The way to copy the recovery phrase. It is closed until the user opens it, so the warning comes
 * before the button, and a user who writes the words on paper never sees either.
 */
export const CopyPhrase = ({ phrase }: { phrase: string }) => (
  <Disclosure title="Copy to the clipboard">
    <Notice>Not recommended. Other programs on this computer can read the clipboard.</Notice>
    <CopyButton text={phrase} variant="secondary" block>
      Copy the recovery phrase
    </CopyButton>
  </Disclosure>
);

/** A screen above home: a bar with the way back and the title, the content, and the actions at the bottom. */
export const Screen = ({ name, title, onBack, footer, children }: { name: string; title: string; onBack?: () => void; footer?: ReactNode; children: ReactNode }) => {
  const nav = useNav();
  return (
    <>
      <header className="bar">
        <IconButton icon="back" label="Back" onClick={onBack ?? nav.back} />
        <h1>{title}</h1>
      </header>
      <main className="scroll" data-screen={name}>
        {children}
      </main>
      {footer && <div className="actions">{footer}</div>}
    </>
  );
};

export const SIDE_OPTIONS = [
  { value: 'private', label: 'Private' },
  { value: 'public', label: 'Public' },
] as const;

/** A button that shows the chosen token, and the list to choose from. Each token shows what `side` holds of it. */
export const TokenSelect = ({ label, tokens, value, side, onChange }: { label: string; tokens: Token[]; value: string; side: Side; onChange: (symbol: string) => void }) => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="token-btn" aria-label={`${label}: ${value}`} onClick={() => setOpen(true)}>
        <TokenMark symbol={value} size={22} />
        {value}
        <Icon name="chevronDown" size={14} />
      </button>
      <Sheet title={label} open={open} onClose={() => setOpen(false)}>
        {tokens.map((t) => (
          <Row
            key={t.symbol}
            leading={<TokenMark symbol={t.symbol} />}
            title={t.name}
            meta={t.symbol}
            trailing={amount(t[side])}
            trailingMeta={usd(t[side] * t.price)}
            onClick={() => {
              onChange(t.symbol);
              setOpen(false);
            }}
          />
        ))}
      </Sheet>
    </>
  );
};

/** What is wrong with a typed amount, or null. An empty field is not wrong yet. */
export const amountError = (text: string, held: number, symbol: string, side: Side): string | null => {
  if (!text.trim()) return null;
  const value = parseAmount(text);
  if (value === null) return 'Type an amount, such as 0.5.';
  return value > held ? `The ${side} balance has ${amount(held)} ${symbol}.` : null;
};

/** The amount of a payment or a move, with the token choice and what the balance holds. */
export const AmountField = ({ tokens, token, side, text, onText, onToken }: { tokens: Token[]; token: Token; side: Side; text: string; onText: (text: string) => void; onToken: (symbol: string) => void }) => {
  const held = token[side];
  const value = parseAmount(text);
  return (
    <Field
      label="Amount"
      inputMode="decimal"
      autoComplete="off"
      placeholder="0"
      value={text}
      onText={onText}
      error={amountError(text, held, token.symbol, side)}
      trailing={<TokenSelect label="Token" tokens={tokens} value={token.symbol} side={side} onChange={onToken} />}
      hint={
        <>
          {value !== null ? `${usd(value * token.price)} · ` : ''}
          {amount(held)} {token.symbol} in the {side} balance{' '}
          {held > 0 && (
            <button type="button" className="link" onClick={() => onText(plainAmount(held))}>
              Use all
            </button>
          )}
        </>
      }
    />
  );
};

/**
 * A transaction from its start to its result, from the wallet's `transfers` state. No way back
 * while it runs. `onAgain` goes back to the step before, after a failure.
 */
export const TransferProgress = ({ name, doneTitle, summary, onAgain }: { name: string; doneTitle: string; summary: ReactNode; onAgain: () => void }) => {
  const wallet = useWallet();
  const nav = useNav();
  const transfer = useStore(wallet.transfers);
  const leave = (then?: () => void): void => {
    wallet.transfers.clear();
    then ? then() : nav.home();
  };
  const proving = transfer.phase === 'proving';
  // The same element in every phase: a screen reader says each change, the result too.
  const status = (
    <p className="sr" role="status">
      {transfer.phase === 'failed' ? `It did not go through. ${transfer.error ?? ''}` : transfer.phase === 'done' ? doneTitle : proving ? 'Making the proof' : 'Sending'}
    </p>
  );

  if (transfer.phase === 'failed') {
    return (
      <>
        {status}
        <main className="result" data-screen={`${name}-failed`}>
          <Eye size={96} still />
          <h1>It did not go through</h1>
          <p className="lead">Nothing left your wallet.</p>
          <div style={{ width: '100%', marginTop: 22, textAlign: 'left' }}>
            <Notice tone="negative">{transfer.error}</Notice>
          </div>
        </main>
        <div className="actions">
          <Button size="lg" block onClick={() => leave(onAgain)}>
            Try again
          </Button>
          <Button size="lg" variant="secondary" block onClick={() => leave()}>
            Close
          </Button>
        </div>
      </>
    );
  }

  if (transfer.phase === 'done') {
    const done = transfer.activity;
    return (
      <>
        {status}
        <main className="result" data-screen={`${name}-done`}>
          <span className="badge-ok">
            <Icon name="check" size={28} />
          </span>
          <h1>{doneTitle}</h1>
          <Card>{summary}</Card>
        </main>
        <div className="actions">
          <Button size="lg" block onClick={() => leave()}>
            Done
          </Button>
          {done && (
            <Button size="lg" variant="secondary" block onClick={() => leave(() => nav.home({ name: 'activity-detail', id: done.id }))}>
              See the details
            </Button>
          )}
        </div>
      </>
    );
  }

  return (
    <>
      {status}
      <main className="result" data-screen={`${name}-running`}>
        <Eye size={96} />
      <h1>{proving ? 'Making the proof' : 'Sending'}</h1>
      <p className="lead">{proving ? 'The proof hides the details of this transaction. This computer makes it, so it takes some seconds.' : 'On its way to the network.'}</p>
      {proving ? (
        <Meter value={transfer.progress ?? 0} label="Progress of the proof" />
      ) : (
        <div className="meter meter-wait" role="progressbar" aria-label="Sending">
          <i />
        </div>
      )}
      </main>
    </>
  );
};
