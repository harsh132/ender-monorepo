/** The settings menu and connected sites. */
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { addressPalette, paletteNames, short } from '@ender/design';
import { useStore } from '@ender/react';

import type { MockRequest } from '../background';
import { useNav } from '../nav';
import { saveOpens, watchOpens, type Opens } from '../opens';
import { backgroundHex, homePalette, paletteStyle, setDarkness, setHomePalette, setTheme, useDarkness, useHomePalette, useTheme, type HomePalette } from '../theme';
import { Button, Caution, Field, Help, Icon, Notice, Row, SectionHeader, Segmented, Sheet, Sigil, Switch, useFail, useLandscape } from '../ui';
import { useWallet } from '../wallet';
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
      <Row title="Enable test networks" meta="Sepolia and added testnets" end={<Switch label="Enable test networks" checked={showTestnets} onChange={(on) => void wallet.networks.setShowTestnets(on).catch(fail)} />} />
      <Row title="Tokens" meta="Added tokens and decimals" end={opens(String(tokens.filter((t) => !t.builtIn && t.address !== null).length))} onClick={() => nav.go({ name: 'tokens' })} />
      {/* The web build connects to no site. */}
      {!__WEB__ && <Row title="Connected sites" end={opens(String(sites.length))} onClick={() => nav.go({ name: 'sites' })} />}
      <Row title="Security" meta="Passkey, password, recovery phrase" end={opens(vault.quickUnlock ? 'Passkey on' : undefined)} onClick={() => nav.go({ name: 'security' })} />

      <SectionHeader title="Privacy" />
      <RpcMode />

      <SectionHeader title="Look" />
      <div className="setting">
        <Segmented label="Theme" options={THEMES} value={theme} onChange={setTheme} />
      </div>
      <HomePaletteSetting />
      <BackgroundSetting />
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

const BACKGROUNDS = [[0, 'Original'], [50, 'Near black'], [100, 'Pure black']] as const;

const BackgroundSetting = () => {
  const value = useDarkness();
  const label = BACKGROUNDS.find(([level]) => level === value)?.[1];
  return (
    <div className="background-setting">
      <div>
        <label className="row-title" htmlFor="background-darkness">Background darkness</label>
        <output className="mono" htmlFor="background-darkness">{backgroundHex(value)}</output>
      </div>
      <input id="background-darkness" type="range" min={0} max={100} step={10} value={value}
        aria-valuetext={label ?? `${value}%`} onChange={(e) => setDarkness(e.currentTarget.valueAsNumber)} />
      <div>
        {BACKGROUNDS.map(([level, name]) => (
          <button key={level} type="button" aria-pressed={value === level} onClick={() => setDarkness(level)}>{name}</button>
        ))}
      </div>
    </div>
  );
};

const PALETTE_CHOICES: readonly HomePalette[] = ['Automatic', 'Original mint', ...paletteNames];

const HomePaletteSetting = () => {
  const { privateAddress } = useStore(useWallet().accounts);
  const [open, setOpen] = useState(false);
  const choice = useHomePalette();
  const palette = homePalette(privateAddress, choice);
  const close = () => setOpen(false);
  return (
    <>
      <Row title="Home palette" leading={<Sigil seed={privateAddress} palette={palette} size={32} />} end={opens(choice)} onClick={() => setOpen(true)} />
      <Sheet title="Home palette" open={open} onClose={close}>
        <PalettePicker address={privateAddress} choice={choice} onClose={close} />
      </Sheet>
    </>
  );
};

const PalettePicker = ({ address, choice, onClose }: { address: string; choice: HomePalette; onClose: () => void }) => {
  const { name } = useStore(useWallet().walletName);
  const palette = homePalette(address, choice);
  const landscape = useLandscape(address, 'banner', palette);
  return (
    <div className="sheet-pad palette-picker">
      <div className="landscape palette-preview" style={landscape} aria-hidden="true">
        <span className="wname"><Sigil seed={address} size={28} palette={palette} /><span>{name ?? NO_NAME}</span></span>
        <img src="art/pip.svg" alt="" />
      </div>
      <p className="caption">Your default palette is {addressPalette(address)}. Other addresses keep their own colours.</p>
      <fieldset className="palette-grid">
        <legend className="sr">Home palette</legend>
        {PALETTE_CHOICES.map((item) => {
          const colour = homePalette(address, item);
          return (
            <label key={item}>
              <input className="sr" name="home-palette" type="radio" value={item} checked={choice === item} onChange={() => setHomePalette(item)} />
              <span className="palette-option">
                {item === 'Automatic' ? <Icon name="sync" size={20} /> : <i className={colour ? undefined : 'mint-swatch'} style={colour && paletteStyle(colour)} />}
                {item}
                {choice === item && <Icon name="check" size={15} />}
              </span>
            </label>
          );
        })}
      </fieldset>
      <Button block size="lg" onClick={onClose}>Done</Button>
    </div>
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
            <img src="art/pip.svg" width="84" height="84" alt="Pip" />
          </div>
          <h2>No site is connected</h2>
        </div>
      )}
    </Screen>
  );
};
