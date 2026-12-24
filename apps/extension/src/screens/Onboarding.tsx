/**
 * The first run. A new wallet: a passkey alone, or a phrase to write down and a password. An existing
 * one: its passkey, or its phrase and a password. A wallet with a password then gets the offer of a
 * passkey to unlock it. Each way ends at "ready".
 *
 * The phrase and the password live in this component's state until the flow ends, and nowhere else.
 */
import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { short } from '@ender/design';
import { useStore } from '@ender/react';
import { isAcceptablePassword, scorePassword } from '@ender/sdk';

import { Button, Checkbox, Field, IconButton, Meter, Notice, Segmented, useLandscape } from '../ui';
import { useBrowserBack } from '../back';
import type { Route } from '../nav';
import { useWallet } from '../wallet';
import { canHoldWallet } from '../wallet/passkey';
import { Way } from './Receive';
import { Valley } from './Valley';
import { WebEndy } from './WebEndy';
import { CopyPhrase } from './parts';

type Step = 'welcome' | 'choose' | 'open' | 'phrase' | 'import' | 'password' | 'quick' | 'device' | 'words' | 'ready';
const STEPS: Record<'create' | 'import', Step[]> = { create: ['phrase', 'password', 'quick'], import: ['import', 'password', 'quick'] };

/** How far each page is from the first one, for the browser's Back. */
const DEPTH: Record<Step, number> = { welcome: 0, choose: 1, open: 1, ready: 1, phrase: 2, import: 2, device: 2, quick: 2, password: 3, words: 3 };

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

