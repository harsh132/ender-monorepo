import { useState } from 'react';
import { BUILT_IN_TOKENS } from '@ender/sdk';
import { short } from '@ender/design';
import { useStore } from '@ender/react';
import { Button, Disclosure, Field, Icon, Notice, Sheet } from '../ui';
import { useWallet, type TokenInfo } from '../wallet';
import { ConfirmChange, DecimalDefault, DecimalWarning } from './ConfirmChange';

export function TokenUnits({ choices, onSaved, label = 'Edit decimals' }: { choices: TokenInfo[]; label?: string; onSaved?: () => void }) {
  const wallet = useWallet();
  const { networks } = useStore(wallet.networks);
  const [editing, setEditing] = useState<TokenInfo | null>(null);
  const [value, setValue] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const name = (token: TokenInfo) => networks.find((n) => n.key === token.network)?.name ?? token.network;
  const next = /^\d{1,2}$/.test(value) ? Number(value) : NaN;
  const chainId = networks.find((n) => n.key === editing?.network)?.chainId;
  const reference = editing && chainId ? BUILT_IN_TOKENS[chainId]?.find((t) => t.address === editing.address)?.decimals : undefined;
  const save = async () => {
    if (!editing?.address || busy) return;
    setBusy(true);
    try {
      await wallet.portfolio.setDecimals(editing.network, editing.address, next);
      setEditing(null);
      setBusy(false);
      onSaved?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save decimals.');
      setBusy(false);
    }
  };
  return (
    <div className="part">
      <Disclosure title={label}>
        {choices.map((t) => (
          <button type="button" className="arow unit-option" key={`${t.network}:${t.address}`} onClick={() => {
            setEditing(t);
            setValue(String(t.decimals));
            setConfirming(false);
            setError('');
          }}>
            <span className="row-main"><span className="row-title">{t.symbol} · {name(t)}</span><span className="row-meta">{short(t.address!)}</span></span>
            <span>{t.decimals} decimals</span>
            <Icon name="chevronRight" size={16} />
          </button>
        ))}
      </Disclosure>
      {editing && !confirming && (
        <Sheet title="Edit decimals" open onClose={() => setEditing(null)}>
          <div className="sheet-pad">
            <p>{editing.symbol} · {name(editing)}</p>
            <p className="caption mono wrap">{editing.address}</p>
            <Field label="Decimals" inputMode="numeric" value={value} onText={setValue} error={next <= 36 ? null : 'Use a whole number from 0 to 36.'} />
            <DecimalDefault decimals={reference} value={next} onReset={setValue} />
            <Button block disabled={!(next <= 36) || next === editing.decimals} onClick={() => setConfirming(true)}>Review change</Button>
          </div>
        </Sheet>
      )}
      {editing && confirming && (
        <ConfirmChange title={next === reference ? "Restore default decimals?" : "Change token decimals?"} action="Save change" busy={busy} onConfirm={save} onCancel={() => setConfirming(false)}>
          <p>{editing.symbol} · {name(editing)}</p>
          <DecimalWarning previous={editing.decimals} reference={reference} next={next} symbol={editing.symbol} />
          {error && <Notice tone="negative">{error}</Notice>}
        </ConfirmChange>
      )}
    </div>
  );
}
