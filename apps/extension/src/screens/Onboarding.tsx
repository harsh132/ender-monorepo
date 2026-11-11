/**
 * The first run: a new wallet (show the phrase, check it, set a password) or an existing one
 * (type the phrase, set a password), then the offer of a passkey.
 *
 * The phrase and the password live in this component's state until the flow ends, and nowhere else.
 */
import { useId, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { useStore } from '@ender/react';
import { isAcceptablePassword, scorePassword } from '@ender/sdk';

import { Button, Checkbox, Eye, Field, IconButton, Meter, Notice } from '../ui';
import { useWallet } from '../wallet';

type Step = 'welcome' | 'phrase' | 'confirm' | 'import' | 'password' | 'quick';
const STEPS: Record<'create' | 'import', Step[]> = { create: ['phrase', 'confirm', 'password', 'quick'], import: ['import', 'password', 'quick'] };

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const wordsOf = (phrase: string): string[] => phrase.trim().toLowerCase().split(/\s+/).filter(Boolean);

/** Two positions of the phrase to ask for, in order. */
const pickTwo = (count: number): [number, number] => {
  const [a, b] = crypto.getRandomValues(new Uint32Array(2));
  const first = a! % count;
  const second = (first + 1 + (b! % (count - 1))) % count;
  return first < second ? [first, second] : [second, first];
};

const Frame = ({ step, steps, onBack, children }: { step: Step; steps: Step[]; onBack?: () => void; children: ReactNode }) => {
  const at = steps.indexOf(step) + 1;
  return (
    <main className="page" data-screen={step}>
      <div className="steps">
        {onBack ? <IconButton icon="back" label="Back" onClick={onBack} /> : <span style={{ width: 32 }} />}
        <Meter value={at / steps.length} label="Progress of the setup" />
        <span className="steps-n">
          {at} of {steps.length}
        </span>
      </div>
      {children}
    </main>
  );
};

/** One word of the phrase, to pick from four. */
const WordChoice = ({ words, position, value, onChange }: { words: string[]; position: number; value: string; onChange: (word: string) => void }) => {
  const name = useId();
  const options = [...new Set([0, 3, 5, 10].map((step) => words[(position + step) % words.length]!))].sort();
  return (
    <fieldset className="choices">
      <legend>Word {position + 1}</legend>
      {options.map((word) => (
        <label key={word}>
          <input type="radio" className="sr" name={name} checked={value === word} onChange={() => onChange(word)} />
          <span>{word}</span>
        </label>
      ))}
    </fieldset>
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
  const [phrase, setPhrase] = useState('');
  const [written, setWritten] = useState(false);
  const [asked, setAsked] = useState<[number, number]>([0, 1]);
  const [picked, setPicked] = useState<[string, string]>(['', '']);
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [show, setShow] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const steps = STEPS[mode];
  const words = wordsOf(phrase);
  const go = (next: Step): void => {
    setError(null);
    setStep(next);
  };
  const back = (): void => go(steps[steps.indexOf(step) - 1] ?? 'welcome');

  const startCreate = (): void => {
    setMode('create');
    setWritten(false);
    setPicked(['', '']);
    wallet.newPhrase().then(
      (fresh) => {
        setPhrase(fresh);
        setAsked(pickTwo(wordsOf(fresh).length));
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
    wallet.vault.create(words.join(' '), password).then(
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
      <main className="page page-hero" data-screen="welcome">
        <div className="hero">
          <div className="dots" />
          <Eye size={128} label="Ender" />
        </div>
        <h1 className="center">A wallet with a private balance</h1>
        <p className="lead center">Hold, send and swap on Ethereum. You decide what the chain shows.</p>
        <div className="page-actions">
          <Notice>This build uses sample data. It makes no wallet and sends nothing.</Notice>
          {error && <Notice tone="negative">{error}</Notice>}
          <Button size="lg" block onClick={startCreate}>
            Create a new wallet
          </Button>
          <Button size="lg" variant="secondary" block onClick={startImport}>
            I have a recovery phrase
          </Button>
          <p className="caption center">Alpha software, on the Sepolia test network.</p>
        </div>
      </main>
    );
  }

  if (step === 'phrase') {
    return (
      <Frame step={step} steps={steps} onBack={back}>
        <h1>Write down your recovery phrase</h1>
        <p className="lead">These {words.length} words are the only way to get your wallet back. Ender cannot recover them for you. Keep them off this computer.</p>
        <ol className="words" style={{ marginTop: 18 }}>
          {words.map((word, i) => (
            <li key={i}>{word}</li>
          ))}
        </ol>
        <div className="page-actions">
          <Checkbox checked={written} onChange={setWritten}>
            I wrote the words down, in this order.
          </Checkbox>
          <Button size="lg" block disabled={!written} onClick={() => go('confirm')}>
            Continue
          </Button>
        </div>
      </Frame>
    );
  }

  if (step === 'confirm') {
    const right = picked[0] === words[asked[0]] && picked[1] === words[asked[1]];
    const wrong = picked.findIndex((word, i) => word && word !== words[asked[i]!]);
    return (
      <Frame step={step} steps={steps} onBack={back}>
        <h1>Check your phrase</h1>
        <p className="lead">Choose the two words from the list that you wrote down.</p>
        <div className="stack" style={{ marginTop: 14 }}>
          <WordChoice words={words} position={asked[0]} value={picked[0]} onChange={(word) => setPicked([word, picked[1]])} />
          <WordChoice words={words} position={asked[1]} value={picked[1]} onChange={(word) => setPicked([picked[0], word])} />
        </div>
        <div className="page-actions">
          {wrong >= 0 && <Notice tone="negative">That is not word {asked[wrong]! + 1}. Look at your list again.</Notice>}
          <Button size="lg" block disabled={!right} onClick={() => go('password')}>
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
      <Frame step={step} steps={steps} onBack={back}>
        <h1>Type your recovery phrase</h1>
        <p className="lead">The 12 or 24 words of your wallet, with a space between them.</p>
        <div className="stack" style={{ marginTop: 18 }}>
          <Notice>Do not type a real recovery phrase here. This build keeps nothing and checks nothing.</Notice>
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
      <Frame step={step} steps={steps} onBack={creating ? undefined : back}>
        <h1>Set a password</h1>
        <p className="lead">It opens the wallet on this computer. It does not replace the recovery phrase.</p>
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
              trailing={<IconButton icon="show" label={show ? 'Hide the password' : 'Show the password'} aria-pressed={show} onClick={() => setShow(!show)} />}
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
    <Frame step="quick" steps={steps}>
      <h1>Unlock with a passkey</h1>
      <p className="lead">A passkey opens the wallet with your fingerprint, your face or this computer's PIN. Your password still works, and you can change this in the settings.</p>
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
