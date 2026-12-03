import { useState } from 'react';
import type { FormEvent } from 'react';
import { short } from '@ender/design';
import { useStore } from '@ender/react';

import { Button, Eye, Field, IconButton } from '../ui';
import { useWallet } from '../wallet';

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export const Unlock = () => {
  const wallet = useWallet();
  const vault = useStore(wallet.vault);
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = vault.busy === 'unlock';

  const unlock = (e: FormEvent): void => {
    e.preventDefault();
    if (!password || busy) return;
    setError(null);
    wallet.vault.unlock(password).catch((err) => setError(message(err)));
  };
  // A cancelled prompt is not an error: the page stays as it is.
  const quick = (): void => void wallet.vault.quickUnlock().catch((err) => setError(message(err)));

  return (
    <main className="page page-hero" data-screen="unlock">
      <div className="hero">
        <div className="dots" />
        {/* A locked wallet shows nothing: the eye is shut. It opens on home. */}
        <Eye fluid shut label="Ender" />
      </div>
      <h1 className="center">Welcome back</h1>
      {vault.address && <p className="lead center mono">{short(vault.address)}</p>}
      <form className="page-actions" onSubmit={unlock}>
        <Field
          label="Password"
          hideLabel
          placeholder="Password"
          icon="lock"
          type={show ? 'text' : 'password'}
          autoComplete="current-password"
          autoFocus
          value={password}
          onText={setPassword}
          error={error}
          trailing={<IconButton icon="show" tabIndex={-1} label={show ? 'Hide the password' : 'Show the password'} aria-pressed={show} onClick={() => setShow(!show)} />}
        />
        <Button type="submit" size="lg" block busy={busy} disabled={!password}>
          {busy ? 'Unlocking…' : 'Unlock'}
        </Button>
        {vault.quickUnlock && (
          <Button variant="secondary" size="lg" block disabled={busy} onClick={quick}>
            Unlock with a passkey
          </Button>
        )}
      </form>
    </main>
  );
};
