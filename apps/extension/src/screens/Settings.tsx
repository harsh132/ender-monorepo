/** The settings: the menu, and the screens for the accounts, the networks and the connected sites. */
import { useState } from 'react';
import type { FormEvent } from 'react';
import { short } from '@ender/design';
import { useStore } from '@ender/react';

import type { MockRequest } from '../background';
import { useNav } from '../nav';
import { setTheme, useTheme } from '../theme';
import { Button, Disc, Eye, Field, Icon, Notice, Row, SectionHeader, Segmented, Sigil } from '../ui';
import { useWallet } from '../wallet';
import { Screen } from './parts';

const THEMES = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
] as const;

const chevron = (
  <span className="chev">
    <Icon name="chevronRight" size={16} />
  </span>
);
/** A menu row's value, and the arrow that says it opens a screen. */
const opens = (value?: string) => (
  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
    {value && <span className="dim row-value">{value}</span>}
    {chevron}
  </span>
);

export const Settings = () => {
  const wallet = useWallet();
  const nav = useNav();
  const { accounts, active } = useStore(wallet.accounts);
  const network = useStore(wallet.networks).active;
  const sites = useStore(wallet.sites).sites.filter((s) => s.connected);
  const vault = useStore(wallet.vault);
  const theme = useTheme();
  // What the last action of the developer rows did.
  const [note, setNote] = useState<string | null>(null);

  // The service worker sends the request after some seconds: time to close the side panel and see the request's own window.
  const ask = (kind: MockRequest['kind']): void => {
    void chrome.runtime.sendMessage({ type: 'mock-request', kind } satisfies MockRequest);
    setNote("The site's request comes in 5 seconds.");
  };

  return (
    <>
      <h1 className="view-title">Settings</h1>
      <SectionHeader title="Wallet" />
      <Row title="Accounts" end={opens(accounts.find((a) => a.index === active)?.label)} onClick={() => nav.go({ name: 'accounts' })} />
      <Row title="Networks" end={opens(network.shortName)} onClick={() => nav.go({ name: 'networks' })} />
      <Row title="Connected sites" end={opens(String(sites.length))} onClick={() => nav.go({ name: 'sites' })} />
      <Row title="Security" meta="Passkey, password, recovery phrase" end={opens(vault.quickUnlock ? 'Passkey on' : undefined)} onClick={() => nav.go({ name: 'security' })} />

      <SectionHeader title="Look" />
      <div style={{ padding: '4px 16px 2px' }}>
        <Segmented label="Theme" options={THEMES} value={theme} onChange={setTheme} />
      </div>

      {wallet.mock && (
        <>
          <SectionHeader title="Developer" />
          <Row title="A site asks to connect" meta="In 5 seconds. Close the side panel to see its own window." onClick={() => ask('connect')} />
          <Row title="A site asks for a signature" meta="In 5 seconds" onClick={() => ask('sign')} />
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
      <Row title="Ender Wallet" end={<span className="dim">{chrome.runtime.getManifest().version}</span>} />
      <div className="tail" />
    </>
  );
};

export const Accounts = () => {
  const wallet = useWallet();
  const { accounts, active } = useStore(wallet.accounts);
  const current = accounts.find((a) => a.index === active) ?? accounts[0];
  const [name, setName] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  const label = name ?? current?.label ?? '';
  const rename = (e: FormEvent): void => {
    e.preventDefault();
    if (current && label.trim()) void wallet.accounts.rename(current.index, label).then(() => setName(null));
  };
  const add = (): void => {
    setAdding(true);
    setName(null);
    // The new account is the one in use: its name is in the field below.
    void wallet.accounts
      .create({ label: '' })
      .then((made) => wallet.accounts.select(made.index))
      .finally(() => setAdding(false));
  };

  return (
    <Screen
      name="accounts"
      title="Accounts"
      footer={
        <Button size="lg" block icon="plus" busy={adding} onClick={add}>
          Add an account
        </Button>
      }
    >
      <p className="caption" style={{ padding: '12px 14px 4px' }}>
        Each account is a public address from your recovery phrase. Your private balance is one, for all of them.
      </p>
      {accounts
        .filter((a) => !a.archived)
        .map((a) => (
        <Row
          key={a.index}
          leading={<Sigil seed={a.address} />}
          title={a.label}
          meta={<span className="mono">{short(a.address)}</span>}
          end={
            a.index === current?.index ? (
              <span className="mark" role="img" aria-label="The account in use">
                <Icon name="check" size={18} />
              </span>
            ) : undefined
          }
          onClick={() => {
            wallet.accounts.select(a.index);
            setName(null);
          }}
        />
      ))}
      {current && (
        <form className="body" onSubmit={rename}>
          <Field label="Name of the account in use" value={label} onText={setName} maxLength={32} trailing={<Button type="submit" variant="secondary" disabled={!label.trim() || label.trim() === current.label}>Save</Button>} />
        </form>
      )}
    </Screen>
  );
};

export const Networks = () => {
  const wallet = useWallet();
  const { networks, active } = useStore(wallet.networks);
  return (
    <Screen name="networks" title="Networks">
      {networks.map((n) => (
        <Row
          key={n.key}
          leading={<i className="net-dot" style={{ background: n.color }} />}
          title={n.name}
          meta={n.isTestnet ? 'Test network' : `Chain ${n.chainId}`}
          end={
            n.key === active.key ? (
              <span className="mark" role="img" aria-label="The network in use">
                <Icon name="check" size={18} />
              </span>
            ) : undefined
          }
          onClick={() => wallet.networks.select(n.key)}
        />
      ))}
    </Screen>
  );
};

export const Sites = () => {
  const wallet = useWallet();
  const sites = useStore(wallet.sites).sites.filter((s) => s.connected);
  return (
    <Screen name="sites" title="Connected sites">
      {sites.length > 0 && (
        <p className="caption" style={{ padding: '12px 14px 4px' }}>
          Each site has its own address of yours, so two sites cannot tell that one person uses both.
        </p>
      )}
      {sites.map((s) => (
        <Row
          key={s.origin}
          leading={<Disc icon="globe" />}
          title={new URL(s.origin).host}
          meta={<span className="mono">{short(s.address)}</span>}
          end={
            <button type="button" className="link" onClick={() => wallet.sites.disconnect(s.origin)}>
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
          <p>A site that you connect to shows here, with the address that it got.</p>
        </div>
      )}
    </Screen>
  );
};
