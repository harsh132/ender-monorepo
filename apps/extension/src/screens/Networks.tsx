import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useStore } from '@ender/react';
import { BUILT_IN_NETWORKS } from '@ender/sdk';

import { useNav } from '../nav';
import { bundledDirectory, searchDirectory, type DirectoryNetwork } from '../network-directory';
import { Button, Caution, Disclosure, Field, Icon, IconButton, KeyValue, Notice, Row, Segmented, Sheet, SheetTop, Switch, Veiled, useFail } from '../ui';
import { NetworkIcon } from '../ui/NetworkIcon';
import { useWallet, type Network } from '../wallet';
import { worthText } from '../wallet/holdings';
import { Screen } from './parts';

const chevron = <span className="chev"><Icon name="chevronRight" size={16} /></span>;
const samples = [{ name: 'Base', chainId: 8453 }, { name: 'Optimism', chainId: 10 }, { name: 'Avalanche', chainId: 43114 }];

export const Networks = () => {
  const wallet = useWallet();
  const nav = useNav();
  const fail = useFail();
  const { networks, showTestnets, removedDefaults } = useStore(wallet.networks);
  const removed = BUILT_IN_NETWORKS.filter((n) => removedDefaults?.includes(n.key) && (showTestnets || !n.isTestnet));
  const { tokens, holdings } = useStore(wallet.portfolio);
  const [open, setOpen] = useState<string | null>(null);
  const [browse, setBrowse] = useState(false);
  const chosen = networks.find((n) => n.key === open);
  const close = () => setOpen(null);

  return (
    <>
      <Screen name="networks" title="Networks">
        <div className="net-page">
          <div className="net-heading">
            <h2>My networks</h2>
            <span>Testnets <Switch label="Show testnets" checked={showTestnets} onChange={(on) => void wallet.networks.setShowTestnets(on).catch(fail)} /></span>
          </div>
          {!networks.length && <p className="caption">Add or restore a network to see balances here.</p>}
          {!!networks.length && <div className="net-group net-configured">
            {networks.map((n) => {
              const worth = worthText(holdings, tokens, { network: n.key });
              return (
                <Row key={n.key} leading={<NetworkIcon network={n} />} title={n.name}
                  meta={`Chain ${n.chainId} · ${n.isTestnet ? 'Testnet' : n.rpcHost ?? n.nativeCurrency.symbol}`}
                  end={<>{worth !== null && <span className="row-value"><Veiled>{worth}</Veiled></span>}{chevron}</>}
                  onClick={() => setOpen(n.key)} />
              );
            })}
          </div>}
          <h2>More networks</h2>
          <div className="net-group">
            <button type="button" className="net-action" onClick={() => setBrowse(true)}>
              <span className="net-action-icon"><Icon name="search" size={19} /></span>
              <span className="row-main"><strong className="row-title">Browse Chainlist</strong><span className="row-meta">Search by name or chain ID</span></span>
              <span className="net-samples">{samples.map((n) => <NetworkIcon key={n.chainId} network={n} size={24} />)}</span>
              {chevron}
            </button>
            <button type="button" className="net-action" onClick={() => nav.go({ name: 'add-network' })}>
              <span className="net-action-icon"><Icon name="plus" size={20} /></span>
              <span className="row-main"><strong className="row-title">Add a network</strong><span className="row-meta">Enter details manually</span></span>
              {chevron}
            </button>
          </div>
          <p className="caption">Private balances are available on supported chains only.</p>
          {!!removed.length && <>
            <h2>Restore networks</h2>
            <div className="net-group net-restore">
              {removed.map((n) => <Row key={n.key} leading={<NetworkIcon network={n} />} title={n.name}
                meta={`Chain ${n.chainId}`} end={<span className="net-link">Restore</span>}
                onClick={() => void wallet.networks.restore(n.key).catch(fail)} />)}
            </div>
          </>}
        </div>
      </Screen>
      <Sheet title="Browse Chainlist" open={browse} onClose={() => setBrowse(false)}>
        <Directory networks={networks} showTestnets={showTestnets} onPick={(preset) => {
          setBrowse(false);
          nav.go({ name: 'add-network', preset });
        }} />
      </Sheet>
      <Sheet title={chosen?.name ?? ''} open={!!chosen} onClose={close}
        head={chosen && <SheetTop leading={<NetworkIcon network={chosen} />} title={chosen.name} meta={chosen.isTestnet ? 'Testnet' : 'Mainnet'} value={null} onClose={close} />}>
        {chosen && <NetworkDetails network={chosen} onClose={close} />}
      </Sheet>
    </>
  );
};

