/** The passkey, the password, the recovery phrase, and the end of the wallet on this browser. */
import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { useStore } from '@ender/react';
import { isAcceptablePassword, scorePassword } from '@ender/sdk';

import { Button, Checkbox, Field, Meter, Notice, Row, SectionHeader, Sheet, Switch } from '../ui';
import { useWallet } from '../wallet';
import { CopyPhrase, Screen } from './parts';

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * True while the form that asks is on the page. A sheet takes its form off the page when it closes,
 * and a sheet that opens again has a new form: a result that comes late belongs to neither.
 */
const useOnPage = (): (() => boolean) => {
  const here = useRef(true);
  useEffect(
    () => () => {
      here.current = false;
    },
    [],
  );
  return () => here.current;
};

/**
 * A password, and the action that needs it. The error of a refused password shows at the field.
 * `onDone` gets the action's result, and `here`: false when this form is gone from the page.
 */
const PasswordForm = <T,>({ action, onDone, submit, danger, children }: { action: (password: string) => Promise<T>; onDone?: (result: T, here: boolean) => void; submit: string; danger?: boolean; children?: ReactNode }) => {
  const onPage = useOnPage();
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = (e: FormEvent): void => {
    e.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError(null);
    action(password)
      .then(
        (result) => onDone?.(result, onPage()),
        (err) => setError(message(err)),
      )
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

/** As `PasswordForm`, for a wallet that a passkey opens: the button brings its prompt. */
const PasskeyForm = ({ action, submit, children }: { action: () => Promise<void>; submit: string; children: ReactNode }) => {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = (): void => {
    setBusy(true);
    setError(null);
    action()
      .catch((err) => setError(message(err)))
      .finally(() => setBusy(false));
  };
  return (
    <div className="sheet-pad">
      {children}
      {error && <Notice tone="negative">{error}</Notice>}
      <Button size="lg" block busy={busy} onClick={run}>
        {submit}
      </Button>
    </div>
  );
};

const ChangePassword = ({ onDone }: { onDone: (here: boolean) => void }) => {
  const wallet = useWallet();
  const onPage = useOnPage();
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
      .then(
        () => onDone(onPage()),
        (err) => setError(message(err)),
      )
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
 * (`secret`) takes the component off the page at once when it closes, and a lookup that ends later finds nothing to
 * give the phrase to.
 */
const RevealPhrase = ({ onDone, onSaved }: { onDone: () => void; onSaved: (here: boolean) => void }) => {
  const onPage = useOnPage();
  const [error, setError] = useState<string | null>(null);
  const wallet = useWallet();
  const { passkey } = useStore(wallet.vault);
  const [phrase, setPhrase] = useState<string | null>(null);
  if (!phrase) {
    return passkey ? (
      // Null: the user closed the prompt. The form stays.
      <PasskeyForm submit="Show the phrase" action={() => wallet.vault.revealPhraseWithPasskey().then(setPhrase)}>
        <Notice>Make sure that no person and no camera sees this window.</Notice>
      </PasskeyForm>
    ) : (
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
      <CopyPhrase phrase={phrase} />
      {passkey && !passkey.saved ? (
        // Home reminds the user of the phrase until this.
        <>
          {error && <Notice tone="negative">{error}</Notice>}
          <Button size="lg" block onClick={() => void wallet.vault.phraseSaved().then(() => onSaved(onPage()), (err) => setError(message(err)))}>
            I wrote them down
          </Button>
          <Button size="lg" variant="secondary" block onClick={onDone}>
            Not yet
          </Button>
        </>
      ) : (
        <Button size="lg" block onClick={onDone}>
          Done
        </Button>
      )}
    </div>
  );
};

/** `phrase`: the screen starts with the sheet of the recovery phrase open. */
export const Security = ({ phrase }: { phrase?: true }) => {
  const wallet = useWallet();
  const vault = useStore(wallet.vault);
  const [sheet, setSheet] = useState<'passkey' | 'password' | 'phrase' | 'delete' | null>(phrase ? 'phrase' : null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [kept, setKept] = useState(false);

  const close = (): void => {
    setSheet(null);
    setKept(false);
  };
  /**
   * An operation ended. The user can have closed its sheet in that time, and opened another one or
   * the same one again: the sheet closes only when the form that started the operation is still on
   * the page (`here`).
   */
  const finish = (here: boolean, said: string): void => {
    if (here) close();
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
      {vault.passkey ? (
        <Row title="Your passkey opens this wallet" meta={vault.passkey.synced ? 'Saved in your password manager' : 'On this device only'} />
      ) : (
        <>
          <Row
            title="Unlock with a passkey"
            meta="Fingerprint, face or PIN"
            end={<Switch label="Unlock with a passkey" checked={vault.quickUnlock} disabled={vault.busy !== null} onChange={(on) => (on ? open('passkey') : passkeyOff())} />}
          />
          <Row title="Change the password" onClick={() => open('password')} />
        </>
      )}
      <SectionHeader title="Recovery" />
      <Row title="Show the recovery phrase" meta={vault.passkey ? `${vault.passkey.saved ? '' : 'Not saved yet. '}The way back if you lose your passkey` : 'The only way to get the wallet back'} onClick={() => open('phrase')} />
      <div className="body" aria-live="polite">
        {note && <Notice>{note}</Notice>}
        {error && <Notice tone="negative">{error}</Notice>}
        <Button variant="danger" size="lg" block onClick={() => open('delete')}>
          Delete the wallet from this browser
        </Button>
      </div>

      {/* `secret`: a password is in these forms, and an operation that ends after a close must find its form gone (`here`). */}
      <Sheet title="Turn on the passkey" open={sheet === 'passkey'} onClose={close} secret>
        <PasswordForm
          submit="Turn on the passkey"
          action={(password) => wallet.vault.enableQuickUnlock(password)}
          // False: the user closed the passkey prompt. The sheet stays.
          onDone={(on, here) => on && finish(here, 'The passkey is on.')}
        />
      </Sheet>

      <Sheet title="Change the password" open={sheet === 'password'} onClose={close} secret>
        <ChangePassword
          onDone={(here) => finish(here, 'Password changed. The passkey is off: turn it on again.')}
        />
      </Sheet>

      <Sheet title="Recovery phrase" open={sheet === 'phrase'} onClose={close} secret>
        <RevealPhrase onDone={close} onSaved={(here) => finish(here, 'Your recovery phrase is marked as saved.')} />
      </Sheet>

      <Sheet title="Delete the wallet" open={sheet === 'delete'} onClose={close}>
        <div className="sheet-pad">
          <Notice tone="negative">This removes the wallet from this browser. The funds stay on the chain: only {vault.passkey ? 'your passkey or the recovery phrase' : 'the recovery phrase'} gets them back.</Notice>
          <Checkbox checked={kept} onChange={setKept}>
            {vault.passkey ? 'I have my passkey or my recovery phrase.' : 'I have my recovery phrase, written down.'}
          </Checkbox>
          <Button variant="danger" size="lg" block disabled={!kept} busy={vault.busy === 'destroy'} onClick={() => void wallet.vault.destroy().catch((err) => setError(message(err)))}>
            Delete the wallet
          </Button>
        </div>
      </Sheet>
    </Screen>
  );
};
