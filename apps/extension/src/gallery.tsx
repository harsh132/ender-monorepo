/** The component gallery: every component in both themes. A page for the developer, at `gallery.html`. */
import { useState } from 'react';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { icons, text, themes } from '@ender/design';
import type { IconName, ThemeName } from '@ender/design';

import { listingOf } from './registry';
import { Amount, Button, Caution, Card, Checkbox, Disc, Disclosure, Eye, Fact, Field, Help, HiddenProvider, Icon, IconButton, KeyValue, Menu, Meter, Notice, Num, OnChain, Qr, Row, SectionHeader, Segmented, Sheet, Sigil, Signed, Stages, Switch, TokenMark, ToastProvider, Usd, Veiled, useFail } from './ui';

const kebab = (key: string): string => key.replace(/[A-Z0-9]+/g, (m) => `-${m.toLowerCase()}`);

const MARKS = {
  ETH: { symbol: 'ETH', listed: listingOf(1, null) },
  WETH: { symbol: 'WETH', listed: listingOf(1, '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2') },
  USDC: { symbol: 'USDC', listed: listingOf(1, '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48') },
};

const NETWORKS = [
  { value: '', label: 'All networks', short: 'All', leading: <Icon name="globe" size={16} /> },
  { value: 'ethereum', label: 'Ethereum', leading: <i className="net-dot" style={{ background: '#627EEA' }} /> },
  { value: 'arbitrum', label: 'Arbitrum', leading: <i className="net-dot" style={{ background: '#28A0F0' }} /> },
];

/** A button whose action fails: its toast shows at the top. */
const Fails = () => {
  const fail = useFail();
  return (
    <Button variant="secondary" onClick={() => fail(new Error('The network did not answer. Try again.'))}>
      Show a toast
    </Button>
  );
};

const Section = ({ title, children }: { title: string; children: ReactNode }) => (
  <section>
    <h2>{title}</h2>
    {children}
  </section>
);