const PAGE = 30;

// Review can open before the directory resolves. The SDK shares its pending
// request with the sheet, so a quick pick still gets the full provider list.
function useDirectory(load: boolean) {
  const { networks: service } = useWallet();
  const [list, setList] = useState<DirectoryNetwork[] | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>(load ? 'loading' : 'ready');
  useEffect(() => {
    if (!load && !attempt) return;
    let active = true;
    setStatus('loading');
    service.directory(attempt > 0).then((items) => {
      if (!active) return;
      setList(items);
      setStatus('ready');
    }, () => {
      if (active) setStatus('failed');
    });
    return () => { active = false; };
  }, [load, attempt, service]);
  return { list, status, refresh: () => setAttempt((n) => n + 1) };
}

const Directory = ({ networks, showTestnets, onPick }: {
  networks: Network[];
  showTestnets: boolean;
  onPick: (chain: DirectoryNetwork) => void;
}) => {
  const { list, status, refresh } = useDirectory(true);
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(PAGE);

  const results = searchDirectory(list ?? bundledDirectory, query, new Set(networks.map((n) => n.chainId)), showTestnets);
  return (
    <div data-sheet="directory" className="net-directory">
      <div className="net-search">
        <Field label="Search Chainlist" placeholder="Name, symbol or chain ID" hideLabel icon="search" type="search" data-autofocus
          autoComplete="off" spellCheck={false} value={query} onText={(text) => { setQuery(text); setLimit(PAGE); }} />
        <IconButton label="Refresh Chainlist" icon="sync" disabled={status === 'loading'} onClick={refresh} />
      </div>
      <div className="net-results" data-status={status}>
        <p className="caption" role="status">
          {status === 'loading' ? (list ? 'Refreshing Chainlist…' : 'Built-in networks · Loading Chainlist…') : status === 'failed' ?
            (list ? 'Refresh failed. Showing the previous list.' : 'Showing built-in networks. The live directory is unavailable.') :
            results.length ? `${results.length.toLocaleString()} available · ${showTestnets ? 'Including testnets' : 'Mainnets only'}` :
            'No matches. Networks already in your wallet are excluded.'}
        </p>
        {status === 'failed' && !results.length && <p className="caption">No matches. You can also enter network details manually.</p>}
        {status === 'failed' && <Button variant="secondary" onClick={refresh}>Retry</Button>}
        {results.slice(0, limit).map((n) => (
          <Row key={n.chainId} title={n.name} leading={<NetworkIcon network={n} />}
            meta={`Chain ${n.chainId} · ${n.symbol}${n.isTestnet ? ' · Testnet' : ''}`}
            end={chevron} onClick={() => onPick(n)} />
        ))}
        {results.length > limit && <Button variant="secondary" block onClick={() => setLimit(limit + PAGE)}>Show more</Button>}
      </div>
    </div>
  );
};

