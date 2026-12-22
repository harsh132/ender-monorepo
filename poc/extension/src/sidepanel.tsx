import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { formatEther, formatUnits } from 'ethers';
import { etaText, type Store } from '@ender/sdk';
import { useStore } from '@ender/react';

import type { Action, CoreState, PasskeyAsk, PasskeyResult } from './offscreen';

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
    const own = port;
    port.onMessage.addListener((m: CoreState | PasskeyAsk) => {
      if ('ask' in m) return void answer(m).then((reply) => own.postMessage(reply satisfies Action));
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

/**
 * Quick unlock's passkey prompts. They run here, in a page that the user sees, when the core asks
 * from inside a vault operation (after the password check, for a new passkey); the core gets only
 * the PRF output. No server checks these passkeys: the challenge is random only because the API
 * needs one. What counts is that the authenticator gives the PRF output only after the user's touch
 * or PIN (`userVerification: 'required'`).
 */
const SALT = new TextEncoder().encode('ender-quick-unlock-v1');
const b64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));
const unb64 = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));

const prfOf = (cred: Credential | null): string => {
  const first = (cred as PublicKeyCredential | null)?.getClientExtensionResults().prf?.results?.first;
  if (!first) throw new Error('This passkey cannot do quick unlock: it has no PRF support.');
  return b64(new Uint8Array(first as ArrayBuffer));
};

/** The passkey's key. Only the passkey that sealed the password can open it. */
const passkeyKey = async (id: string): Promise<string> =>
  prfOf(
    await navigator.credentials.get({
      publicKey: {
        challenge: random(32),
        // A prompt holds the vault busy: it must end.
        timeout: 120_000,
        allowCredentials: [{ type: 'public-key', id: unb64(id) }],
        userVerification: 'required',
        extensions: { prf: { eval: { first: SALT } } },
      },
    }),
  );

/** A new passkey for this extension, and its key. Some authenticators give the key only at a sign-in: then it asks a second time. */
const newPasskey = async (): Promise<{ id: string; key: string }> => {
  const cred = (await navigator.credentials.create({
    publicKey: {
      rp: { name: 'Ender Wallet' },
      user: { id: random(16), name: 'Ender Wallet', displayName: 'Ender Wallet' },
      challenge: random(32),
      // A prompt holds the vault busy: it must end.
      timeout: 120_000,
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' },
      extensions: { prf: { eval: { first: SALT } } },
    },
  })) as PublicKeyCredential;
  const id = b64(new Uint8Array(cred.rawId));
  return { id, key: cred.getClientExtensionResults().prf?.results?.first ? prfOf(cred) : await passkeyKey(id) };
};

/**
 * Runs the prompt that the core asks for. NotAllowedError is a cancel or a timeout; WebAuthn gives
 * the same error for a passkey that is gone, on purpose, so that a page cannot probe for passkeys.
 */
const answer = async (q: PasskeyAsk): Promise<Action> => {
  try {
    const result: PasskeyResult = q.ask === 'create' ? await newPasskey() : { id: q.id, key: await passkeyKey(q.id) };
    return { type: 'passkey', result };
  } catch (e) {
    if (e instanceof DOMException && e.name === 'NotAllowedError') return { type: 'passkey', result: null };
    console.warn('[poc] passkey prompt failed:', e);
    return { type: 'passkey', result: null, error: e instanceof Error ? e.name : 'Error' };
  }
};