const Components = ({ theme }: { theme: ThemeName }) => {
  const [balance, setBalance] = useState<'all' | 'private' | 'public'>('all');
  const [network, setNetwork] = useState('');
  const [checked, setChecked] = useState(true);
  const [sheet, setSheet] = useState(false);
  const [name, setName] = useState('');
  return (
    <div className="gallery-theme" data-theme={theme}>
      <Section title={`Theme: ${theme}`}>
        <div className="swatch">
          {Object.keys(themes[theme]).map((key) => (
            <span key={key}>
              <i style={{ background: `var(--${kebab(key)})` }} />
              {kebab(key)}
            </span>
          ))}
        </div>
      </Section>
      <Section title="The eye">
        <div className="gallery-row">
          <Eye size={128} />
          <Eye size={64} />
          <Eye size={48} />
          <Eye size={32} />
          <Eye size={16} />
        </div>
        {/* Shut, where it hides the balances. At rest, where a list is empty. */}
        <div className="gallery-row" style={{ marginTop: 10 }}>
          <Eye size={64} shut />
          <Eye size={48} still shut={0.375} />
        </div>
      </Section>
      <Section title="Token marks">
        <div className="gallery-row">
          {[...Object.values(MARKS), { symbol: 'XYZ' }].map((token) => (
            <TokenMark key={token.symbol} token={token} />
          ))}
        </div>
      </Section>
      <Section title="Sigils">
        <div className="gallery-row">
          {[18, 22, 26, 28, 32, 44].map((size) => (
            <Sigil key={size} seed="0x4f2a9c1b7e3d5a6082f1b4c7d9e0a3b5c6d7c81e" size={size} />
          ))}
        </div>
        <div className="gallery-row">
          {Array.from({ length: 12 }, (_, i) => (
            <Sigil key={i} seed={`0x71c7656ec7ab88b098defb751b7401b5f6d89a${i.toString(16).padStart(2, '0')}`} />
          ))}
        </div>
      </Section>
      <Section title="Type">
        <div className="stack" style={{ gap: 6 }}>
          {Object.keys(text).map((style) => (
            <span key={style} className={`t-${style}`}>
              {style === 'hero' || style === 'headline' ? '$9,648' : style === 'address' ? '0x4f2a…c81e' : `The ${style} style`}
            </span>
          ))}
          <Amount className="total">$9,648.79</Amount>
          {/* What the shut eye leaves. */}
          <HiddenProvider value>
            <Amount className="total">$9,648.79</Amount>
            <span>
              <Veiled unit="ETH">2.057</Veiled>
            </span>
          </HiddenProvider>
        </div>
      </Section>
      <Section title="Icons">
        <div className="gallery-row">
          {(Object.keys(icons) as IconName[]).map((icon) => (
            <span key={icon} title={icon}>
              <Icon name={icon} size={20} />
            </span>
          ))}
        </div>
      </Section>
      <Section title="Buttons">
        <div className="gallery-row">
          <Button>Primary</Button>
          <Button variant="secondary" icon="send">
            Secondary
          </Button>
          <Button variant="danger">Danger</Button>
          <Button busy>Busy</Button>
          <Button disabled variant="secondary">
            Off
          </Button>
          <IconButton icon="settings" label="Settings" />
        </div>
        <div className="stack" style={{ marginTop: 8, gap: 8 }}>
          <Button size="lg" block>
            Large, full width
          </Button>
          <Button size="lg" variant="secondary" block>
            Large, secondary
          </Button>
        </div>
      </Section>
      <Section title="Fields">
        <div className="stack">
          <Field label="Account name" placeholder="Account 1" value={name} onText={setName} hint="A name for you only." />
          <Field label="Password" type="password" icon="lock" defaultValue="wrong" error="Incorrect password." trailing={<IconButton icon="show" label="Show the password" />} />
          <Field label="Recovery phrase" rows={2} placeholder="word word word…" value="" />
          <Segmented
            label="Balance"
            value={balance}
            onChange={setBalance}
            options={[
              { value: 'all', label: 'All' },
              { value: 'private', label: 'Private', signal: { label: 'A transaction runs' } },
              { value: 'public', label: 'Public', signal: { label: 'A transaction did not go through', bad: true } },
            ]}
          />
          <Checkbox checked={checked} onChange={setChecked}>
            I wrote the words down, in this order.
          </Checkbox>
        </div>
      </Section>
      <Section title="Card and lines">
        <div className="stack">
          <Card>
            <KeyValue label="Rate">
              1 ETH = <Num value="3412.504" /> USDC
            </KeyValue>
            <KeyValue label="Network fee">Sponsored</KeyValue>
            <Fact label="A fact">A sentence below its label.</Fact>
            <KeyValue label="Numbers">
              <Num value="32487924" /> · <Num value="0.000024932" round="up" /> · <Signed value="20.000045921729" />
            </KeyValue>
            <KeyValue label="In a list">
              <Num value="1.24637" round="down" mark={false} /> · <Usd value={32487924.13} round="down" /> · <Usd value={0.004} />
            </KeyValue>
            <KeyValue label="Explained">
              Not built in
              <Help name="An explanation">An explanation that was always on the screen: behind the "?".</Help>
            </KeyValue>
          </Card>
          <Card>
            <OnChain facts={{ shows: ['Receiver', 'Token', 'Amount'], hides: ['Sender'], payer: 'Account 2' }} />
          </Card>
          <Card>
            <OnChain facts={{ shows: ['Your address', 'Token', 'Amount'], hides: [], then: 'Private' }} />
          </Card>
        </div>
      </Section>
      <Section title="Rows">
        <div style={{ margin: '0 -16px' }}>
          <SectionHeader title="Today" action={<Menu label="Network" options={NETWORKS} value={network} onChange={setNetwork} />} />
          <Row
            leading={<TokenMark token={MARKS.ETH} />}
            title="Ether"
            meta={
              <>
                <Num value="2.0578" round="down" mark={false} /> ETH
              </>
            }
            trailing={<Usd value={7019.52} round="down" />}
            onClick={() => {}}
          />
          <Row leading={<Sigil seed="0x71c7656ec7ab88b098defb751b7401b5f6d89a3f" />} title="0x71c7…9a3f" meta="Received · 11:47" trailing={<span className="accent">+$1,200.00</span>} />
          <Row leading={<Disc icon="swap" />} title="ETH to USDC" meta="Private swap · Yesterday" trailing="0.3 ETH" />
          <Row title="Unlock with a passkey" meta="A setting with a switch" end={<Switch label="Unlock with a passkey" checked={checked} onChange={setChecked} />} />
          <Row leading={<Sigil seed="0x2b7d6a1c9e4f8035b2d7c6e1a9f4083b5d2c0a17" />} title="Payroll" meta="A row that is not a choice now" end={<span className="row-value dim">Nothing to send</span>} disabled onClick={() => {}} />
        </div>
      </Section>
      <Section title="Meter and notices">
        <div className="stack">
          <Meter value={0.62} label="Progress" />
          <Meter value={0.5} label="Strength" tone="warning" />
          <Stages steps={['Proof', 'Network', 'Confirmed']} at={1} />
          <Stages steps={['Proof', 'Network', 'Confirmed']} at={0} note="40%" />
          <Notice>Make sure that no person and no camera sees this window.</Notice>
          <Notice tone="negative">The two passwords are different.</Notice>
          <Caution help="The full reason, one click away.">A caution in one line.</Caution>
          <Fails />
          <Disclosure title="A row that opens">
            <Notice>What is behind the row shows when it is open.</Notice>
          </Disclosure>
        </div>
      </Section>
      <Section title="Code and sheet">
        <div className="gallery-row">
          <Qr text="0x4f2a9c1b7e3d5a6082f1b4c7d9e0a3b5c6d7c81e" size={120} label="A code of an address" />
          <Button variant="secondary" onClick={() => setSheet(true)}>
            Open a sheet
          </Button>
        </div>
        <Sheet title="Token" open={sheet} onClose={() => setSheet(false)}>
          <Row leading={<TokenMark token={MARKS.ETH} />} title="Ether" meta="ETH" trailing="1.842" trailingMeta="$6,285.83" onClick={() => setSheet(false)} />
          <Row leading={<TokenMark token={MARKS.USDC} />} title="USD Coin" meta="USDC" trailing="1,540" trailingMeta="$1,540.00" onClick={() => setSheet(false)} />
        </Sheet>
      </Section>
    </div>
  );
};

createRoot(document.getElementById('root')!).render(
  <ToastProvider>
    <div className="gallery">
      <Components theme="light" />
      <Components theme="dark" />
    </div>
  </ToastProvider>,
);
