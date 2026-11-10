import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { BalancesState, Store } from '@ender/sdk';
import { useStore } from '@ender/react';

/**
 * The SDK store across a Chrome port: the same `Store` interface as the service in the
 * offscreen document, so the same hooks work. Null until the core sends its first state.
 */
const connect = () => {
  let state: BalancesState | null = null;
  let port: chrome.runtime.Port | null = null;
  const listeners = new Set<() => void>();
  const start = async (): Promise<void> => {
    // Chrome can close the offscreen document; the service worker opens it again.
    await chrome.runtime.sendMessage('ensure-core');
    port = chrome.runtime.connect({ name: 'ender-poc' });
    port.onMessage.addListener((m: { state: BalancesState }) => {
      state = m.state;
      for (const l of listeners) l();
    });
    port.onDisconnect.addListener(() => {
      port = null;
      setTimeout(() => void start(), 500);
    });
  };
  void start();
  const store: Store<BalancesState | null> & { open(phrase: string): void } = {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open: (phrase) => port?.postMessage({ type: 'open', phrase }),
  };
  return store;
};

const core = connect();

const App = () => {
  const s = useStore(core);
  const [phrase, setPhrase] = useState('');
  if (!s) return <main className="dim">Connecting…</main>;
  const busy = s.phase === 'opening' || s.phase === 'syncing';
  return (
    <main>
      <h1>Ender SDK POC</h1>
      <div className="dim" id="runtime">
        Runtime: offscreen document · Poseidon: {s.msPerHash == null ? '…' : `${s.msPerHash.toFixed(2)} ms/hash`}
      </div>
      {(s.phase === 'locked' || s.phase === 'error') && (
        <>
          <input id="phrase" type="password" placeholder="Recovery phrase" value={phrase} onChange={(e) => setPhrase(e.target.value)} />
          <button id="open" onClick={() => core.open(phrase)}>
            Open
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