const App = () => {
  const state = useStore(core);
  const [phrase, setPhrase] = useState('');
  const [password, setPassword] = useState('');
  const [quickPassword, setQuickPassword] = useState('');
  const [label, setLabel] = useState('');
  const [walletDraft, setWalletDraft] = useState('');
  const [to, setTo] = useState('');
  const [amount, setAmount] = useState('');
  /** A private spend's gas: Canon's sponsor, or index 0. */
  const [sponsored, setSponsored] = useState(false);
  /** A private send's or make public's gas from a RAILGUN broadcaster (over Waku), before the sponsor. */
  const [viaBroadcaster, setViaBroadcaster] = useState(false);
  // `network|token`: the asset gives the send its network.
  const [asset, setAsset] = useState('');
  const [tokenAddress, setTokenAddress] = useState('');
  const [tokenChain, setTokenChain] = useState('');
  // A lock clears what the user typed for a send.
  const status = state?.vault.status;
  useEffect(() => {
    if (status === 'unlocked') return;
    setTo('');
    setAmount('');
    setTokenAddress('');
  }, [status]);
  if (!state) return <main className="dim">Connecting…</main>;
  const { vault: v, walletName, session, accounts, sites, siteRequests, icons, walletConnect: wc, transport: rt, networks, tokens, balances: s, privateHistory: ph, publicBalances: pb, tokenDiscovery: td, send, spend, draft } = state;
  // The assets of index 0 on every network that shows: a send pays from index 0.
  const index0 = accounts.accounts.find((a) => a.index === 0)?.address ?? pb.balances[0]?.address;
  // An added token's symbol can copy a built-in one's: it shows "added" and its address.
  const assets = pb.balances
    .filter((r) => r.address === index0)
    .map((r) => ({ value: `${r.network}|${r.token ?? ''}`, label: `${r.symbol} · ${r.network}${r.builtIn ? '' : ` · added ${r.token}`}` }));
  const chosen = assets.some((a) => a.value === asset) ? asset : (assets[0]?.value ?? '');
  const shown = networks.networks.filter((n) => networks.showTestnets || !n.isTestnet);
  const chain = tokenChain || String(shown[0]?.chainId ?? '');
  const p = draft.preview;
  const custom = networks.networks.find((n) => !n.builtIn);
  const net = rt.mode === 'nym' ? 'Nym' : 'Nox';
  const asking = (v.status === 'none' || v.status === 'locked') && !v.busy;
  return (
    <main>
      <h1>Ender SDK POC</h1>
      <div className="dim" id="runtime">
        Runtime: offscreen document · Poseidon: {s.msPerHash == null ? '…' : `${s.msPerHash.toFixed(2)} ms/hash`}
      </div>
      <div className="dim" id="rpc">
        RPC: {rt.mode} · {net} {rt.nox}{rt.bootMs != null ? ` (${(rt.bootMs / 1000).toFixed(1)} s)` : ''}{rt.error ? ` · ${rt.error}` : ''} · SDK {rt.mixed} through {net}, {rt.clear} direct · engine {rt.engine.mixed} through {net}, {rt.engine.clear} direct
      </div>
      <select id="rpc-mode" value={rt.mode} onChange={(e) => core.send({ type: 'rpc-mode', mode: e.target.value as 'nox' | 'nym' | 'direct' })}>
        <option value="nox">RPC through Nox</option>
        <option value="nym">RPC through Nym (slower)</option>
        <option value="direct">Direct RPC</option>
      </select>
      <div className="dim" id="vault">
        Vault: {v.status}
        {v.quickUnlock ? ' · quick unlock on' : ''}
        {v.busy ? ` · ${v.busy}` : ''}
      </div>
      {v.error && <div className="error" id="vault-error">{v.error}</div>}
      {(v.status === 'locked' || v.status === 'unlocked') && !v.busy && (
        <button id="reset" onClick={() => core.send({ type: 'reset' })}>
          Delete the wallet from this device
        </button>
      )}
      {asking && v.status === 'locked' && v.quickUnlock && (
        <button id="quick-unlock" onClick={() => core.send({ type: 'quick-unlock' })}>
          Unlock with passkey
        </button>
      )}
      {v.status === 'unlocked' && !v.busy && (
        <>
          <button id="lock" onClick={() => core.send({ type: 'lock' })}>
            Lock
          </button>
          {v.quickUnlock ? (
            <button id="quick-off" onClick={() => core.send({ type: 'quick-off' })}>
              Turn off passkey unlock
            </button>
          ) : (
            <>
              <input id="quick-password" type="password" placeholder="Password" value={quickPassword} onChange={(e) => setQuickPassword(e.target.value)} />
              <button id="quick-on" onClick={() => core.send({ type: 'quick-on', password: quickPassword })}>
                Turn on passkey unlock
              </button>
            </>
          )}
        </>
      )}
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
      <div className="dim" id="session">
        Session: {session.status} · Addresses: {accounts.phase}
      </div>
      {session.error && <div className="error" id="session-error">{session.error}</div>}
      <div className="dim" id="network">
        Network: {networks.active?.key ?? 'none'} · {networks.phase} · {networks.networks.length} networks
      </div>
      {networks.error && <div className="error" id="network-error">{networks.error}</div>}
      {networks.phase === 'ready' &&
        (custom ? (
          <button id="network-remove" onClick={() => core.send({ type: 'network-remove', key: custom.key })}>
            Remove {custom.name}
          </button>
        ) : (
          <>
            <button id="network-add" onClick={() => core.send({ type: 'network-add' })}>
              Add Base Sepolia
            </button>
            <button id="network-add-local" onClick={() => core.send({ type: 'network-add-local' })}>
              Add the local anvil chain
            </button>
            <button id="directory" onClick={() => core.send({ type: 'directory' })}>
              Read the chain directory
            </button>
          </>
        ))}
      {accounts.error && <div className="error" id="accounts-error">{accounts.error}</div>}
      {accounts.accounts.map((a) => (
        <div key={a.index} className="mono account">
          {a.index} {a.label} {a.address}
        </div>
      ))}
      <div className="dim" id="wallet-name">
        Wallet: {walletName.name ?? 'Account 1'}
      </div>
      {accounts.phase === 'ready' && (
        <>
          <input id="wallet-name-input" placeholder="Wallet name" value={walletDraft} onChange={(e) => setWalletDraft(e.target.value)} />
          <button id="wallet-rename" onClick={() => core.send({ type: 'wallet-rename', name: walletDraft })}>
            Rename the wallet
          </button>
        </>
      )}
      {accounts.phase === 'ready' && (
        <>
          <input id="account-label" placeholder="Label" value={label} onChange={(e) => setLabel(e.target.value)} />
          <button id="new-account" onClick={() => core.send({ type: 'new-account', label })}>
            New address {accounts.next?.address.slice(0, 8)}…
          </button>
        </>
      )}
      {sites.sites.map((x) => (
        <div key={x.origin} className="mono site">
          site {x.origin} {x.address}
          {x.connected ? '' : ' · disconnected'}
        </div>
      ))}
      {sites.phase === 'ready' && (
        <button id="site-connect" onClick={() => core.send({ type: 'site-connect', url: 'https://app.uniswap.org' })}>
          Connect https://app.uniswap.org
        </button>
      )}
      {sites.sites.some((x) => x.connected) && (
        <button
          id="site-ask-sign"
          onClick={() => {
            const address = sites.sites.find((x) => x.connected)!.address;
            core.send({ type: 'site-ask', url: 'https://app.uniswap.org', method: 'personal_sign', params: ['0x68656c6c6f', address] });
          }}
        >
          The site asks to sign "hello"
        </button>
      )}
      {siteRequests.requests.map((r) => (
        <div key={r.id} className="mono site-request">
          {r.kind === 'connect' && r.iconUri && icons.icons[r.iconUri] ? <img className="site-icon" src={icons.icons[r.iconUri]} width={16} height={16} alt="" /> : null}
          {r.kind} {r.origin} {r.kind === 'sign' ? r.message : r.kind === 'transaction' || r.kind === 'calls' ? `${r.kind === 'calls' ? `${r.calls.length} calls in one transaction${r.delegates ? ' (the address delegates to Simple7702Account, for good)' : ''}: ${r.calls.map((c) => `${c.to} ${c.value} ${c.data}`).join(', ')}` : `${r.to} ${r.value}`} fee ${r.fee} · ${r.preview.status === 'pending' ? 'simulating' : [...r.preview.calls, ...r.preview.changes.map((c) => c.text), ...r.preview.warnings.map((w) => w.text)].join(' · ')}` : `${r.address} · ${r.verification}${r.known ? ' · known' : ''}`}{' '}
          <button className="site-approve" onClick={() => core.send({ type: 'site-answer', id: r.id, yes: true })}>
            Approve
          </button>
          <button className="site-reject" onClick={() => core.send({ type: 'site-answer', id: r.id, yes: false })}>
            Reject
          </button>
        </div>
      ))}
      {wc && (
        <div className="dim" id="wc">
          WalletConnect: {wc.phase}
          {wc.error ? ` · ${wc.error}` : ''}
        </div>
      )}
      {wc && sites.phase === 'ready' && (
        <div>
          <input id="wc-uri" placeholder="wc:…" />
          <button id="wc-pair" onClick={() => core.send({ type: 'wc-pair', uri: (document.getElementById('wc-uri') as HTMLInputElement).value })}>
            Pair
          </button>
        </div>
      )}
      {wc?.sessions.map((x) => (
        <div key={x.topic} className="mono wc-session">
          wc {x.origin} {x.address}
        </div>
      ))}
      {networks.phase === 'ready' && (
        <button id="testnets" onClick={() => core.send({ type: 'testnets', on: !networks.showTestnets })}>
          {networks.showTestnets ? 'Hide testnets' : 'Show testnets'}
        </button>
      )}
      <div className="dim" id="public">
        Public: {pb.phase}
      </div>
      {pb.balances.map((a) => (
        <div key={`${a.network}:${a.address}:${a.token}`} className="mono public">
          {a.network} {a.address} {a.symbol} {a.raw == null ? '—' : formatUnits(a.raw, a.decimals)}
          {a.builtIn ? '' : ` · added ${a.token}`}
          {a.error ? ` · ${a.error}` : ''}
        </div>
      ))}
      {pb.phase !== 'locked' && (
        <>
          <button id="public-refresh" onClick={() => core.send({ type: 'public-refresh' })}>
            Refresh public balances
          </button>
          <input id="send-to" placeholder="To address" value={to} onChange={(e) => setTo(e.target.value)} />
          <input id="send-amount" placeholder="Amount" value={amount} onChange={(e) => setAmount(e.target.value)} />
          <select id="send-asset" value={chosen} onChange={(e) => setAsset(e.target.value)}>
            {assets.map((a) => (
              <option key={a.value} value={a.value}>
                {a.label}
              </option>
            ))}
          </select>
          <button
            id="send-preview"
            onClick={() => {
              const [network = '', token = ''] = chosen.split('|');
              core.send({ type: 'send-preview', draft: { network, from: 0, to, token: token || null, amount } });
            }}
          >
            Preview the send from index 0
          </button>
          <button
            id="shield-preview"
            onClick={() => {
              const [network = '', token = ''] = chosen.split('|');
              core.send({ type: 'shield-preview', draft: { network, from: 0, token: token || null, amount } });
            }}
          >
            Preview make private from index 0
          </button>
          <label>
            <input id="gas-sponsor" type="checkbox" checked={sponsored} onChange={(e) => (setSponsored(e.target.checked), core.send({ type: 'draft-clear' }))} /> Private spends: gas from the sponsor
          </label>
          <label>
            <input id="gas-broadcaster" type="checkbox" checked={viaBroadcaster} onChange={(e) => (setViaBroadcaster(e.target.checked), core.send({ type: 'draft-clear' }))} /> Private sends and make public: gas from a RAILGUN broadcaster
          </label>
          {(['unshield', 'transfer'] as const).map((kind) => (
            <button
              key={kind}
              id={`${kind}-preview`}
              onClick={() => {
                const [network = '', token = ''] = chosen.split('|');
                core.send({ type: 'spend-preview', draft: { kind, network, from: viaBroadcaster ? 'broadcaster' : sponsored ? 'sponsor' : 0, token: token || null, amount, to } });
              }}
            >
              {kind === 'unshield' ? 'Preview make public to the address' : 'Preview private send to the 0zk address'}
            </button>
          ))}
          <button
            id="swap-preview"
            // A swap has no broadcaster route: no silent change to index 0, which would link that address.
            disabled={viaBroadcaster}
            onClick={() => {
              const [network = '', token = ''] = chosen.split('|');
              core.send({ type: 'swap-preview', draft: { network, from: sponsored ? 'sponsor' : 0, sell: token || null, amount } });
            }}
          >
            Preview private swap of the asset (the native currency and USDC)
          </button>
        </>
      )}
      {tokens.phase === 'ready' && (
        <>
          {tokens.tokens
            .filter((t) => !t.builtIn)
            .map((t) => (
              <div key={`${t.chainId}:${t.address}`} className="mono token">
                {t.chainId} {t.symbol} {t.address}{' '}
                <button className="token-remove" onClick={() => core.send({ type: 'token-remove', chainId: t.chainId, address: t.address })}>
                  Remove
                </button>
              </div>
            ))}
          <select id="token-chain" value={chain} onChange={(e) => setTokenChain(e.target.value)}>
            {shown.map((n) => (
              <option key={n.key} value={String(n.chainId)}>
                {n.shortName}
              </option>
            ))}
          </select>
          <input id="token-address" placeholder="Token address" value={tokenAddress} onChange={(e) => setTokenAddress(e.target.value)} />
          <button id="token-add" onClick={() => core.send({ type: 'token-add', chainId: Number(chain), address: tokenAddress })}>
            Add the token
          </button>
        </>
      )}
      {draft.error && <div className="error" id="send-error">{draft.error}</div>}
      {p && (
        <>
          <div className="mono" id="send-review">
            {p.kind === 'send' && `${formatUnits(p.amount, p.decimals)} ${p.symbol} to ${p.to}`}
            {p.kind === 'approve' && `Approve ${formatUnits(p.amount, p.decimals)} ${p.symbol} for RAILGUN ${p.to}`}
            {p.kind === 'shield' &&
              `Make ${formatUnits(p.amount, p.decimals)} ${p.symbol} private${p.token ? '' : ` as W${p.symbol}`} · RAILGUN fee ${formatUnits(p.railgunFee ?? '0', p.decimals)}`}
            {p.kind === 'unshield' &&
              `Make ${formatUnits(p.amount, p.decimals)} ${p.token ? p.symbol : `W${p.symbol}`} public to ${p.to}${!p.token ? ` as ${p.symbol}` : ''} · RAILGUN fee ${formatUnits(p.railgunFee ?? '0', p.decimals)}`}
            {p.kind === 'transfer' && `Send ${formatUnits(p.amount, p.decimals)} ${p.token ? p.symbol : `W${p.symbol}`} privately to ${p.to}`}
            {p.kind === 'swap' && p.spend?.swap &&
              `Swap ${formatUnits(p.amount, p.decimals)} ${p.symbol} privately for ${p.spend.swap.buySymbol}: quote ${formatUnits(p.spend.swap.quote, p.spend.swap.buyDecimals)}, at least ${formatUnits(p.spend.swap.minOut, p.spend.swap.buyDecimals)} · RAILGUN fee ${formatUnits(p.railgunFee ?? '0', p.decimals)} ${p.symbol}, and 0.25% of what comes back`}
            {p.kind === 'unshield' || p.kind === 'transfer' || p.kind === 'swap' ? p.fromAddress ? ` · gas from ${p.fromAddress}, which the chain links to this spend` : p.spend?.broadcaster ? ` · gas from a RAILGUN broadcaster: its fee ${formatUnits(p.spend.broadcaster.fee, 18)} from the private balance` : " · gas from Ender's sponsor: no address of yours sends it" : ''}
            {` · fee at most ${formatEther(p.maxFee)} · on ${p.network}`}
            {p.builtIn ? '' : ` · added token ${p.token}`}
          </div>
          <button id="send-confirm" onClick={() => core.send({ type: 'send-confirm', id: draft.id })}>
            Confirm the send
          </button>
        </>
      )}
      {spend.proving && (
        <div className="dim" id="proving">
          Proving on {spend.proving.network}: {Math.round(spend.proving.progress * 100)}%
        </div>
      )}
      {draft.hash && <div className="mono" id="send-hash">{draft.hash}</div>}
      {send.transactions.map((t) => (
        <div key={t.id} className="mono tx">
          {t.kind === 'send' ? '' : `${t.kind} `}
          {t.status} {formatUnits(t.amount, t.decimals)} {t.symbol} {t.hash}
        </div>
      ))}
      <div className="dim" id="phase">Phase: {s.phase}</div>
      {s.error && <div className="error" id="error">{s.error}</div>}
      {s.railgunAddress && <div className="mono" id="address">{s.railgunAddress}</div>}
      {s.scans.map((n) => (
        <div key={n.network} className="dim scan" id={`scan-${n.network}`}>
          {n.network}: {n.status}
          {n.status === 'scanning' ? ` ${Math.round(n.progress * 100)}%` : ''}
          {n.checkedAt ? '' : ' · not checked yet'}
          {n.error ? ` · ${n.error}` : ''}
          {etaText(n.readyAt, Date.now()) ? ` · ${etaText(n.readyAt, Date.now())}` : ''}
          {n.txidPaused ? ' · proof sync paused' : ''}
        </div>
      ))}
      {(s.phase === 'syncing' || s.phase === 'ready') && (
        <button id="private-refresh" onClick={() => core.send({ type: 'private-refresh' })}>
          Refresh private balances
        </button>
      )}
      {s.balances.map((b) => (
        <div key={`${b.network}:${b.bucket}:${b.token}`} className="mono balance">
          {b.network} {b.symbol} {b.amount} · {b.bucket}
          {b.builtIn ? '' : ` · added ${b.token}`}
        </div>
      ))}
      <div className="dim" id="token-discovery">
        Token discovery: {td.phase}
        {Object.entries(td.errors).map(([n, e]) => ` · ${n}: ${e.slice(0, 80)}`).join('')}
      </div>
      {Object.entries(ph.errors).map(([n, e]) => (
        <div key={n} className="error">
          {n} activity: {e}
        </div>
      ))}
      {ph.items.slice(0, 20).map((a) => (
        <div key={`${a.network}:${a.txid}`} className="mono activity">
          {a.network} {a.kind} {a.time ? new Date(a.time).toISOString().slice(0, 16) : 'time unknown'}
          {[
            ...a.received.map((m) => ` +${m.amount} ${tokenText(m)}${m.address ? ` (the sender says: from ${m.address})` : ''}`),
            ...a.sent.map((m) => ` −${m.amount} ${tokenText(m)} to ${m.address ?? '?'}`),
            ...a.unshielded.map((m) => ` −${m.amount} ${tokenText(m)} public to ${m.address ?? '?'}`),
          ].join('')}
          {a.nfts ? ' · NFTs too (not shown)' : ''}
          {a.received.concat(a.sent).find((m) => m.memo) ? ` · the sender's note: “${a.received.concat(a.sent).find((m) => m.memo)!.memo}”` : ''}
        </div>
      ))}
    </main>
  );
};

/** A token of the activity: a symbol that is not built in is its contract's claim, so it shows with its address. */
const tokenText = (m: { symbol: string; builtIn: boolean; token: string }): string => (m.builtIn ? m.symbol : `${m.symbol} (unverified ${m.token})`);

createRoot(document.getElementById('root')!).render(<App />);