/** What the chain shows of the same payment, from the public balance and between two private ones: the reason for this wallet, before it asks for anything. */
const PaymentDemo = () => {
  const [side, setSide] = useState<'private' | 'public'>('private');
  const parts = side === 'private' ? ['Hidden', 'Hidden', 'Hidden'] : ['Your address', 'Their address', '0.05 ETH'];
  return (
    <section className="demo" aria-label="What anyone can see of a payment">
      <Segmented label="Payment" options={[{ value: 'public', label: 'Public payment' }, { value: 'private', label: 'Private payment' }]} value={side} onChange={setSide} />
      <p className="caption">What anyone can see</p>
      <dl aria-live="polite">
        {['From', 'To', 'Amount'].map((name, i) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd data-hidden={side === 'private' || undefined}>{parts[i]}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
};

/** The wallet's own landscape, with Endy in it. The private address comes from RAILGUN's engine some seconds after the wallet is made: until then, the setup's landscape. */
const ReadyLandscape = ({ address }: { address: string }) => {
  const landscape = useLandscape(address || 'Ender valley', 'banner', address ? undefined : 'Lagoon');
  return (
    <div className="ready-landscape landscape" style={landscape}>
      {__WEB__ ? <WebEndy valley /> : <img className="valley-endy" src="art/endy.svg" alt="" />}
    </div>
  );
};

/**
 * `onOffer(true)` comes before this flow makes the vault: the flow must stay on the page when the
 * vault exists, for the passkey offer. `onOffer(false)` ends that: the flow is done, or it failed.
 * `then`: the screen that the wallet opens with.
 */
export const Onboarding = ({ onOffer }: { onOffer: (active: boolean, then?: Route) => void }) => {
  const wallet = useWallet();
  const vault = useStore(wallet.vault);
  const { privateAddress } = useStore(wallet.accounts);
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
  const asking = useRef(false);
  // A passkey of the user opened this wallet: the last page says which one it is.
  const [restored, setRestored] = useState(false);
  // False: this browser says that no passkey can hold a wallet.
  const [passkeys, setPasskeys] = useState(true);
  useEffect(() => void canHoldWallet().then(setPasskeys), []);

  const steps = STEPS[mode];
  const words = wordsOf(phrase);
  const go = (next: Step): void => {
    setError(null);
    setMotion(steps.indexOf(next) < steps.indexOf(step) ? 'back' : 'push');
    setStep(next);
  };
  const forget = (): void => {
    setPhrase('');
    setPassword('');
    setAgain('');
  };
  const back = (): void => {
    const before = steps[steps.indexOf(step) - 1];
    // The user leaves this way of making a wallet: its phrase and its password go too.
    if (!before) forget();
    go(before ?? (mode === 'create' ? 'choose' : 'open'));
  };
  const home = (): void => {
    setError(null);
    setMotion('back');
    setStep('welcome');
  };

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

  /** The passkey's prompt, then the wallet. A cancel leaves the page as it is. */
  const withPasskey = (which: 'create' | 'restore'): void => {
    // The core's "busy" comes a moment after the click: a second click must not start a second one, and end the offer of the first.
    if (asking.current) return;
    asking.current = true;
    setError(null);
    setMode(which === 'create' ? 'create' : 'import');
    onOffer(true);
    const made = which === 'create' ? wallet.vault.createWithPasskey() : wallet.vault.restoreWithPasskey();
    made.then(
      (done) => {
        if (!done) return onOffer(false);
        // Only now: a restore that was cancelled must not offer to delete a wallet that is made after it.
        setRestored(which === 'restore');
        // A new passkey that does not sync is lost with this device: the phrase is offered at once.
        go(which === 'create' && wallet.vault.getState().passkey?.synced === false ? 'device' : 'ready');
      },
      (err) => {
        onOffer(false);
        setError(message(err));
      },
    ).finally(() => (asking.current = false));
  };
  /** The user chose a passkey of another wallet: this one goes from the browser, and its passkey stays. */
  const another = (): void => void wallet.vault.destroy().catch((err) => setError(message(err)));
  const showWords = (): void => {
    setError(null);
    wallet.vault.revealPhraseWithPasskey().then(
      (words) => {
        if (!words) return;
        setPhrase(words);
        setWritten(false);
        go('words');
      },
      (err) => setError(message(err)),
    );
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

  /** The wallet is made: the page forgets the phrase and the password. */
  const ready = (): void => {
    forget();
    go('ready');
  };
  // The browser's Back does what the page's own way back does. A wallet that is made has none: Back is "Not now" there, and then it opens the wallet.
  useBrowserBack(DEPTH[step], () => {
    if (asking.current || wallet.vault.getState().busy) return;
    if (step === 'choose' || step === 'open') home();
    else if (step === 'phrase' || step === 'import' || step === 'password') back();
    else if (step === 'words') {
      forget();
      go('device');
    } else if (step === 'device' || step === 'quick') ready();
    else if (step === 'ready') onOffer(false);
  });
  const turnOnPasskey = (): void =>
    void wallet.vault.enableQuickUnlock(password).then(
      // False: the user closed the prompt. The offer stays.
      (on) => on && ready(),
      (err) => setError(message(err)),
    );

  if (step === 'welcome') {
    return (
      <main className="page welcome" data-screen="welcome" data-motion={motion}>
        <Valley awake />
        <h1 className="center">A wallet with a private balance</h1>
        <PaymentDemo />
        <div className="page-actions">
          <Button size="lg" block onClick={() => go('choose')}>
            Create a wallet
          </Button>
          <Button size="lg" variant="secondary" block onClick={() => go('open')}>
            I already have a wallet
          </Button>
        </div>
      </main>
    );
  }

  if (step === 'choose' || step === 'open') {
    const isNew = step === 'choose';
    const waiting = creating && vault.progress === null;
    return (
      <main className="page" key={step} data-screen={step} data-motion={motion}>
        <div className="steps">{creating ? <span style={{ height: 36 }} /> : <IconButton icon="back" label="Back" onClick={home} />}</div>
        <h1>{isNew ? 'How do you want to secure your wallet?' : 'How do you open your wallet?'}</h1>
        <div className="ways">
          <Way
            icon="fingerprint"
            title="Passkey"
            tag={isNew && passkeys ? 'Recommended' : undefined}
            meta={!passkeys ? 'This browser cannot keep a wallet in a passkey.' : isNew ? 'Fingerprint, face or screen lock. Nothing to write down.' : __WEB__ ? 'For a wallet made on this website.' : 'For a wallet made in this extension.'}
            busy={creating}
            disabled={!passkeys || creating}
            onClick={() => withPasskey(isNew ? 'create' : 'restore')}
          />
          <Way
            icon="words"
            title="Recovery phrase"
            meta={isNew ? 'Write down 12 words and set a password.' : '12 or 24 words, from any wallet.'}
            disabled={creating}
            onClick={isNew ? startCreate : startImport}
          />
        </div>
        <div className="page-actions" aria-live="polite">
          {error && <Notice tone="negative">{error}</Notice>}
          {creating && <p className="lead center">{waiting ? 'Waiting for your passkey…' : 'Locking the wallet…'}</p>}
          {creating && !waiting && <Meter value={vault.progress ?? 0} label="Progress" />}
        </div>
      </main>
    );
  }

  if (step === 'device') {
    const showing = vault.busy === 'reveal';
    return (
      <main className="page" key={step} data-screen={step} data-motion={motion}>
        <SetupLandscape />
        <h1>Your passkey is on this device only</h1>
        <p className="lead">It does not sync to your other devices. If you lose this device, only the recovery phrase gets your wallet back.</p>
        <div className="page-actions">
          {error && <Notice tone="negative">{error}</Notice>}
          <Button size="lg" block busy={showing} onClick={showWords}>
            Save the recovery phrase
          </Button>
          <Button size="lg" variant="secondary" block disabled={showing} onClick={ready}>
            Not now
          </Button>
        </div>
      </main>
    );
  }

  if (step === 'ready') {
    // The passkey still holds the wallet, so it can go from this browser. Never for a wallet with a password.
    const opened = restored && vault.passkey !== null;
    return (
      <main className="page ready" key={step} data-screen={step} data-motion={motion}>
        <ReadyLandscape address={privateAddress} />
        <h1 className="center">Your wallet is ready</h1>
        {opened && vault.address && (
          <p className="lead center">
            Its public address is <span className="mono">{short(vault.address)}</span>
          </p>
        )}
        {privateAddress && <p className="lead center">This landscape is drawn from your private address. It greets you each time you unlock.</p>}
        <div className="page-actions">
          {mode === 'create' && (
            <Button size="lg" block onClick={() => onOffer(false, { name: 'add-funds' })}>
              Add funds
            </Button>
          )}
          <Button size="lg" variant={mode === 'create' ? 'secondary' : 'primary'} block onClick={() => onOffer(false)}>
            {mode === 'create' ? 'Look around first' : 'Open the wallet'}
          </Button>
          {error && <Notice tone="negative">{error}</Notice>}
          {opened && (
            <Button size="lg" variant="secondary" block busy={vault.busy === 'destroy'} onClick={another}>
              Use another passkey
            </Button>
          )}
        </div>
      </main>
    );
  }

  if (step === 'phrase' || step === 'words') {
    // `words`: the phrase of a wallet that a passkey made.
    const saved = step === 'words';
    const page = (
      <>
        <h1>Write down your recovery phrase</h1>
        <p className="lead">{saved ? 'These words open your wallet without the passkey. Ender cannot recover them.' : 'These words are the only way to get your wallet back. Ender cannot recover them.'} Keep them off this device.</p>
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
          {error && <Notice tone="negative">{error}</Notice>}
          <Button size="lg" block disabled={!written} onClick={() => (saved ? void wallet.vault.phraseSaved().then(ready, (err) => setError(message(err))) : go('password'))}>
            Continue
          </Button>
        </div>
      </>
    );
    return saved ? (
      <main className="page" key={step} data-screen={step} data-motion={motion}>
        {page}
      </main>
    ) : (
      <Frame motion={motion} step={step} steps={steps} onBack={back}>
        {page}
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
        <p className="lead">For this device only. It does not replace the recovery phrase.</p>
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
      <p className="lead">Your fingerprint, your face or this device's PIN opens the wallet. The password still works.</p>
      <div className="page-actions">
        {error && <Notice tone="negative">{error}</Notice>}
        <Button size="lg" block busy={turningOn} onClick={turnOnPasskey}>
          Turn on the passkey
        </Button>
        <Button size="lg" variant="secondary" block disabled={turningOn} onClick={ready}>
          Not now
        </Button>
      </div>
    </Frame>
  );
};
