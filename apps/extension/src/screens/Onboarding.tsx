/**
 * The first run: a new wallet (show the phrase, set a password) or an existing one
 * (type the phrase, set a password), then the offer of a passkey.
 *
 * The phrase and the password live in this component's state until the flow ends, and nowhere else.
 */
import { useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { useStore } from '@ender/react';
import { isAcceptablePassword, scorePassword } from '@ender/sdk';

import { Button, Checkbox, Field, IconButton, Meter, Notice, useLandscape } from '../ui';
import { useWallet } from '../wallet';
import { Valley } from './Valley';
import { CopyPhrase } from './parts';

type Step = 'welcome' | 'phrase' | 'import' | 'password' | 'quick';
const STEPS: Record<'create' | 'import', Step[]> = { create: ['phrase', 'password', 'quick'], import: ['import', 'password', 'quick'] };

/** The engine takes a block from well before this time as the wallet's first one (`PHRASE_BLOCKS` in `packages/engine/src/quick-sync-r2.ts`). */
const NEW_PHRASE_MS = 10 * 60_000;

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const wordsOf = (phrase: string): string[] => phrase.trim().toLowerCase().split(/\s+/).filter(Boolean);

const SetupLandscape = () => {
  const landscape = useLandscape('Ender valley', 'banner', 'Lagoon');
  return <div aria-hidden="true" className="setup-landscape landscape" style={landscape} />;
};

const Frame = ({ step, steps, onBack, children, motion }: { motion: string; step: Step; steps: Step[]; onBack?: () => void; children: ReactNode }) => {
  const at = steps.indexOf(step) + 1;
  return (
    <main className="page" key={step} data-screen={step} data-motion={motion}>
      <div className="steps">
        {onBack ? <IconButton icon="back" label="Back" onClick={onBack} /> : <span style={{ width: 32 }} />}
        <Meter value={at / steps.length} label="Progress of the setup" />
        <span className="steps-n">
          {at} of {steps.length}
        </span>
      </div>
      {(step === 'password' || step === 'quick') && <SetupLandscape />}
      {children}
    </main>
  );
};

/**
 * `onOffer(true)` comes before this flow makes the vault: the flow must stay on the page when the
 * vault exists, for the passkey offer. `onOffer(false)` ends that: the flow is done, or it failed.
 */
export const Onboarding = ({ onOffer }: { onOffer: (active: boolean) => void }) => {
  const wallet = useWallet();
  const vault = useStore(wallet.vault);
  const [mode, setMode] = useState<'create' | 'import'>('create');
  const [step, setStep] = useState<Step>('welcome');
  const [motion, setMotion] = useState('unlock');
  const [phrase, setPhrase] = useState('');
  // When this page made the phrase.
  const madeAt = useRef(0);
  const [written, setWritten] = useState(false);
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [show, setShow] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const steps = STEPS[mode];
  const words = wordsOf(phrase);
  const go = (next: Step): void => {
    setError(null);
    setMotion(steps.indexOf(next) < steps.indexOf(step) ? 'back' : 'push');
    setStep(next);
  };
  const back = (): void => go(steps[steps.indexOf(step) - 1] ?? 'welcome');

  const startCreate = (): void => {
    setMode('create');
    setWritten(false);
    wallet.newPhrase().then(
      (fresh) => {
        setPhrase(fresh);
        madeAt.current = performance.now();
        go('phrase');
      },
      (e) => setError(message(e)),
    );
  };
  const startImport = (): void => {
    setMode('import');
    setPhrase('');
    go('import');
  };

  const strength = scorePassword(password);
  const passwordOk = isAcceptablePassword(password) && password === again;
  const creating = vault.busy === 'create';
  const create = (e: FormEvent): void => {
    e.preventDefault();
    if (!passwordOk || creating) return;
    setError(null);
    onOffer(true);
    // A phrase from a few minutes ago has no older private notes, so the first scan does not try
    // them. After that time the user can already use it on another device.
    const isNew = mode === 'create' && performance.now() - madeAt.current < NEW_PHRASE_MS;
    wallet.vault.create(words.join(' '), password, isNew).then(
      () => go('quick'),
      (err) => {
        onOffer(false);
        setError(message(err));
      },
    );
  };

  const finish = (): void => {
    setPhrase('');
    setPassword('');
    setAgain('');
    onOffer(false);
  };
  const turnOnPasskey = (): void =>
    void wallet.vault.enableQuickUnlock(password).then(
      // False: the user closed the prompt. The offer stays.
      (on) => on && finish(),
      (err) => setError(message(err)),
    );

  if (step === 'welcome') {
    return (
      <main className="page welcome" data-screen="welcome" data-motion={motion}>
        <Valley awake />
        <h1 className="center">A wallet with a private balance</h1>
        <p className="lead center">Hold, send and swap on Ethereum. You decide what the chain shows.</p>
        <div className="page-actions">
          {error && <Notice tone="negative">{error}</Notice>}
          <Button size="lg" block onClick={startCreate}>
            Create a new wallet
          </Button>
          <Button size="lg" variant="secondary" block onClick={startImport}>
            I have a recovery phrase
          </Button>
        </div>
      </main>
    );
  }

  if (step === 'phrase') {
    return (
      <Frame motion={motion} step={step} steps={steps} onBack={back}>
        <h1>Write down your recovery phrase</h1>
        <p className="lead">These words are the only way to get your wallet back. Ender cannot recover them. Keep them off this computer.</p>
        <ol className="words" style={{ marginTop: 18 }}>
          {words.map((word, i) => (
            <li key={i}>{word}</li>
          ))}
        </ol>
        <div style={{ marginTop: 12 }}>
          <CopyPhrase phrase={words.join(' ')} />
        </div>
        <div className="page-actions">
          <Checkbox checked={written} onChange={setWritten}>
            I wrote the words down, in this order.
          </Checkbox>
          <Button size="lg" block disabled={!written} onClick={() => go('password')}>
            Continue
          </Button>
        </div>
      </Frame>
    );
  }

  if (step === 'import') {
    const count = words.length;
    const countOk = count === 12 || count === 24;
    return (
      <Frame motion={motion} step={step} steps={steps} onBack={back}>
        <h1>Type your recovery phrase</h1>
        <p className="lead">12 or 24 words, with a space between them.</p>
        <div className="stack" style={{ marginTop: 18 }}>
          <Field label="Recovery phrase" hideLabel rows={4} placeholder="word word word…" value={phrase} onText={setPhrase} hint={count ? `${count} ${count === 1 ? 'word' : 'words'}` : null} />
        </div>
        <div className="page-actions">
          <Button size="lg" block disabled={!countOk} onClick={() => go('password')}>
            Continue
          </Button>
        </div>
      </Frame>
    );
  }

  if (step === 'password') {
    const tone = strength.score >= 3 ? 'accent' : strength.score === 2 ? 'warning' : 'negative';
    return (
      <Frame motion={motion} step={step} steps={steps} onBack={creating ? undefined : back}>
        <h1>Set a password</h1>
        <p className="lead">For this computer only. It does not replace the recovery phrase.</p>
        <form className="form" style={{ marginTop: 18 }} onSubmit={create}>
          <div className="stack" style={{ gap: 8 }}>
            <Field
              label="Password"
              type={show ? 'text' : 'password'}
              autoComplete="new-password"
              autoFocus
              value={password}
              onText={setPassword}
              hint={password ? [strength.label, strength.hint].filter(Boolean).join('. ') : null}
              // Not a stop for the Tab key: Tab goes from this field to "Password again".
              trailing={<IconButton icon="show" tabIndex={-1} label={show ? 'Hide the password' : 'Show the password'} aria-pressed={show} onClick={() => setShow(!show)} />}
            />
            {password && <Meter value={strength.score / 4} label="Password strength" tone={tone} />}
          </div>
          <Field label="Password again" type={show ? 'text' : 'password'} autoComplete="new-password" value={again} onText={setAgain} error={again && again !== password ? 'The two passwords are different.' : null} />
          <div className="page-actions">
            {error && <Notice tone="negative">{error}</Notice>}
            {creating && <Meter value={vault.progress ?? 0} label="Progress" />}
            <Button type="submit" size="lg" block busy={creating} disabled={!passwordOk}>
              {creating ? 'Locking the wallet…' : mode === 'create' ? 'Create the wallet' : 'Import the wallet'}
            </Button>
          </div>
        </form>
      </Frame>
    );
  }

  const turningOn = vault.busy === 'quick-unlock-on';
  return (
    <Frame motion={motion} step="quick" steps={steps}>
      <h1>Unlock with a passkey</h1>
      <p className="lead">Your fingerprint, your face or this computer's PIN opens the wallet. The password still works.</p>
      <div className="page-actions">
        {error && <Notice tone="negative">{error}</Notice>}
        <Button size="lg" block busy={turningOn} onClick={turnOnPasskey}>
          Turn on the passkey
        </Button>
        <Button size="lg" variant="secondary" block disabled={turningOn} onClick={finish}>
          Not now
        </Button>
      </div>
    </Frame>
  );
};
