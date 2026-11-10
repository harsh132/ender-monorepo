import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Store } from '@ender/sdk';
import { useStore } from '@ender/react';

import type { Action, CoreState } from './offscreen';

/**
 * The core's state across a Chrome port: the same `Store` interface as a service in the offscreen
 * document, so the same hooks work. Null until the core sends its first state.
 */
const connect = () => {
  let state: CoreState | null = null;
  let port: chrome.runtime.Port | null = null;
  const listeners = new Set<() => void>();
  const start = async (): Promise<void> => {
    // Chrome can close the offscreen document; the service worker opens it again.
    await chrome.runtime.sendMessage('ensure-core');
    port = chrome.runtime.connect({ name: 'ender-poc' });
    port.onMessage.addListener((m: CoreState) => {
      state = m;
      for (const l of listeners) l();
    });
    port.onDisconnect.addListener(() => {
      port = null;
      setTimeout(() => void start(), 500);
    });
  };
  void start();
  const store: Store<CoreState | null> & { send(action: Action): void } = {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    send: (action) => port?.postMessage(action),
  };
  return store;
};

const core = connect();

const App = () => {
  const state = useStore(core);
  const [phrase, setPhrase] = useState('');
  const [password, setPassword] = useState('');
  if (!state) return <main className="dim">Connecting…</main>;
  const { vault: v, balances: s } = state;
  const busy = s.phase === 'opening' || s.phase === 'syncing';
  const asking = (v.status === 'none' || v.status === 'locked') && !v.busy;
  return (
    <main>
      <h1>Ender SDK POC</h1>
      <div className="dim" id="runtime">
        Runtime: offscreen document · Poseidon: {s.msPerHash == null ? '…' : `${s.msPerHash.toFixed(2)} ms/hash`}
      </div>
      <div className="dim" id="vault">
        Vault: {v.status}
        {v.busy ? ` · ${v.busy}` : ''}
      </div>
      {v.error && <div className="error" id="vault-error">{v.error}</div>}
      {asking && (
        <>
          {v.status === 'none' && (
            <input id="phrase" type="password" placeholder="Recovery phrase" value={phrase} onChange={(e) => setPhrase(e.target.value)} />
          )}
          <input id="password" type="password" placeholder="Password" value={password} onChange={(e) => setPassword(e.target.value)} />
          <button
            id="submit"
            onClick={() => core.send(v.status === 'none' ? { type: 'create', phrase, password } : { type: 'unlock', password })}
          >
            {v.status === 'none' ? 'Create' : 'Unlock'}
          </button>
        </>
      )}
      <div className="dim" id="phase">
        Phase: {s.phase}
        {busy && s.scan ? ` · ${s.scan.status} ${Math.round(s.scan.progress * 100)}%` : ''}
      </div>
      {s.error && <div className="error" id="error">{s.error}</div>}
      {s.railgunAddress && <div className="mono" id="address">{s.railgunAddress}</div>}
      <div className="dim" id="source">Source: {s.source ?? '—'}</div>
      {s.balances.map((b) => (
        <div key={`${b.bucket}:${b.token}`} className="mono balance">
          {b.symbol} {b.amount} · {b.bucket}
        </div>
      ))}
    </main>
  );
};

createRoot(document.getElementById('root')!).render(<App />);
