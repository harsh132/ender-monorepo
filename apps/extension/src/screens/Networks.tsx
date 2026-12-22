import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useStore } from '@ender/react';
import { BUILT_IN_NETWORKS } from '@ender/sdk';

import { useNav } from '../nav';
import { bundledDirectory, networkLabel, rpcPrivacy, searchDirectory, type DirectoryNetwork } from '../network-directory';
import { Button, Caution, Disclosure, Field, Icon, IconButton, KeyValue, Notice, Row, Segmented, Sheet, SheetTop, Switch, Veiled, useFail } from '../ui';
import { NetworkIcon } from '../ui/NetworkIcon';
import { useWallet, type Network, type NetworkForm } from '../wallet';
import { worthText } from '../wallet/holdings';
import { Screen } from './parts';
import { ConfirmChange, DecimalDefault, DecimalWarning } from './ConfirmChange';

const chevron = <span className="chev"><Icon name="chevronRight" size={16} /></span>;
const samples = [{ name: 'Base', chainId: 8453 }, { name: 'Optimism', chainId: 10 }, { name: 'Avalanche', chainId: 43114 }];

export const Networks = () => {
  const wallet = useWallet();
  const nav = useNav();
  const fail = useFail();
  const { networks, showTestnets, removedDefaults, hiddenTestnetIds = [], hiddenSavedTestnets = 0 } = useStore(wallet.networks);
  const removed = BUILT_IN_NETWORKS.filter((n) => removedDefaults?.includes(n.key) && (showTestnets || !n.isTestnet));
  const { tokens, holdings, loading } = useStore(wallet.portfolio);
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
          {!!hiddenSavedTestnets && (
            <p className="caption" role="status">
              {hiddenSavedTestnets} {hiddenSavedTestnets === 1 ? 'testnet' : 'testnets'} hidden.{' '}
              <button type="button" className="link" onClick={() => void wallet.networks.setShowTestnets(true).catch(fail)}>Show testnets</button>
            </p>
          )}
          {!networks.length && <p className="caption">Add or restore a network to see balances here.</p>}
          {!!networks.length && <div className="net-group net-configured">
            {networks.map((n) => {
              const worth = n.isTestnet || n.builtIn ? worthText(holdings, tokens, { network: n.key }) : null;
              const waiting = loading && !holdings.some((h) => h.network === n.key);
              return (
                <Row key={n.key} leading={<NetworkIcon network={n} />} title={n.name}
                  meta={`Chain ${n.chainId} · ${n.isTestnet ? 'Testnet' : n.rpcHost ?? networkLabel(n)}`}
                  end={<><span className="row-value"><Veiled>{waiting ? '…' : worth ?? '—'}</Veiled></span>{chevron}</>}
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
        <Directory configured={[...networks.map((n) => n.chainId), ...hiddenTestnetIds]} showTestnets={showTestnets} onPick={(preset) => {
          setBrowse(false);
          nav.go({ name: 'add-network', preset });
        }} />
      </Sheet>
      <Sheet title={chosen?.name ?? ''} open={!!chosen} onClose={close}
        head={chosen && <SheetTop leading={<NetworkIcon network={chosen} />} title={chosen.name} meta={networkLabel(chosen)} value={null} onClose={close} />}>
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

const Directory = ({ configured, showTestnets, onPick }: {
  configured: number[];
  showTestnets: boolean;
  onPick: (chain: DirectoryNetwork) => void;
}) => {
  const { list, status, refresh } = useDirectory(true);
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(PAGE);

  const results = searchDirectory(list ?? bundledDirectory, query, new Set(configured), showTestnets);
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

const TypeChange = ({ testnet }: { testnet: boolean }) => (
  <>
    <KeyValue label="Network type">{testnet ? 'Mainnet → Testnet' : 'Testnet → Mainnet'}</KeyValue>
    <Notice tone="negative">{testnet
      ? 'Ender will value these assets at $0 and hide this network when testnets are off.'
      : 'Ender may combine these balances with mainnet assets of the same symbol. Test funds could inflate the quantity shown.'}</Notice>
  </>
);

const NetworkDetails = ({ network: n, onClose }: { network: Network; onClose: () => void }) => {
  const wallet = useWallet();
  const nav = useNav();
  const fail = useFail();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<'remove' | 'restore' | null>(null);
  const { mode } = useStore(wallet.rpc);
  const defaults = BUILT_IN_NETWORKS.find((d) => d.chainId === n.chainId);
  const pending = useStore(wallet.activity).some((a) => a.network === n.key && a.status === 'pending');
  const change = (action: 'restore' | 'remove'): void => {
    setBusy(true);
    wallet.networks[action](n.key)
      .then(onClose, (e) => { setConfirm(null); fail(e); })
      .finally(() => setBusy(false));
  };
  return (
    <div className="sheet-pad" data-sheet="network">
      <div>
        <KeyValue label="Chain ID">{n.chainId}</KeyValue>
        <KeyValue label="Currency">{n.nativeCurrency.symbol}</KeyValue>
        <KeyValue label="Decimals">{n.nativeCurrency.decimals}</KeyValue>
        <KeyValue label="Reads from">{n.rpcHost}</KeyValue>
        <KeyValue label="Explorer">{n.blockExplorer ? hostOf(n.blockExplorer) : 'None'}</KeyValue>
        <p className="caption net-privacy">{rpcPrivacy(mode, n.rpcHost ? `https://${n.rpcHost}` : '')}</p>
      </div>
      <Button size="lg" block disabled={busy} onClick={() => { onClose(); nav.go({ name: 'add-network', edit: n }); }}>Edit network</Button>
      {n.builtIn && <Button variant="secondary" block disabled={busy} onClick={() => setConfirm('restore')}>Reset to defaults</Button>}
      <Button variant="danger" block disabled={busy} onClick={() => setConfirm('remove')}>
        Remove the network
      </Button>
      {confirm && (
        <ConfirmChange title={confirm === 'remove' ? 'Remove network?' : 'Reset network?'} busy={busy}
          action={confirm === 'remove' ? 'Remove' : 'Reset'} danger={confirm === 'remove'}
          onConfirm={() => change(confirm)} onCancel={() => setConfirm(null)}>
          <KeyValue label="Network">{n.name} · {n.chainId}</KeyValue>
          <p className="caption">{confirm === 'remove'
            ? 'Balances, tokens and activity will be hidden until you add this network again. Your funds stay on the chain.'
            : 'Ender will restore the original name, currency, decimals, explorer, network type and RPC providers.'}</p>
          {confirm === 'restore' && defaults && defaults.isTestnet !== n.isTestnet && <TypeChange testnet={defaults.isTestnet} />}
          <p className="caption">This deletes any custom RPC URL and API key saved for this network.</p>
          {confirm === 'remove' && pending && <Notice tone="negative">Tracking for pending transactions will pause until you add the network again.</Notice>}
        </ConfirmChange>
      )}
    </div>
  );
};

/** The host of a URL that the wallet keeps, for show. */
const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return 'this provider';
  }
};

export const AddNetwork = ({ preset, edit }: { preset?: DirectoryNetwork; edit?: Network }) => {
  const wallet = useWallet();
  const nav = useNav();
  const { showTestnets, hiddenTestnetIds } = useStore(wallet.networks);
  const { mode: transport } = useStore(wallet.rpc);
  const [review, setReview] = useState<{ draft: NetworkForm & { decimals: number; isTestnet: boolean }; scanFailed: boolean; previous: number } | null>(null);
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
  const save = (draft: NetworkForm) => {
    setBusy(true);
    const saving = edit ? wallet.networks.update(edit.key, draft) : wallet.networks.add(draft);
    saving.then(
      () => nav.back(),
      (err: unknown) => { setReview(null); setError(err instanceof Error ? err.message : String(err)); },
    ).finally(() => setBusy(false));
  };
  const known = BUILT_IN_NETWORKS.find((n) => n.chainId === chainId);
  const previous = (!changedChain && edit ? edit.nativeCurrency.decimals : known?.nativeCurrency.decimals) ?? 18;
  const hidden = isTestnet && !showTestnets;
  // A new manual chain has no previous classification to change.
  const previousType = edit?.isTestnet ?? preset?.isTestnet ?? known?.isTestnet;
  const typeChanged = (testnet: boolean) => previousType !== undefined && testnet !== previousType;
  const defaultDecimals = known?.nativeCurrency.decimals;
  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready || busy || chainId === null) return;
    if (hiddenTestnetIds?.includes(chainId)) {
      setError('This network is already saved. Turn on Show testnets in Networks to edit it.');
      return;
    }
    setBusy(true);
    setError(null);
    const draft = { ...form, rpcUrl, chainId, decimals, isTestnet, currencyName: form.currencyName.trim() || undefined };
    const scanFailed = !!known && !!rpcUrl && !(await wallet.networks.supportsScan(rpcUrl).catch(() => false));
    if (scanFailed || decimals !== previous || changedChain || hidden || typeChanged(isTestnet)) {
      setBusy(false);
      setReview({ draft, scanFailed, previous });
    } else save(draft);
  };
  return (
    <Screen name="add-network" title={edit ? 'Edit network' : preset ? 'Review network' : 'Add a network'}>
      <form onSubmit={add}>
        <fieldset className="sheet-pad" style={{ paddingTop: 12, margin: 0, border: 0, minWidth: 0 }} disabled={busy || !!review}>
        {preset && source ? (
          <>
            <div className="net-summary">
              <NetworkIcon network={preset} size={44} />
              <div><h2>{preset.name}</h2><p className="caption">{source.bundled ? 'Built-in list' : 'Network directory'} · {preset.isTestnet ? 'Testnet' : 'Mainnet'}</p></div>
            </div>
            <div className="card">
              <KeyValue label="Chain ID">{preset.chainId}</KeyValue>
              <KeyValue label="Currency">{preset.symbol}</KeyValue>
              <KeyValue label="Explorer">{preset.explorer ? hostOf(preset.explorer) : 'None'}</KeyValue>
            </div>
            <Field label="Decimals" name="decimals" inputMode="numeric" value={form.decimals} onText={set('decimals')} error={decimals <= 36 ? null : 'Use 0 to 36.'} />
            <DecimalDefault decimals={defaultDecimals} value={decimals} onReset={set('decimals')} />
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
            <DecimalDefault decimals={defaultDecimals} value={decimals} onReset={set('decimals')} />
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
        {known && mode !== 'keep' && <p className="caption">Private scans will use this provider. Ender checks its log access before saving.</p>}
        {mode !== 'keep' && <Caution help="A provider can return incorrect balances.">Use an RPC you trust. {rpcPrivacy(transport, rpcUrl)}</Caution>}
        {error && <Notice tone="negative"><span data-problem>{error}</span></Notice>}
        <Button type="submit" size="lg" block busy={busy} disabled={!ready}>
          {busy ? mode === 'keep' ? 'Saving…' : 'Asking the RPC…' : edit ? 'Save changes' : 'Add the network'}
        </Button>
        </fieldset>
      </form>
      {review && (
        <ConfirmChange title="Review network changes" action="Save changes" busy={busy}
          onConfirm={() => save(review.draft)} onCancel={() => setReview(null)}>
          <KeyValue label="Network">{review.draft.name} · {review.draft.chainId}</KeyValue>
          {review.previous !== review.draft.decimals && <DecimalWarning previous={review.previous} reference={defaultDecimals} next={review.draft.decimals} symbol={review.draft.symbol} />}
          {typeChanged(review.draft.isTestnet) && <TypeChange testnet={review.draft.isTestnet} />}
          {changedChain && <Notice tone="negative">This replaces {edit?.name} and its RPC settings. Funds and activity stay on the original chain.</Notice>}
          {review.scanFailed && <Notice tone="negative">Ender couldn't verify private scanning on {hostOf(review.draft.rpcUrl)}. Private balances may stop updating. Choose another RPC or save anyway.</Notice>}
          {review.draft.isTestnet && !showTestnets && <p className="caption">This network will be hidden. Turn on Show testnets in Networks to see it.</p>}
        </ConfirmChange>
      )}
    </Screen>
  );
};