const NetworkDetails = ({ network: n, onClose }: { network: Network; onClose: () => void }) => {
  const wallet = useWallet();
  const nav = useNav();
  const fail = useFail();
  const [busy, setBusy] = useState(false);
  const change = (action: 'restore' | 'remove'): void => {
    setBusy(true);
    wallet.networks[action](n.key)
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
      <Button size="lg" block disabled={busy} onClick={() => { onClose(); nav.go({ name: 'add-network', edit: n }); }}>Edit network</Button>
      {n.builtIn && <Button variant="secondary" block disabled={busy} onClick={() => change('restore')}>Reset to defaults</Button>}
      <p className="caption">Removing this network hides its tokens, balances and activity. The funds stay on the chain. Add it again to see them.{n.builtIn && ' To stop an existing private scan, lock the wallet.'}</p>
      <Button variant="danger" block disabled={busy} onClick={() => change('remove')}>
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

export const AddNetwork = ({ preset, edit }: { preset?: DirectoryNetwork; edit?: Network }) => {
  const wallet = useWallet();
  const nav = useNav();
  const [mode, setMode] = useState<'keep' | 'public' | 'custom'>(edit ? 'keep' : preset ? 'public' : 'custom');
  const [provider, setProvider] = useState('');
  const [form, setForm] = useState({
    name: edit?.name ?? preset?.name ?? '', chainId: String(edit?.chainId ?? preset?.chainId ?? ''), rpcUrl: '',
    symbol: edit?.nativeCurrency.symbol ?? preset?.symbol ?? '', explorer: edit?.blockExplorer ?? preset?.explorer ?? '',
    shortName: edit?.shortName ?? '', currencyName: edit?.nativeCurrency.name ?? '',
    decimals: String(edit?.nativeCurrency.decimals ?? preset?.decimals ?? 18),
  });
  const [isTestnet, setTestnet] = useState(edit?.isTestnet ?? preset?.isTestnet ?? false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (key: keyof typeof form) => (value: string) => {
    setForm((f) => ({ ...f, [key]: value }));
    setError(null);
    if (key === 'chainId') setProvider('');
  };
  const chainId = /^\d{1,16}$/.test(form.chainId.trim()) ? Number(form.chainId.trim()) : null;
  const { list, status, refresh } = useDirectory(!!preset?.bundled || (!!edit && mode === 'public'));
  const source = list?.find((item) => item.chainId === chainId) ?? preset ?? bundledDirectory.find((n) => n.chainId === chainId);
  const changedChain = !!edit && chainId !== edit.chainId;
  const decimals = /^\d{1,2}$/.test(form.decimals) ? Number(form.decimals) : NaN;
  const rpcUrl = mode === 'custom' ? form.rpcUrl.trim() : mode === 'public' ? provider : '';
  const ready = !!form.name.trim() && chainId !== null && !!form.symbol.trim() && decimals <= 36 &&
    (mode === 'keep' ? !changedChain : !!rpcUrl);
  const add = (e: FormEvent): void => {
    e.preventDefault();
    if (!ready || busy || chainId === null) return;
    setBusy(true);
    setError(null);
    const draft = { ...form, rpcUrl, chainId, decimals, isTestnet, currencyName: form.currencyName.trim() || undefined };
    const saving = edit ? wallet.networks.update(edit.key, draft) : wallet.networks.add(draft);
    saving.then(
      () => nav.back(),
      (err: unknown) => setError(err instanceof Error ? err.message : String(err)),
    ).finally(() => setBusy(false));
  };
  return (
    <Screen name="add-network" title={edit ? 'Edit network' : preset ? 'Review network' : 'Add a network'}>
      <form className="sheet-pad" style={{ paddingTop: 12 }} onSubmit={add}>
        {preset && source ? (
          <>
            <div className="net-summary">
              <NetworkIcon network={preset} size={44} />
              <div><h2>{preset.name}</h2><p className="caption">{source.bundled ? 'Built-in list' : 'Network directory'} · {preset.isTestnet ? 'Testnet' : 'Mainnet'}</p></div>
            </div>
            <div className="card">
              <KeyValue label="Chain ID">{preset.chainId}</KeyValue>
              <KeyValue label="Currency">{preset.symbol} · {preset.decimals} decimals</KeyValue>
              <KeyValue label="Explorer">{preset.explorer ? hostOf(preset.explorer) : 'None'}</KeyValue>
            </div>
          </>
        ) : (
          <>
            <Field label="Name" name="name" placeholder="My network" value={form.name} onText={set('name')} maxLength={64} autoFocus={!edit} />
            <Field label="Chain ID" name="chainId" inputMode="numeric" placeholder="10" value={form.chainId} onText={set('chainId')} error={form.chainId.trim() && chainId === null ? 'A whole number.' : null} />
            {changedChain && <Notice tone="negative">Changing the chain ID replaces this network. Choose a matching RPC. Balances and activity stay on the original chain.</Notice>}
            {!edit && <Field label="RPC URL" name="rpcUrl" type="url" placeholder="https://" autoComplete="off" spellCheck={false} value={form.rpcUrl} onText={set('rpcUrl')} hint="HTTPS, or HTTP on this computer." />}
            <div className="net-currency">
              <Field label="Currency symbol" name="symbol" placeholder="ETH" value={form.symbol} onText={set('symbol')} maxLength={12} />
              <Field label="Decimals" name="decimals" inputMode="numeric" value={form.decimals} onText={set('decimals')} error={decimals <= 36 ? null : 'Use 0 to 36.'} />
            </div>
            {edit && decimals !== edit.nativeCurrency.decimals && <Notice tone="negative">Decimals change how amounts are displayed and sent. Check this value before saving.</Notice>}
            <Field label="Explorer URL (optional)" name="explorer" type="url" placeholder="https://" autoComplete="off" spellCheck={false} value={form.explorer} onText={set('explorer')} />
            <Disclosure title="More settings">
              <Field label="Short name" name="shortName" placeholder={form.name} maxLength={64} value={form.shortName} onText={set('shortName')} />
              <Field label="Currency name" name="currencyName" maxLength={64} value={form.currencyName} onText={set('currencyName')} />
              <KeyValue label="Test network"><Switch label="Test network" checked={isTestnet} onChange={setTestnet} /></KeyValue>
            </Disclosure>
          </>
        )}
        {(edit || preset) && (
          <>
            <Segmented label="RPC source" value={mode}
              options={[...(edit ? [{ value: 'keep' as const, label: 'Current' }] : []), { value: 'public', label: 'Public RPC' }, { value: 'custom', label: 'Custom RPC' }]}
              onChange={(next) => { if (!busy) { setMode(next); setError(null); } }} />
            {mode === 'keep' ? (
              <p className="caption wrap">Keep the existing RPC settings ({edit?.rpcHost}).</p>
            ) : mode === 'public' ? (
              <div className="net-provider">
                <div className="net-provider-head">
                  <label htmlFor="public-rpc">RPC provider</label>
                  <span className="caption" role="status">
                    {status === 'loading' ? 'Loading providers…' : status === 'failed' ? 'Refresh failed' :
                      !source ? 'No providers' : source.bundled ? `${source.rpcs.length} built in` : `${source.rpcs.length} available`}
                  </span>
                  <IconButton label="Refresh RPC providers" icon="sync" disabled={busy || status === 'loading'} onClick={refresh} />
                </div>
                <select id="public-rpc" value={provider} onChange={(e) => { setProvider(e.currentTarget.value); setError(null); }} required disabled={busy || !source}>
                  <option value="">{source ? 'Choose an RPC you trust' : status === 'loading' ? 'Loading…' : 'Use a custom RPC'}</option>
                  {provider && !source?.rpcs.some((rpc) => rpc.url === provider) && (
                    <option value={provider}>{hostOf(provider)} · Previous selection</option>
                  )}
                  {source?.rpcs.map(({ url, tracking }) => (
                    <option key={url} value={url}>{url.slice('https://'.length)} · Tracking {tracking}</option>
                  ))}
                </select>
                {provider && <p className="caption wrap">{provider}</p>}
              </div>
            ) : (
              <Field label="Custom RPC URL" name="rpcUrl" type="url" inputMode="url" placeholder="https://"
                autoComplete="off" autoCapitalize="none" spellCheck={false} required disabled={busy}
                value={form.rpcUrl} onText={set('rpcUrl')} hint="Paste the full URL from your RPC provider, including any API key." />
            )}
          </>
        )}
        {edit?.builtIn && (mode !== 'keep' || changedChain) && <p className="caption">Lock and unlock the wallet after saving to restart private scans with the new settings.</p>}
        {mode !== 'keep' && <Caution help="It can also show incorrect balances.">Use an RPC that you trust: it sees your public addresses and the IP address of this computer.</Caution>}
        {error && <Notice tone="negative"><span data-problem>{error}</span></Notice>}
        <Button type="submit" size="lg" block busy={busy} disabled={!ready}>
          {busy ? mode === 'keep' ? 'Saving…' : 'Asking the RPC…' : edit ? 'Save changes' : 'Add the network'}
        </Button>
      </form>
    </Screen>
  );
};
