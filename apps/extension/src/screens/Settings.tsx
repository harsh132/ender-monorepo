/** The settings: the menu, and the screens for the networks and the connected sites. */
import { useState } from 'react';
import type { FormEvent } from 'react';
import { short, usd } from '@ender/design';
import { useStore } from '@ender/react';

import type { MockRequest } from '../background';
import { useNav } from '../nav';
import { setTheme, useTheme } from '../theme';
import { Button, Eye, Field, Icon, Notice, Row, SectionHeader, Segmented, Sheet, Sigil, Veiled, useFail } from '../ui';
import { useWallet } from '../wallet';
import { worthOf } from '../wallet/holdings';
import { Screen } from './parts';

const THEMES = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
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
  const { networks } = useStore(wallet.networks);
  const sites = useStore(wallet.sites).sites.filter((s) => s.connected);
  const vault = useStore(wallet.vault);
  const theme = useTheme();
  const [naming, setNaming] = useState(false);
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
      <Row title="Wallet name" end={opens(name ?? NO_NAME)} onClick={() => setNaming(true)} />
      <Row title="Networks" end={opens(String(networks.length))} onClick={() => nav.go({ name: 'networks' })} />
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
      <Row title="Ender Wallet" end={<span className="dim">{chrome.runtime.getManifest().version}</span>} />
      <div className="tail" />

      <Sheet title="Wallet name" open={naming} onClose={() => setNaming(false)}>
        <WalletName name={name} onClose={() => setNaming(false)} />
      </Sheet>
    </>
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
      <Field label="Name" placeholder={NO_NAME} value={text} onText={setText} maxLength={24} data-autofocus hint="A name for you only. It is not on the chain." />
      <Button type="submit" size="lg" block>
        Save
      </Button>
    </form>
  );
};

/** The networks that the wallet looks at, with what it has on each one. A token is on one network: a form chooses the two together. */
export const Networks = () => {
  const wallet = useWallet();
  const { networks } = useStore(wallet.networks);
  const { tokens, holdings } = useStore(wallet.portfolio);
  return (
    <Screen name="networks" title="Networks">
      <p className="caption" style={{ padding: '12px 24px 4px' }}>
        The wallet looks for your funds on each of these networks.
      </p>
      {networks.map((n) => (
        <Row
          key={n.key}
          leading={<i className="net-dot" style={{ background: n.color }} />}
          title={n.name}
          meta={n.isTestnet ? 'Test network' : `Chain ${n.chainId}`}
          end={
            <span className="row-value dim">
              <Veiled>{usd(worthOf(holdings, tokens, { network: n.key }))}</Veiled>
            </span>
          }
        />
      ))}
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
          Each site has its own address of yours, so two sites cannot tell that one person uses both.
        </p>
      )}
      {sites.map((s) => (
        <Row
          key={s.origin}
          // The picture of the address, as in the list of the public addresses.
          leading={<Sigil seed={s.address} />}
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
          <p>A site that you connect to shows here, with the address that it got.</p>
        </div>
      )}
    </Screen>
  );
};
