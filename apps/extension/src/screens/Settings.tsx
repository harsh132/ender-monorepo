/** The settings: the menu, and the screens for the networks and the connected sites. */
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { short } from '@ender/design';
import { useStore } from '@ender/react';

import type { MockRequest } from '../background';
import { useNav } from '../nav';
import { saveOpens, watchOpens, type Opens } from '../opens';
import { setTheme, useTheme } from '../theme';
import { Button, Caution, Eye, Field, Help, Icon, KeyValue, Notice, Row, SectionHeader, Segmented, Sheet, Switch, Veiled, useFail } from '../ui';
import { useWallet } from '../wallet';
import type { Network } from '../wallet';
import { worthText } from '../wallet/holdings';
import { Screen, SiteMark } from './parts';

const THEMES = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
] as const;

const OPENS = [
  { value: 'panel', label: 'Side panel' },
  { value: 'popup', label: 'Pop-up' },
] as const;

/** Where the RPC requests go, with what each choice means for the user. */
const RPC_MODES = [
  { value: 'nox', label: 'Nox', note: 'The RPC does not see your IP address.' },
  { value: 'nym', label: 'Nym', note: 'A second mixnet. Slower: a first request takes 10 to 20 s.' },
  { value: 'direct', label: 'Direct', note: 'The RPC sees your IP address.' },
] as const;

/** The name of a wallet that the user gave no name. */
export const NO_NAME = 'My wallet';

const chevron = (
  <span className="chev">
    <Icon name="chevronRight" size={16} />
  </span>
);
/** A menu row's value, and the arrow that says it opens something. */
const opens = (value?: string) => (
  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
    {value && <span className="dim row-value">{value}</span>}
    {chevron}
  </span>
);

export const Settings = () => {
  const wallet = useWallet();
  const nav = useNav();
  const { name } = useStore(wallet.walletName);
  const { networks, showTestnets } = useStore(wallet.networks);
  const { tokens } = useStore(wallet.portfolio);
  const fail = useFail();
  const sites = useStore(wallet.sites).sites.filter((s) => s.connected);
  const vault = useStore(wallet.vault);
  const theme = useTheme();
  const [naming, setNaming] = useState(false);
  // What the last action of the developer rows did.
  const [note, setNote] = useState<string | null>(null);

  // The service worker sends the request after some seconds: time to close the side panel and see the request's own window.
  const ask = (kind: MockRequest['kind']): void => {
    // The web build has no service worker: the page waits as the worker does.
    if (__WEB__) setTimeout(() => wallet.mock?.request(kind), 5000);
    else void chrome.runtime.sendMessage({ type: 'mock-request', kind } satisfies MockRequest);
    setNote("The site's request comes in 5 seconds.");
  };

  return (
    <>
      <h1 className="view-title">Settings</h1>
      <SectionHeader title="Wallet" />
      <Row title="Wallet name" end={opens(name ?? NO_NAME)} onClick={() => setNaming(true)} />
      <Row title="Networks" end={opens(String(networks.length))} onClick={() => nav.go({ name: 'networks' })} />
      <Row title="Enable test networks" meta="Sepolia" end={<Switch label="Enable test networks" checked={showTestnets} onChange={(on) => void wallet.networks.setShowTestnets(on).catch(fail)} />} />
      <Row title="Tokens" meta="The ones that you added" end={opens(String(tokens.filter((t) => !t.builtIn && t.address !== null).length))} onClick={() => nav.go({ name: 'tokens' })} />
      {/* The web build connects to no site. */}
      {!__WEB__ && <Row title="Connected sites" end={opens(String(sites.length))} onClick={() => nav.go({ name: 'sites' })} />}
      <Row title="Security" meta="Passkey, password, recovery phrase" end={opens(vault.quickUnlock ? 'Passkey on' : undefined)} onClick={() => nav.go({ name: 'security' })} />

      <SectionHeader title="Privacy" />
      <RpcMode />

      <SectionHeader title="Look" />
      <div className="setting">
        <Segmented label="Theme" options={THEMES} value={theme} onChange={setTheme} />
      </div>
      {/* A page of a site has no toolbar icon. */}
      {!__WEB__ && <WhereOpens />}

      {wallet.mock && (
        <>
          <SectionHeader title="Developer" />
          <Row title="A site asks to connect" meta="In 5 seconds. Close the side panel to see its own window." onClick={() => ask('connect')} />
          <Row title="A site asks for a signature" meta="In 5 seconds" onClick={() => ask('sign')} />
          <Row title="A site asks to send a transaction" meta="In 5 seconds" onClick={() => ask('transaction')} />
          <Row title="A site asks to send calls" meta="In 5 seconds. With a warning." onClick={() => ask('calls')} />
          <Row
            title="Reset the balances and the activity"
            meta="The connected sites too"
            onClick={() => {
              wallet.mock?.reset();
              setNote('The balances and the activity are reset.');
            }}
          />
          <div style={{ padding: '6px 16px 0' }} aria-live="polite">
            {note && <Notice>{note}</Notice>}
          </div>
        </>
      )}

      <SectionHeader title="About" />
      <Row title="Ender Wallet" end={<span className="dim">{__VERSION__}</span>} />
      <div className="tail" />

      <Sheet title="Wallet name" open={naming} onClose={() => setNaming(false)}>
        <WalletName name={name} onClose={() => setNaming(false)} />
      </Sheet>
    </>
  );
};

