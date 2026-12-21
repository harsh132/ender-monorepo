import type { ReactNode } from 'react';
import { fromUnits } from '@ender/design';
import { Button, KeyValue, Notice, Sheet } from '../ui';

export function ConfirmChange({ title, action, danger, busy, onConfirm, onCancel, children }: {
  title: string;
  action: string;
  danger?: boolean;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  children: ReactNode;
}) {
  return (
    <Sheet title={title} open onClose={() => { if (!busy) onCancel(); }}>
      <div className="sheet-pad" data-sheet="confirm-change">
        {children}
        <div className="trio">
          <Button type="button" size="lg" variant="secondary" disabled={busy} onClick={onCancel}>Cancel</Button>
          <Button type="button" size="lg" variant={danger ? 'danger' : 'primary'} busy={busy} onClick={onConfirm}>{action}</Button>
        </div>
      </div>
    </Sheet>
  );
}

export function DecimalDefault({ decimals, value, onReset }: { decimals?: number; value: number; onReset: (text: string) => void }) {
  if (decimals === undefined) return null;
  return (
    <div className="decimal-default caption">
      <span>Ender default · {decimals} decimals</span>
      {value !== decimals && <button type="button" className="link" onClick={() => onReset(String(decimals))}>Use default</button>}
    </div>
  );
}

export function DecimalWarning({ previous, next, reference, symbol }: { previous: number; next: number; reference?: number; symbol: string }) {
  const amount = fromUnits(10n ** BigInt(next), reference ?? previous);
  return (
    <>
      <KeyValue label="Decimals">{previous} → {next}</KeyValue>
      {next === reference ? (
        <p>Balances and transfers will use Ender’s default of {next} decimals for {symbol} again.</p>
      ) : (
        <Notice tone="negative">
          <span className="wrap">This changes displayed balances and transfer amounts. {reference === undefined
            ? `Compared with your current setting of ${previous} decimals, entering 1 ${symbol} will send ${amount} ${symbol}.`
            : `Using Ender’s default of ${reference} decimals as the reference, entering 1 ${symbol} will send ${amount} ${symbol}.`}</span>
        </Notice>
      )}
    </>
  );
}
