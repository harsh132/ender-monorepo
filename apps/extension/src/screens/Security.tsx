/** The passkey, the password, the recovery phrase, and the end of the wallet on this browser. */
import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { useStore } from '@ender/react';
import { isAcceptablePassword, scorePassword } from '@ender/sdk';

import { Button, Checkbox, Field, Meter, Notice, Row, SectionHeader, Sheet, Switch } from '../ui';
import { useWallet } from '../wallet';
import { Screen } from './parts';

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** A password, and the action that needs it. The error of a refused password shows at the field. */
const PasswordForm = ({ action, submit, danger, children }: { action: (password: string) => Promise<unknown>; submit: string; danger?: boolean; children?: ReactNode }) => {
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = (e: FormEvent): void => {
    e.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError(null);
    action(password)
      .catch((err) => setError(message(err)))
      .finally(() => setBusy(false));
  };
  return (
    <form className="sheet-pad" onSubmit={run}>
      {children}
      <Field label="Password" type="password" autoComplete="current-password" autoFocus value={password} onText={setPassword} error={error} />
      <Button type="submit" size="lg" block variant={danger ? 'danger' : 'primary'} busy={busy} disabled={!password}>
        {submit}
      </Button>
    </form>
  );
};

const ChangePassword = ({ onDone }: { onDone: () => void }) => {
  const wallet = useWallet();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const strength = scorePassword(next);
  const ready = !!current && isAcceptablePassword(next) && next === again;
  const change = (e: FormEvent): void => {
    e.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    wallet.vault
      .changePassword(current, next)
      .then(onDone, (err) => setError(message(err)))
      .finally(() => setBusy(false));
  };
  return (
    <form className="sheet-pad" onSubmit={change}>
      <Field label="Password now" type="password" autoComplete="current-password" autoFocus value={current} onText={setCurrent} error={error} />
      <Field label="New password" type="password" autoComplete="new-password" value={next} onText={setNext} hint={next ? [strength.label, strength.hint].filter(Boolean).join('. ') : null} />
      {next && <Meter value={strength.score / 4} label="Password strength" tone={strength.score >= 3 ? 'accent' : strength.score === 2 ? 'warning' : 'negative'} />}
      <Field label="New password again" type="password" autoComplete="new-password" value={again} onText={setAgain} error={again && again !== next ? 'The two passwords are different.' : null} />
      <Button type="submit" size="lg" block busy={busy} disabled={!ready}>
        Change the password
      </Button>
    </form>
  );
};

/**
 * The recovery phrase, after the password. The phrase is this component's state only: the sheet
 * takes the component off the page when it closes, and a lookup that ends later finds nothing to
 * give the phrase to.
 */
const RevealPhrase = ({ onDone }: { onDone: () => void }) => {
  const wallet = useWallet();
  const [phrase, setPhrase] = useState<string | null>(null);
  if (!phrase) {
    return (
      <PasswordForm submit="Show the phrase" action={(password) => wallet.vault.revealPhrase(password).then(setPhrase)}>
        <Notice>Make sure that no person and no camera sees this window.</Notice>
      </PasswordForm>
    );
  }
  return (
    <div className="sheet-pad" data-phrase="shown">
      <Notice>These words open your wallet on every device. Show them to no person and no site.</Notice>
      <ol className="words">
        {phrase.split(' ').map((word, i) => (
          <li key={i}>{word}</li>
        ))}
      </ol>
      <Button size="lg" block onClick={onDone}>
        Done
      </Button>
    </div>
  );
};

export const Security = () => {
  const wallet = useWallet();
  const vault = useStore(wallet.vault);
  const [sheet, setSheet] = useState<'passkey' | 'password' | 'phrase' | 'delete' | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [kept, setKept] = useState(false);

  const close = (): void => {
    setSheet(null);
    setKept(false);
  };
  /**
   * An operation ended. The user can have closed its sheet and opened another one in that time:
   * only the operation's own sheet closes.
   */
  const finish = (which: NonNullable<typeof sheet>, said: string): void => {
    setSheet((current) => (current === which ? null : current));
    setNote(said);
  };
  const open = (which: NonNullable<typeof sheet>): void => {
    setNote(null);
    setError(null);
    setSheet(which);
  };
  const passkeyOff = (): void => {
    setNote(null);
    setError(null);
    wallet.vault.disableQuickUnlock().then(
      () => setNote('The passkey is off. The password opens the wallet.'),
      (err) => setError(message(err)),
    );
  };

  return (
    <Screen name="security" title="Security">
      <SectionHeader title="Unlock" />
      <Row
        title="Unlock with a passkey"
        meta="Your fingerprint, your face or this computer's PIN"
        end={<Switch label="Unlock with a passkey" checked={vault.quickUnlock} disabled={vault.busy !== null} onChange={(on) => (on ? open('passkey') : passkeyOff())} />}
      />
      <Row title="Change the password" onClick={() => open('password')} />
      <SectionHeader title="Recovery" />
      <Row title="Show the recovery phrase" meta="The only way to get the wallet back" onClick={() => open('phrase')} />
      <div className="body" aria-live="polite">
        {note && <Notice>{note}</Notice>}
        {error && <Notice tone="negative">{error}</Notice>}
        <Button variant="danger" size="lg" block onClick={() => open('delete')}>
          Delete the wallet from this browser
        </Button>
      </div>

      <Sheet title="Turn on the passkey" open={sheet === 'passkey'} onClose={close}>
        <PasswordForm
          submit="Turn on the passkey"
          action={(password) =>
            wallet.vault.enableQuickUnlock(password).then((on) => {
              // False: the user closed the passkey prompt. The sheet stays.
              if (on) finish('passkey', 'The passkey is on.');
            })
          }
        />
      </Sheet>

      <Sheet title="Change the password" open={sheet === 'password'} onClose={close}>
        <ChangePassword
          onDone={() => finish('password', 'The password is changed. The passkey is off: turn it on again with the new password.')}
        />
      </Sheet>

      <Sheet title="Recovery phrase" open={sheet === 'phrase'} onClose={close}>
        <RevealPhrase onDone={close} />
      </Sheet>

      <Sheet title="Delete the wallet" open={sheet === 'delete'} onClose={close}>
        <div className="sheet-pad">
          <Notice tone="negative">This takes the wallet off this browser. Your funds stay on the chain: the recovery phrase gets them back, and nothing else does.</Notice>
          <Checkbox checked={kept} onChange={setKept}>
            I have my recovery phrase, written down.
          </Checkbox>
          <Button variant="danger" size="lg" block disabled={!kept} busy={vault.busy === 'destroy'} onClick={() => void wallet.vault.destroy().catch((err) => setError(message(err)))}>
            Delete the wallet
          </Button>
        </div>
      </Sheet>
    </Screen>
  );
};