/** What a click on the toolbar icon opens. The service worker tells Chrome (`../opens.ts`): the page that is open now stays. */
const WhereOpens = () => {
  const fail = useFail();
  const [opens, setOpens] = useState<Opens>('panel');
  useEffect(() => watchOpens(setOpens), []);
  return (
    <div className="setting" data-opens={opens}>
      <Segmented label="The toolbar icon opens the wallet in" options={OPENS} value={opens} onChange={(next) => saveOpens(next).catch((e: unknown) => (fail(e), Promise.reject(e)))} />
      <p className="caption">Where the toolbar icon opens the wallet, from the next click.</p>
    </div>
  );
};

/**
 * Where the RPC requests go. A mixnet's worker starts at its choice: a dot says so. A worker that did
 * not start shows in words, because the requests fail until it starts: they never go direct on their own.
 */
const RpcMode = () => {
  const wallet = useWallet();
  const fail = useFail();
  const { mode, worker, error } = useStore(wallet.rpc);
  const chosen = RPC_MODES.find((o) => o.value === mode) ?? RPC_MODES[0];
  // In `direct` mode the worker says nothing of the requests.
  const failed = mode !== 'direct' && worker === 'error';
  const signal = failed ? { label: 'Did not start', bad: true } : mode !== 'direct' && worker === 'booting' ? { label: 'Starting' } : undefined;
  const options = RPC_MODES.map((o) => (o === chosen && signal ? { ...o, signal } : o));
  return (
    <div className="setting" data-rpc={mode} data-worker={worker}>
      <Segmented label="RPC requests go through" options={options} value={mode} onChange={(next) => wallet.rpc.setMode(next).catch((e: unknown) => (fail(e), Promise.reject(e)))} />
      {mode === 'direct' ? <Caution>{chosen.note}</Caution> : <p className="caption">{chosen.note}</p>}
      {failed && (
        <Notice tone="negative">
          <span data-problem>
            {chosen.label} did not start. {error}
          </span>
        </Notice>
      )}
    </div>
  );
};

/** The wallet's name: for the user only. A name with nothing in it takes the name away. */
const WalletName = ({ name, onClose }: { name: string | null; onClose: () => void }) => {
  const wallet = useWallet();
  const fail = useFail();
  const [text, setText] = useState(name ?? '');
  const save = (e: FormEvent): void => {
    e.preventDefault();
    void wallet.walletName.rename(text).then(onClose, fail);
  };
  return (
    <form className="sheet-pad" data-sheet="wallet-name" onSubmit={save}>
      <Field label="Name" placeholder={NO_NAME} value={text} onText={setText} maxLength={24} data-autofocus hint="For you only. Not on the chain." />
      <Button type="submit" size="lg" block>
        Save
      </Button>
    </form>
  );
};

/** The networks that the wallet looks at, with what it has on each one. A token is on one network: a form chooses the two together. A network that the user added opens in a sheet, with its removal. */
export const Networks = () => {
  const wallet = useWallet();
  const nav = useNav();
  const { networks } = useStore(wallet.networks);
  const { tokens, holdings } = useStore(wallet.portfolio);
  const [open, setOpen] = useState<string | null>(null);
  const chosen = networks.find((n) => n.key === open && !n.builtIn);
  return (
    <>
      <Screen
        name="networks"
        title="Networks"
        footer={
          <Button variant="secondary" size="lg" icon="plus" block onClick={() => nav.go({ name: 'add-network' })}>
            Add a network
          </Button>
        }
      >
        {networks.map((n) => {
          // A network that the user added has no price for anything: no dollar value, not even "$0.00".
          const worth = n.builtIn ? worthText(holdings, tokens, { network: n.key }) : null;
          return (
            <Row
              key={n.key}
              leading={<i className="net-dot" style={{ background: n.color }} />}
              title={n.name}
              // Where a network that the user added reads from: its host only, on a line of its own.
              meta={
                n.builtIn ? (
                  n.isTestnet ? 'Test network' : `Chain ${n.chainId}`
                ) : (
                  <>
                    Chain {n.chainId} · You added it
                    <br />
                    <span className="mono">{n.rpcHost}</span>
                  </>
                )
              }
              end={
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  {worth !== null && (
                    <span className="row-value dim">
                      <Veiled>{worth}</Veiled>
                    </span>
                  )}
                  {!n.builtIn && chevron}
                </span>
              }
              onClick={n.builtIn ? undefined : () => setOpen(n.key)}
            />
          );
        })}
      </Screen>
      <Sheet title={chosen?.name ?? ''} open={!!chosen} onClose={() => setOpen(null)}>
        {chosen && <AddedNetwork network={chosen} onClose={() => setOpen(null)} />}
      </Sheet>
    </>
  );
};

