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

export function DecimalWarning({ previous, next, symbol }: { previous: number; next: number; symbol: string }) {
  const amount = fromUnits(10n ** BigInt(next), previous);
  return (
    <>
      <KeyValue label="Decimals">{previous} → {next}</KeyValue>
      <Notice tone="negative">
        <span className="wrap">This changes displayed balances and transfer amounts. If {previous} decimals is correct, entering 1 {symbol} will send {amount} {symbol}.</span>
      </Notice>
    </>
  );
}