/** A network that the user added: what the wallet keeps of it, and its removal. */
const AddedNetwork = ({ network: n, onClose }: { network: Network; onClose: () => void }) => {
  const wallet = useWallet();
  const fail = useFail();
  const [busy, setBusy] = useState(false);
  const remove = (): void => {
    setBusy(true);
    wallet.networks
      .remove(n.key)
      .then(onClose, fail)
      .finally(() => setBusy(false));
  };
  return (
    <div className="sheet-pad" data-sheet="network">
      <div>
        <KeyValue label="Chain ID">{n.chainId}</KeyValue>
        <KeyValue label="Currency">{n.nativeCurrency.symbol}</KeyValue>
        <KeyValue label="Reads from">{n.rpcHost}</KeyValue>
        <KeyValue label="Explorer">{n.blockExplorer ? hostOf(n.blockExplorer) : 'None'}</KeyValue>
      </div>
      <p className="caption">The wallet stops showing its tokens, balances and activity. The funds stay on the chain: add the network again to see them.</p>
      <Button variant="danger" size="lg" block busy={busy} onClick={remove}>
        Remove the network
      </Button>
    </div>
  );
};

/** The host of a URL that the wallet keeps, for show. */
const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/**
 * A network that the user adds. The form asks for what only the user knows; the wallet sets the
 * rest (`NetworkForm`). The SDK checks it, and asks the RPC for its chain ID: its refusal shows here.
 */
export const AddNetwork = () => {
  const wallet = useWallet();
  const nav = useNav();
  const [form, setForm] = useState({ name: '', chainId: '', rpcUrl: '', symbol: '', explorer: '' });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (key: keyof typeof form) => (value: string) => {
    setForm((f) => ({ ...f, [key]: value }));
    setError(null);
  };
  const chainId = /^\d{1,16}$/.test(form.chainId.trim()) ? Number(form.chainId.trim()) : null;
  const ready = !!form.name.trim() && chainId !== null && !!form.rpcUrl.trim() && !!form.symbol.trim();
  const add = (e: FormEvent): void => {
    e.preventDefault();
    if (!ready || busy || chainId === null) return;
    setBusy(true);
    setError(null);
    wallet.networks
      .add({ name: form.name, chainId, rpcUrl: form.rpcUrl, symbol: form.symbol, explorer: form.explorer })
      .then(
        () => nav.back(),
        (err: unknown) => setError(err instanceof Error ? err.message : String(err)),
      )
      .finally(() => setBusy(false));
  };
  return (
    <Screen name="add-network" title="Add a network">
      <form className="sheet-pad" style={{ paddingTop: 12 }} onSubmit={add}>
        <Field label="Name" name="name" placeholder="My network" value={form.name} onText={set('name')} maxLength={64} autoFocus />
        <Field label="Chain ID" name="chainId" inputMode="numeric" placeholder="10" value={form.chainId} onText={set('chainId')} error={form.chainId.trim() && chainId === null ? 'A whole number.' : null} />
        <Field label="RPC URL" name="rpcUrl" type="url" placeholder="https://" autoComplete="off" spellCheck={false} value={form.rpcUrl} onText={set('rpcUrl')} hint="HTTPS, or HTTP on this computer." />
        <Field label="Currency symbol" name="symbol" placeholder="ETH" value={form.symbol} onText={set('symbol')} maxLength={12} />
        <Field label="Explorer URL (optional)" name="explorer" type="url" placeholder="https://" autoComplete="off" spellCheck={false} value={form.explorer} onText={set('explorer')} />
        {/* What to do stays in view, with the first reason. */}
        <Caution help="It can also show balances that are not true.">Use an RPC that you trust: it sees your public addresses and the IP address of this computer.</Caution>
        {error && (
          <Notice tone="negative">
            <span data-problem>{error}</span>
          </Notice>
        )}
        <Button type="submit" size="lg" block busy={busy} disabled={!ready}>
          {busy ? 'Asking the RPC…' : 'Add the network'}
        </Button>
      </form>
    </Screen>
  );
};

export const Sites = () => {
  const wallet = useWallet();
  const fail = useFail();
  const sites = useStore(wallet.sites).sites.filter((s) => s.connected);
  return (
    <Screen name="sites" title="Connected sites">
      {sites.length > 0 && (
        <p className="caption" style={{ padding: '12px 24px 4px' }}>
          An address for each site
          <Help name="An address for each site">Each site has its own address of yours, so two sites cannot tell that one person uses both.</Help>
        </p>
      )}
      {sites.map((s) => (
        <Row
          key={s.origin}
          // The picture of the site, as in the list of the public addresses.
          leading={<SiteMark site={s} />}
          title={new URL(s.origin).host}
          meta={<span className="mono">{short(s.address)}</span>}
          end={
            <button type="button" className="link" onClick={() => void wallet.sites.disconnect(s.origin).catch(fail)}>
              Disconnect
            </button>
          }
        />
      ))}
      {sites.length === 0 && (
        <div className="empty">
          <div className="hero" style={{ paddingTop: 36, paddingBottom: 22, justifySelf: 'stretch' }}>
            <div className="dots" />
            <Eye size={64} />
          </div>
          <h2>No site is connected</h2>
        </div>
      )}
    </Screen>
  );
};
