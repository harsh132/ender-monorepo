import { useEffect, useRef, useState } from 'react';
import { Image, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { formatEther, formatUnits } from 'ethers';
import {
  appDbKeyFrom,
  createWallet,
  etaText,
  fetchChainDirectory,
  type NetworkDraft,
  openAppDb,
  RAILGUN_NETWORKS,
  RAILGUN_WRAPPED,
  searchChainDirectory,
  type SendPreview,
  verifyRpcs,
} from '@ender/sdk';
import { useBalances, useStore } from '@ender/react';

import { DappBrowser } from './src/browser';
import { EngineHost, channel } from './src/engine';
import { canQuickUnlock, gate } from './src/gate';
import { secrets } from './src/secrets';
import { deleteSql, openSql } from './src/sql';

const RPC = process.env.EXPO_PUBLIC_SEPOLIA_RPC ?? '';
/**
 * Keyed RPCs, by network key. Metro inlines each EXPO_PUBLIC_* at bundle time. The free ones cannot
 * serve the RAILGUN scan's 499-block `eth_getLogs`: a network with none scans with its free RPCs, and
 * its scan can fail.
 */
const keyed: Record<string, string> = {
  ethereum: process.env.EXPO_PUBLIC_ETHEREUM_RPC ?? '',
  arbitrum: process.env.EXPO_PUBLIC_ARBITRUM_RPC ?? '',
  polygon: process.env.EXPO_PUBLIC_POLYGON_RPC ?? '',
  bsc: process.env.EXPO_PUBLIC_BSC_RPC ?? '',
  sepolia: RPC,
};
const rpcOverrides = Object.fromEntries(Object.entries(keyed).filter(([, url]) => url).map(([key, url]) => [key, [url]]));

// The SDK services live at module scope, outside React: the same services run in the extension's
// offscreen document, where React does not render.
// The vault holds the phrase; the password opens it, or the fingerprint (quick unlock).
/** Canon's hosted sponsor: it pays the gas of private spends on Sepolia, with no fee (testnet only). */
const SPONSOR = { url: 'https://canon-sponsor.prakashharsh32.workers.dev', chainIds: [11155111] };
// Every service, wired by the SDK; the same call as in the extension's offscreen document. The
// services live at module scope, outside React. The app database (the network list, the wallet's
// name) opens at start, below, with its key from the Keystore: no `appKey`.
const wallet = createWallet({
  engine: channel.engine,
  secrets,
  gate,
  openSql,
  deleteSql,
  rpcOverrides,
  // A test host: the testnets show until the user hides them.
  showTestnets: true,
  sponsor: SPONSOR,
  // WalletConnect: its sessions' requests are the site requests. Its store is in the wallet database.
  walletConnect: {
    projectId: process.env.EXPO_PUBLIC_WC_PROJECT_ID ?? '',
    metadata: { name: 'Ender (test host)', description: 'The SDK in a test app', url: 'https://ender.money', icons: [] },
    log: (line) => console.log('[poc]', line),
  },
  engineLog: (level, message) => (level === 'error' ? console.error : console.log)('[engine]', message.slice(0, 400)),
});
const { vault, session, transport, accounts, sites, networks, tokens, balances, privateHistory, publicBalances, tokenDiscovery, send, siteRequests, shield, publicSwap, spend, browser, walletName, nfts, nftDiscovery, nftImages } = wallet;
// WalletConnect's store of earlier builds (AsyncStorage, its default here) kept the sessions in the
// clear: it goes, once.
void AsyncStorage.getAllKeys()
  .then((keys) => AsyncStorage.multiRemove(keys.filter((k) => k.startsWith('wc@2'))))
  .catch(() => {});
// Given above, so never null here.
const walletConnect = wallet.walletConnect!;
vault.load().catch(() => {});

appDbKeyFrom(secrets)
  .then((key) => openAppDb(openSql, key))
  .then((db) => Promise.all(wallet.app.map((service) => service.open(db))))
  .catch((e) => console.log('[poc]', `app database failed: ${e instanceof Error ? e.message : String(e)}`));
networks.subscribe(() => {
  const n = networks.getState();
  console.log('[poc]', `network ${n.active?.key ?? 'none'} ${n.phase} n=${n.networks.length} testnets=${n.showTestnets}`);
});

/** The phone check's added network. */
const BASE_SEPOLIA: NetworkDraft = {
  chainId: 84532,
  name: 'Base Sepolia',
  nativeCurrency: { symbol: 'ETH', name: 'Ether', decimals: 18 },
  rpcUrls: ['https://sepolia.base.org'],
  blockExplorer: 'https://sepolia.basescan.org',
  isTestnet: true,
};
const networkAction = (action: Promise<unknown>) =>
  void action.catch((e) => console.log('[poc]', `network failed: ${e instanceof Error ? e.message : String(e)}`));

/** Times a vault action for logcat: native scrypt at N = 2^17 should take about a second. */
const timed = async (label: string, action: () => Promise<boolean | void>): Promise<void> => {
  const t = Date.now();
  try {
    if ((await action()) === false) return console.log('[poc]', `vault ${label} cancelled`);
    console.log('[poc]', `vault ${label} ${Date.now() - t}ms`);
  } catch {
    console.log('[poc]', `vault ${label} failed: ${vault.getState().error}`);
  }
};

// One logcat line per change of the phase, a scan's status or the rows, for the timing check: the
// cached balances must show before the scan.
let last = '';
balances.subscribe(() => {
  const s = balances.getState();
  const rows = s.balances.map((b) => `${b.network}:${b.symbol}=${b.raw}`);
  const line = `private ${s.phase} ${s.scans.map((n) => `${n.network}=${n.status}${n.readyAt != null ? ` ${n.network}-eta=${n.readyAt}` : ''}${n.txidPaused ? ` ${n.network}-paused` : ''}`).join(' ')} rows=${rows.join(',')}`;
  if (line !== last) console.log('[poc]', (last = line));
});

// For logcat: the public balances, and each transaction's status.
let lastPublic = '';
publicBalances.subscribe(() => {
  const p = publicBalances.getState();
  const rows = p.balances.map((b) => `${b.network}:${b.address.slice(0, 8)}:${b.symbol}=${b.raw ?? '-'}${b.error ? '!' : ''}`);
  const line = `public ${p.phase} ${rows.join(' ')}`;
  if (line !== lastPublic) console.log('[poc]', (lastPublic = line));
});
tokens.subscribe(() => {
  const t = tokens.getState();
  console.log('[poc]', `tokens ${t.phase} added=${t.tokens.filter((x) => !x.builtIn).map((x) => `${x.chainId}:${x.symbol}`).join(',')}`);
});
const statuses = new Map<string, string>();
send.subscribe(() => {
  for (const t of send.getState().transactions) {
    // With no hash yet (a spend that the sponsor sends), it waits for one.
    if (!t.hash || statuses.get(t.hash) === t.status) continue;
    statuses.set(t.hash, t.status);
    console.log('[poc]', `tx ${t.hash} ${t.status}`);
  }
});
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// For logcat: the proof's progress, in steps of a tenth.
let lastProof = '';
spend.subscribe(() => {
  const p = spend.getState().proving;
  const line = p ? `proving ${p.network} ${Math.floor(p.progress * 10) * 10}%` : 'proving none';
  if (line !== lastProof) console.log('[poc]', (lastProof = line), `at=${Date.now()}`);
});

// For logcat: the private activity's count and newest item.
let lastHistory = '';
privateHistory.subscribe(() => {
  const h = privateHistory.getState();
  const a = h.items[0];
  const line = `history ${h.items.length}${a ? ` newest=${a.network}:${a.kind}:${a.time ?? 'now'}` : ''}${Object.keys(h.errors).length ? ` errors=${Object.keys(h.errors).join(',')}` : ''}`;
  if (line !== lastHistory) console.log('[poc]', (lastHistory = line));
});

// Each engine document says when it is ready: at start, and after each restart (each lock).
channel.engine.onEvent((e) => {
  if (e.event === 'ready') console.log('[poc]', 'engine ready');
});

/** A token of the activity: a symbol that is not built in is its contract's claim, so it shows with its address. */
const tokenText = (m: { symbol: string; builtIn: boolean; token: string }): string => (m.builtIn ? m.symbol : `${m.symbol} (unverified ${m.token})`);

const isHermes = (globalThis as { HermesInternal?: unknown }).HermesInternal != null;

export default function App() {
  const s = useBalances(balances);
  const activity = useStore(privateHistory);
  const discovery = useStore(tokenDiscovery);
  const nftList = useStore(nfts);
  const nftScan = useStore(nftDiscovery);
  // The images come through Nox: a new one re-renders.
  useStore(nftImages);
  const v = useStore(vault);
  const sess = useStore(session);
  const book = useStore(accounts);
  const siteList = useStore(sites);
  const asked = useStore(siteRequests);
  const wc = useStore(walletConnect);
  const [wcUri, setWcUri] = useState('');
  const [directory, setDirectory] = useState('');
  const name = useStore(walletName);
  const [nameDraft, setNameDraft] = useState('');
  /** Why the last pairing failed (a code that expired or is not WalletConnect's), until the next try. */
  const [wcError, setWcError] = useState('');
  const nets = useStore(networks);
  const rt = useStore(transport);
  const custom = nets.networks.find((n) => !n.builtIn);
  const [label, setLabel] = useState('');
  const [phrase, setPhrase] = useState('');
  const [password, setPassword] = useState('');
  const [quickPassword, setQuickPassword] = useState('');
  const pub = useStore(publicBalances);
  const txs = useStore(send);
  const proving = useStore(spend).proving;
  const [to, setTo] = useState('');
  const [amount, setAmount] = useState('');
  /** A private spend's gas: index 0, Canon's sponsor, or a RAILGUN broadcaster (a fee from the private balance). */
  const [gas, setGas] = useState<0 | 'sponsor' | 'broadcaster'>(0);
  const [found, setFound] = useState('');
  // `network|token`: the asset gives the send its network.
  const [asset, setAsset] = useState('');
  const list = useStore(tokens);
  const [tokenAddress, setTokenAddress] = useState('');
  const [tokenChain, setTokenChain] = useState<number | null>(null);
  const [preview, setPreview] = useState<SendPreview | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  // A lock clears the send form, and moves `generation`: a preview or a send that ends after the
  // lock shows nothing. `requested`: only the newest preview shows.
  const generation = useRef(0);
  const requested = useRef(0);
  useEffect(() => {
    if (v.status === 'unlocked') return;
    generation.current += 1;
    setTo('');
    setAmount('');
    setTokenAddress('');
    setPreview(null);
    setSendError(null);
  }, [v.status]);
  // The assets of index 0 on every network that shows: a send pays from index 0.
  const index0 = book.accounts.find((a) => a.index === 0)?.address ?? pub.balances[0]?.address;
  const assets = pub.balances.filter((r) => r.address === index0);
  const keyOf = (r: { network: string; token: string | null }) => `${r.network}|${r.token ?? ''}`;
  const chosen = assets.some((r) => keyOf(r) === asset) ? asset : assets[0] ? keyOf(assets[0]) : '';
  const shown = nets.networks.filter((n) => nets.showTestnets || !n.isTestnet);
  const chain = tokenChain ?? shown[0]?.chainId ?? 0;

  return (
    <View style={styles.root}>
      <StatusBar style="light" />
      <EngineHost />
      <ScrollView contentContainerStyle={styles.body}>
        <Text style={styles.title}>Ender SDK POC</Text>
        <Text style={styles.line} testID="runtime">
          Runtime: {isHermes ? 'Hermes' : 'not Hermes'} · Poseidon: {s.msPerHash == null ? '…' : `${s.msPerHash.toFixed(2)} ms/hash`}
        </Text>
        <Text style={styles.line} testID="rpc">
          RPC: {rt.mode} · Nox {rt.nox}{rt.bootMs != null ? ` (${(rt.bootMs / 1000).toFixed(1)} s)` : ''}{rt.error ? ` · ${rt.error}` : ''} · SDK {rt.mixed} through Nox, {rt.clear} direct · engine {rt.engine.mixed} through Nox, {rt.engine.clear} direct
        </Text>
        <Pressable testID="rpc-mode" style={styles.button} onPress={() => void transport.setMode(rt.mode === 'nox' ? 'direct' : 'nox')}>
          <Text style={styles.buttonText}>{rt.mode === 'nox' ? 'Use direct RPC' : 'Use Nox'}</Text>
        </Pressable>
        {!RPC && <Text style={styles.error}>EXPO_PUBLIC_SEPOLIA_RPC is not set.</Text>}

        <Text style={styles.line} testID="wallet-name">
          Wallet: {name.name ?? 'Account 1'}
        </Text>
        <TextInput testID="wallet-name-input" style={styles.input} value={nameDraft} onChangeText={setNameDraft} placeholder="Wallet name" placeholderTextColor="#5b6b66" autoCorrect={false} />
        <Pressable testID="wallet-rename" style={styles.button} onPress={() => void walletName.rename(nameDraft).then(() => setNameDraft(''), () => {})}>
          <Text style={styles.buttonText}>Rename the wallet</Text>
        </Pressable>
        <Text style={styles.line} testID="vault">
          Vault: {v.status}
          {v.quickUnlock ? ' · quick unlock on' : ''}
          {v.busy ? ` · ${v.busy}` : ''}
        </Text>
        {v.error && <Text style={styles.error}>{v.error}</Text>}
        {(v.status === 'locked' || v.status === 'unlocked') && !v.busy && (
          <Pressable
            testID="reset"
            style={styles.button}
            onPress={() =>
              // The name goes with the wallet, first: the app database stays (it has preferences), and
              // after the reset the vault is gone, and this button with it. A failure stops both.
              walletName
                .clear()
                .then(() => session.reset())
                .then(
                () => console.log('[poc]', 'reset done'),
                (e) => console.log('[poc]', `reset failed: ${e instanceof Error ? e.message : String(e)}`),
              )
            }
          >
            <Text style={styles.buttonText}>Delete the wallet from this device</Text>
          </Pressable>
        )}

        {v.status === 'locked' && v.quickUnlock && !v.busy && (
          <Pressable testID="quick-unlock" style={styles.button} onPress={() => timed('quick-unlock', () => vault.quickUnlock())}>
            <Text style={styles.buttonText}>Unlock with fingerprint</Text>
          </Pressable>
        )}
        {v.status === 'unlocked' && !v.busy && (
          <>
            {/* The session closes the services. */}
            <Pressable testID="lock" style={styles.button} onPress={() => vault.lock()}>
              <Text style={styles.buttonText}>Lock</Text>
            </Pressable>
            {canQuickUnlock && v.quickUnlock && (
              <Pressable testID="quick-off" style={styles.button} onPress={() => vault.disableQuickUnlock().catch(() => {})}>
                <Text style={styles.buttonText}>Turn off fingerprint unlock</Text>
              </Pressable>
            )}
            {canQuickUnlock && !v.quickUnlock && (
              <>
                <TextInput
                  testID="quick-password"
                  style={styles.input}
                  value={quickPassword}
                  onChangeText={setQuickPassword}
                  placeholder="Password"
                  placeholderTextColor="#5b6b66"
                  autoCapitalize="none"
                  autoCorrect={false}
                  secureTextEntry
                />
                <Pressable
                  testID="quick-on"
                  style={styles.button}
                  onPress={() =>
                    vault.enableQuickUnlock(quickPassword).then(
                      (on) => console.log('[poc]', on ? 'quick unlock on' : 'quick unlock on cancelled'),
                      () => console.log('[poc]', `quick unlock on failed: ${vault.getState().error}`),
                    )
                  }
                >
                  <Text style={styles.buttonText}>Turn on fingerprint unlock</Text>
                </Pressable>
              </>
            )}
          </>
        )}

        {v.status === 'none' && (
          <TextInput
            testID="phrase"
            style={styles.input}
            value={phrase}
            onChangeText={setPhrase}
            placeholder="Recovery phrase"
            placeholderTextColor="#5b6b66"
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry
          />
        )}
        {(v.status === 'none' || v.status === 'locked') && !v.busy && (
          <>
            <TextInput
              testID="password"
              style={styles.input}
              value={password}
              onChangeText={setPassword}
              placeholder="Password"
              placeholderTextColor="#5b6b66"
              autoCapitalize="none"
              autoCorrect={false}
              secureTextEntry
            />
            <Pressable
              testID="submit"
              style={styles.button}
              onPress={() => (v.status === 'none' ? timed('create', () => vault.create(phrase, password)) : timed('unlock', () => vault.unlock(password)))}
            >
              <Text style={styles.buttonText}>{v.status === 'none' ? 'Create' : 'Unlock'}</Text>
            </Pressable>
          </>
        )}

        <Text style={styles.line} testID="network">
          Network: {nets.active?.key ?? 'none'} · {nets.phase} · {nets.networks.length} networks
        </Text>
        {nets.error && <Text style={styles.error}>{nets.error}</Text>}
        {nets.phase === 'ready' && (
          <Pressable
            testID={custom ? 'network-remove' : 'network-add'}
            style={styles.button}
            onPress={() => networkAction(custom ? networks.remove(custom.key) : networks.add(BASE_SEPOLIA).then((n) => networks.select(n.key)))}
          >
            <Text style={styles.buttonText}>{custom ? `Remove ${custom.name}` : 'Add Base Sepolia'}</Text>
          </Pressable>
        )}
        {/* The chain directory through the transport, and Base Sepolia's RPCs that answer for chain ID 84532. */}
        <Pressable
          testID="directory"
          style={styles.button}
          onPress={() => {
            const t = Date.now();
            setDirectory('Reading…');
            fetchChainDirectory()
              .then(async (all) => {
                const hit = searchChainDirectory(all, '84532')[0];
                const ok = hit ? await verifyRpcs(hit.rpcs, hit.chainId) : { healthy: [] };
                const line = `${all.length} chains in ${Date.now() - t} ms; ${hit?.name ?? 'no 84532'}: ${ok.healthy.length} RPCs answer`;
                console.log('[poc]', `directory ${line}`);
                setDirectory(line);
              })
              .catch((e: unknown) => setDirectory(message(e)));
          }}
        >
          <Text style={styles.buttonText}>Read the chain directory</Text>
        </Pressable>
        {directory ? <Text testID="directory-result" style={styles.line}>Directory: {directory}</Text> : null}
        {nets.phase === 'ready' && (
          <Pressable testID="testnets" style={styles.button} onPress={() => networkAction(networks.setShowTestnets(!nets.showTestnets))}>
            <Text style={styles.buttonText}>{nets.showTestnets ? 'Hide testnets' : 'Show testnets'}</Text>
          </Pressable>
        )}

        <Text style={styles.line} testID="session">
          Session: {sess.status} · Addresses: {book.phase}
        </Text>
        {sess.error && <Text style={styles.error}>{sess.error}</Text>}
        {book.error && <Text style={styles.error}>{book.error}</Text>}
        {book.accounts.map((a) => (
          <Text key={a.index} style={styles.mono} testID="account">
            {a.index} {a.label} {a.address.slice(0, 10)}…{a.address.slice(-6)}
          </Text>
        ))}
        {book.phase === 'ready' && (
          <>
            <TextInput
              testID="account-label"
              style={styles.input}
              value={label}
              onChangeText={setLabel}
              placeholder="Label"
              placeholderTextColor="#5b6b66"
              autoCorrect={false}
            />
            <Pressable
              testID="new-account"
              style={styles.button}
              onPress={() =>
                accounts.create({ label }).then(
                  (a) => console.log('[poc]', `account ${a.index} ${a.address}`),
                  (e) => console.log('[poc]', `account failed: ${e instanceof Error ? e.message : String(e)}`),
                )
              }
            >
              <Text style={styles.buttonText}>New address</Text>
            </Pressable>
          </>
        )}

        {siteList.sites.map((x) => (
          <Text key={x.origin} style={styles.mono} testID="site">
            site {x.origin} {x.address.slice(0, 10)}…{x.address.slice(-6)}
            {x.connected ? '' : ' · disconnected'}
          </Text>
        ))}
        {siteList.phase === 'ready' && (
          <Pressable
            testID="site-connect"
            style={styles.button}
            onPress={() =>
              sites.connect('https://app.uniswap.org', { verification: 'BROWSER' }).then(
                (x) => console.log('[poc]', `site ${x.origin} ${x.address}`),
                (e) => console.log('[poc]', `site failed: ${e instanceof Error ? e.message : String(e)}`),
              )
            }
          >
            <Text style={styles.buttonText}>Connect https://app.uniswap.org</Text>
          </Pressable>
        )}
        {siteList.sites.some((x) => x.connected) && (
          <Pressable
            testID="site-ask-sign"
            style={styles.button}
            onPress={() => {
              const address = siteList.sites.find((x) => x.connected)!.address;
              siteRequests.request('https://app.uniswap.org', { method: 'personal_sign', params: ['0x68656c6c6f', address] }).then(
                (r) => console.log('[poc]', `site-request personal_sign -> ${JSON.stringify(r)}`),
                (e) => console.log('[poc]', `site-request personal_sign failed ${(e as { code?: number }).code} ${e instanceof Error ? e.message : String(e)}`),
              );
            }}
          >
            <Text style={styles.buttonText}>The site asks to sign "hello"</Text>
          </Pressable>
        )}
        {asked.requests.map((r) => (
          <View key={r.id}>
            <Text style={styles.mono} testID="site-request">
              {r.kind} {r.origin} {r.kind === 'sign' ? r.message : r.kind === 'transaction' || r.kind === 'calls' ? `${r.kind === 'calls' ? `${r.calls.length} calls in one transaction${r.delegates ? ' (the address delegates to Simple7702Account, for good)' : ''}: ${r.calls.map((c) => `${c.to} ${c.value} ${c.data}`).join(', ')}` : `${r.to} ${r.value}`} fee ${r.fee} · ${r.preview.status === 'pending' ? 'simulating' : [...r.preview.calls, ...r.preview.changes.map((c) => c.text), ...r.preview.warnings.map((w) => w.text)].join(' · ')}` : `${r.address} · ${r.verification}${r.known ? ' · known' : ''}`}
            </Text>
            <Pressable testID="site-approve" style={styles.button} onPress={() => void siteRequests.approve(r.id).catch(() => {})}>
              <Text style={styles.buttonText}>Approve</Text>
            </Pressable>
            <Pressable testID="site-reject" style={styles.button} onPress={() => siteRequests.reject(r.id)}>
              <Text style={styles.buttonText}>Reject</Text>
            </Pressable>
          </View>
        ))}
        <Text style={styles.line} testID="wc-phase">
          WalletConnect: {wc.phase}
          {wc.error ? ` · ${wc.error}` : ''}
        </Text>
        {siteList.phase === 'ready' && (
          <>
            <TextInput testID="wc-uri" style={styles.input} value={wcUri} onChangeText={setWcUri} placeholder="wc:…" placeholderTextColor="#5b6b66" autoCapitalize="none" autoCorrect={false} keyboardType="visible-password" />
            <Pressable
              testID="wc-pair"
              style={styles.button}
              onPress={() =>
                (setWcError(''),
                walletConnect.pair(wcUri).then(
                  () => console.log('[poc]', 'wc-pair ok'),
                  (e) => {
                    const why = e instanceof Error ? e.message : String(e);
                    setWcError(why);
                    console.log('[poc]', `wc-pair failed: ${why}`);
                  },
                ))
              }
            >
              <Text style={styles.buttonText}>Pair</Text>
            </Pressable>
            {wcError ? (
              <Text style={styles.line} testID="wc-error">
                Pairing failed: {wcError}
              </Text>
            ) : null}
          </>
        )}
        {wc.sessions.map((x) => (
          <Text key={x.topic} style={styles.mono} testID="wc-session">
            wc {x.origin} {x.address}
          </Text>
        ))}
        {siteList.phase === 'ready' && <DappBrowser requests={siteRequests} browser={browser} />}

        <Text style={styles.line} testID="public">
          Public: {pub.phase}
        </Text>
        {pub.balances.map((a) => (
          <Text key={`${a.network}:${a.address}:${a.token}`} style={styles.mono}>
            {a.network} {a.address.slice(0, 8)}… {a.symbol} {a.raw == null ? '—' : formatUnits(a.raw, a.decimals)}
            {a.builtIn ? '' : ` · added ${a.token}`}
            {a.error ? ' · !' : ''}
          </Text>
        ))}
        {list.phase === 'ready' && (
          <>
            {list.tokens
              .filter((t) => !t.builtIn)
              .map((t) => (
                <Pressable
                  key={`${t.chainId}:${t.address}`}
                  testID={`token-remove-${t.symbol}`}
                  style={styles.chip}
                  onPress={() => void tokens.remove(t.chainId, t.address).catch((e) => console.log('[poc]', `token remove failed: ${message(e)}`))}
                >
                  <Text style={styles.mono}>Remove {t.symbol} ({t.chainId})</Text>
                </Pressable>
              ))}
            <View style={styles.wrap}>
              {shown.map((n) => (
                <Pressable key={n.key} testID={`token-chain-${n.key}`} style={[styles.chip, n.chainId === chain && styles.chipOn]} onPress={() => setTokenChain(n.chainId)}>
                  <Text style={styles.mono}>{n.shortName}</Text>
                </Pressable>
              ))}
            </View>
            <TextInput
              testID="token-address"
              style={styles.input}
              value={tokenAddress}
              onChangeText={setTokenAddress}
              placeholder="Token address"
              placeholderTextColor="#5b6b66"
              autoCapitalize="none"
              autoCorrect={false}
            />
            <Pressable
              testID="token-add"
              style={styles.button}
              onPress={() =>
                tokens.add(chain, tokenAddress).then(
                  (t) => console.log('[poc]', `token added ${t.chainId} ${t.symbol} ${t.decimals}`),
                  (e) => console.log('[poc]', `token add failed: ${message(e)}`),
                )
              }
            >
              <Text style={styles.buttonText}>Add the token</Text>
            </Pressable>
          </>
        )}
        {pub.phase !== 'locked' && (
          <>
            <Pressable testID="public-refresh" style={styles.button} onPress={() => void Promise.all([publicBalances.refresh(), tokenDiscovery.scan()]).catch(() => {})}>
              <Text style={styles.buttonText}>Refresh public balances</Text>
            </Pressable>
            <TextInput testID="send-to" style={styles.input} value={to} onChangeText={setTo} placeholder="To address" placeholderTextColor="#5b6b66" autoCapitalize="none" autoCorrect={false} />
            <TextInput testID="send-amount" style={styles.input} value={amount} onChangeText={setAmount} placeholder="Amount" placeholderTextColor="#5b6b66" keyboardType="decimal-pad" />
            <View style={styles.wrap}>
              {assets.map((a) => (
                <Pressable key={keyOf(a)} testID={`send-asset-${a.network}-${a.symbol}`} style={[styles.chip, keyOf(a) === chosen && styles.chipOn]} onPress={() => setAsset(keyOf(a))}>
                  <Text style={styles.mono}>
                    {a.symbol} · {a.network}
                    {/* An added token's symbol can copy a built-in one's. */}
                    {a.builtIn ? '' : ` · added ${a.token?.slice(0, 10)}…`}
                  </Text>
                </Pressable>
              ))}
            </View>
            <Pressable
              testID="send-preview"
              style={styles.button}
              onPress={() => {
                setPreview(null);
                setSendError(null);
                const mine = generation.current;
                const id = ++requested.current;
                const current = () => mine === generation.current && id === requested.current;
                const [network = '', token = ''] = chosen.split('|');
                send.preview({ network, from: 0, to, token: token || null, amount }).then(
                  (p) => {
                    console.log('[poc]', `preview ${p.kind} ${p.amount} ${p.symbol} fee<=${p.maxFee}`);
                    if (current()) setPreview(p);
                  },
                  (e) => {
                    console.log('[poc]', `preview failed: ${message(e)}`);
                    if (current()) setSendError(message(e));
                  },
                );
              }}
            >
              <Text style={styles.buttonText}>Preview the send from index 0</Text>
            </Pressable>
            <Pressable
              testID="shield-preview"
              style={styles.button}
              onPress={() => {
                setPreview(null);
                setSendError(null);
                const mine = generation.current;
                const id = ++requested.current;
                const current = () => mine === generation.current && id === requested.current;
                const [network = '', token = ''] = chosen.split('|');
                shield.preview({ network, from: 0, token: token || null, amount }).then(
                  (p) => {
                    console.log('[poc]', `preview ${p.kind} ${p.amount} ${p.symbol} fee<=${p.maxFee}`);
                    if (current()) setPreview(p);
                  },
                  (e) => {
                    console.log('[poc]', `preview failed: ${message(e)}`);
                    if (current()) setSendError(message(e));
                  },
                );
              }}
            >
              <Text style={styles.buttonText}>Preview make private from index 0</Text>
            </Pressable>
            <Pressable testID="gas-sponsor" style={styles.button} onPress={() => setGas(gas === 0 ? 'sponsor' : gas === 'sponsor' ? 'broadcaster' : 0)}>
              <Text style={styles.buttonText}>Private spends: gas from {gas === 0 ? 'index 0' : gas === 'sponsor' ? 'the sponsor' : 'a broadcaster'}</Text>
            </Pressable>
            {/* A check of the engine's Waku client on the phone: a broadcaster for Sepolia's WETH, no transaction. */}
            <Pressable
              testID="broadcaster-find"
              style={styles.button}
              onPress={() => {
                const t = Date.now();
                setFound('Looking…');
                channel.engine
                  .send<{ railgunAddress: string; feePerUnitGas: bigint; expiration: number } | null>({ type: 'findBroadcaster', networkName: RAILGUN_NETWORKS.sepolia!, tokenAddress: RAILGUN_WRAPPED.sepolia! })
                  .then(
                    (b) => {
                      const line = b ? `${b.railgunAddress.slice(0, 14)}… rate ${(Number(b.feePerUnitGas) / 1e18).toFixed(2)}, quote ${Math.round((b.expiration - Date.now()) / 1000)} s` : 'none';
                      console.log('[poc]', `broadcaster ${line} after ${Date.now() - t} ms`);
                      setFound(`${line} · ${((Date.now() - t) / 1000).toFixed(1)} s`);
                    },
                    (e) => setFound(message(e)),
                  );
              }}
            >
              <Text style={styles.buttonText}>Find a Sepolia broadcaster</Text>
            </Pressable>
            {found ? <Text testID="broadcaster-found" style={styles.line}>Broadcaster: {found}</Text> : null}
            {(['unshield', 'transfer'] as const).map((kind) => (
              <Pressable
                key={kind}
                testID={`${kind}-preview`}
                style={styles.button}
                onPress={() => {
                  setPreview(null);
                  setSendError(null);
                  const mine = generation.current;
                  const id = ++requested.current;
                  const current = () => mine === generation.current && id === requested.current;
                  const [network = '', token = ''] = chosen.split('|');
                  spend.preview({ kind, network, from: gas, token: token || null, amount, to }).then(
                    (p) => {
                      console.log('[poc]', `preview ${p.kind} ${p.amount} ${p.symbol} fee<=${p.maxFee}`);
                      if (current()) setPreview(p);
                    },
                    (e) => {
                      console.log('[poc]', `preview failed: ${message(e)}`);
                      if (current()) setSendError(message(e));
                    },
                  );
                }}
              >
                <Text style={styles.buttonText}>{kind === 'unshield' ? 'Preview make public to the address' : 'Preview private send to the 0zk address'}</Text>
              </Pressable>
            ))}
            <Pressable
              testID="swap-preview"
              style={styles.button}
              onPress={() => {
                setPreview(null);
                setSendError(null);
                // A swap has no broadcaster route: never a silent change to index 0, which would link that address.
                if (gas === 'broadcaster') {
                  setSendError('A private swap does not go through a broadcaster. Choose index 0 or the sponsor for its gas.');
                  return;
                }
                const mine = generation.current;
                const id = ++requested.current;
                const current = () => mine === generation.current && id === requested.current;
                const [network = '', token = ''] = chosen.split('|');
                spend.previewSwap({ network, from: gas, sell: token || null, amount }).then(
                  (p) => {
                    console.log('[poc]', `preview ${p.kind} ${p.amount} ${p.symbol} fee<=${p.maxFee}`);
                    if (current()) setPreview(p);
                  },
                  (e) => {
                    console.log('[poc]', `preview failed: ${message(e)}`);
                    if (current()) setSendError(message(e));
                  },
                );
              }}
            >
              <Text style={styles.buttonText}>Preview private swap of the asset (ETH and USDC)</Text>
            </Pressable>
            <Pressable
              testID="public-swap-preview"
              style={styles.button}
              onPress={() => {
                setPreview(null);
                setSendError(null);
                const mine = generation.current;
                const id = ++requested.current;
                const current = () => mine === generation.current && id === requested.current;
                const [network = '', token = ''] = chosen.split('|');
                publicSwap.preview({ network, from: 0, sell: token || null, amount }).then(
                  (p) => {
                    console.log('[poc]', `preview ${p.kind} ${p.amount} ${p.symbol} fee<=${p.maxFee}${p.swap ? ` quote ${p.swap.quote}` : ''}`);
                    if (current()) setPreview(p);
                  },
                  (e) => {
                    console.log('[poc]', `preview failed: ${message(e)}`);
                    if (current()) setSendError(message(e));
                  },
                );
              }}
            >
              <Text style={styles.buttonText}>Preview public swap from index 0 (ETH and USDC)</Text>
            </Pressable>
          </>
        )}
        {sendError && <Text style={styles.error}>{sendError}</Text>}
        {proving && (
          <Text style={styles.line} testID="proving">
            Proving on {proving.network}: {Math.round(proving.progress * 100)}%
          </Text>
        )}
        {preview && (
          <>
            <Text style={styles.mono} testID="send-review">
              {preview.kind === 'send' && `${formatUnits(preview.amount, preview.decimals)} ${preview.symbol} to ${preview.to}`}
              {preview.kind === 'nft' && `Send ${preview.amount} of ${preview.symbol} #${preview.tokenId} (${preview.token}) to ${preview.to}`}
              {preview.kind === 'approve' && `Approve ${formatUnits(preview.amount, preview.decimals)} ${preview.symbol} for ${preview.to}`}
              {preview.kind === 'public-swap' && preview.swap &&
                `Swap ${formatUnits(preview.amount, preview.decimals)} ${preview.symbol} from ${preview.fromAddress} for ${preview.swap.buySymbol}: quote ${formatUnits(preview.swap.quote, preview.swap.buyDecimals)}, at least ${formatUnits(preview.swap.minOut, preview.swap.buyDecimals)}`}
              {preview.kind === 'shield' &&
                `Make ${formatUnits(preview.amount, preview.decimals)} ${preview.symbol} private${preview.token ? '' : ` as W${preview.symbol}`} · RAILGUN fee ${formatUnits(preview.railgunFee ?? '0', preview.decimals)}`}
              {preview.kind === 'unshield' &&
                `Make ${formatUnits(preview.amount, preview.decimals)} ${preview.token ? preview.symbol : `W${preview.symbol}`} public to ${preview.to}${!preview.token ? ` as ${preview.symbol}` : ''} · RAILGUN fee ${formatUnits(preview.railgunFee ?? '0', preview.decimals)}`}
              {preview.kind === 'transfer' && `Send ${formatUnits(preview.amount, preview.decimals)} ${preview.token ? preview.symbol : `W${preview.symbol}`} privately to ${preview.to}`}
              {preview.kind === 'swap' && preview.spend?.swap &&
                `Swap ${formatUnits(preview.amount, preview.decimals)} ${preview.symbol} privately for ${preview.spend.swap.buySymbol}: quote ${formatUnits(preview.spend.swap.quote, preview.spend.swap.buyDecimals)}, at least ${formatUnits(preview.spend.swap.minOut, preview.spend.swap.buyDecimals)} · RAILGUN fee ${formatUnits(preview.railgunFee ?? '0', preview.decimals)} ${preview.symbol}, and 0.25% of what comes back`}
              {preview.kind === 'unshield' || preview.kind === 'transfer' || preview.kind === 'swap' ? preview.fromAddress ? ` · gas from ${preview.fromAddress}, which the chain links to this spend` : preview.spend?.broadcaster ? ` · gas from a RAILGUN broadcaster: its fee ${formatEther(preview.spend.broadcaster.fee)} W${preview.token ? 'ETH' : preview.symbol} from the private balance` : " · gas from Ender's sponsor: no address of yours sends it" : ''}
              {` · fee at most ${formatEther(preview.maxFee)} · on ${preview.network}`}
              {preview.builtIn ? '' : ` · added token ${preview.token}`}
            </Text>
            <Pressable
              testID="send-confirm"
              style={styles.button}
              onPress={() => {
                setPreview(null);
                const mine = generation.current;
                const t = Date.now();
                // A private spend is proved first, then sent as a payment is.
                (preview.kind === 'unshield' || preview.kind === 'transfer' || preview.kind === 'swap' ? spend.send(preview) : preview.kind === 'public-swap' ? publicSwap.send(preview) : send.send(preview)).then(
                  (hash) => console.log('[poc]', `sent ${hash} after ${Date.now() - t}ms`),
                  (e) => {
                    console.log('[poc]', `send failed: ${message(e)}`);
                    if (mine === generation.current) setSendError(message(e));
                  },
                );
              }}
            >
              <Text style={styles.buttonText}>Confirm the send</Text>
            </Pressable>
          </>
        )}
        {txs.transactions.map((t) => (
          <Text key={t.id} style={styles.mono}>
            {t.kind === 'send' ? '' : `${t.kind} `}
            {t.status} {formatUnits(t.amount, t.decimals)} {t.symbol}{t.tokenId ? ` #${t.tokenId}` : ''} {t.hash ? `${t.hash.slice(0, 12)}…` : 'no hash yet'}
          </Text>
        ))}

        <Text style={styles.line} testID="phase">
          Phase: {s.phase}
        </Text>
        {s.error && <Text style={styles.error}>{s.error}</Text>}
        {s.railgunAddress && <Text style={styles.mono}>{s.railgunAddress.slice(0, 18)}…{s.railgunAddress.slice(-8)}</Text>}
        {s.scans.map((n) => (
          <Text key={n.network} style={styles.line} testID={`scan-${n.network}`}>
            {n.network}: {n.status}
            {n.status === 'scanning' ? ` ${Math.round(n.progress * 100)}%` : ''}
            {n.checkedAt ? '' : ' · not checked yet'}
            {n.error ? ` · ${n.error}` : ''}
            {etaText(n.readyAt, Date.now()) ? ` · ${etaText(n.readyAt, Date.now())}` : ''}
            {n.txidPaused ? ' · proof sync paused' : ''}
          </Text>
        ))}
        {(s.phase === 'syncing' || s.phase === 'ready') && (
          <Pressable testID="private-refresh" style={styles.button} onPress={() => void balances.refresh().catch(() => {})}>
            <Text style={styles.buttonText}>Refresh private balances</Text>
          </Pressable>
        )}
        {s.balances.map((b) => (
          <Text key={`${b.network}:${b.bucket}:${b.token}`} style={styles.mono}>
            {b.network} {b.symbol} {b.amount} · {b.bucket}
            {b.builtIn ? '' : ` · added ${b.token.slice(0, 10)}…`}
          </Text>
        ))}
        <Text testID="token-discovery" style={styles.line}>
          Token discovery: {discovery.phase}
          {Object.entries(discovery.errors).map(([n, e]) => ` · ${n}: ${e.slice(0, 80)}`).join('')}
        </Text>
        <Text testID="nft-discovery" style={styles.line}>
          NFTs: {nftList.phase} · {nftList.nfts.length}
          {nftList.refreshing ? ' · refreshing' : ''} · discovery {nftScan.phase}
          {Object.entries(nftScan.errors).map(([n, e]) => ` · ${n}: ${e.slice(0, 80)}`).join('')}
        </Text>
        {nftList.phase === 'ready' && (
          <Pressable testID="nft-scan" style={styles.button} onPress={() => void Promise.all([nftDiscovery.scan(), nfts.refresh()]).catch(() => {})}>
            <Text style={styles.buttonText}>Look for NFTs</Text>
          </Pressable>
        )}
        {nftList.nfts.map((x) => {
          const image = nftImages.icon(x.image);
          const network = nets.networks.find((n) => n.chainId === x.chainId);
          return (
            <View key={`${x.chainId}:${x.contract}:${x.tokenId}:${x.owner}`} style={styles.wrap}>
              {image && !image.startsWith('data:image/svg') ? <Image testID={`nft-image-${x.tokenId}`} source={{ uri: image }} style={{ width: 48, height: 48 }} /> : null}
              <Text testID={`nft-${x.tokenId}`} style={styles.mono}>
                {x.collection ?? 'No name'} #{x.tokenId} · {x.name ?? 'no name'}
                {x.metadata ? '' : ' · metadata did not come'} · {x.standard} ×{x.balance} · {network?.shortName ?? x.chainId} · {x.owner.slice(0, 8)}…{image ? ' · image' : ''}
              </Text>
              {network && (
                <Pressable
                  testID={`nft-send-${x.tokenId}`}
                  style={styles.chip}
                  onPress={() => {
                    setPreview(null);
                    setSendError(null);
                    const mine = generation.current;
                    const id = ++requested.current;
                    const current = () => mine === generation.current && id === requested.current;
                    // To the send form's address; an ERC-1155's count is its amount.
                    nfts.preview({ network: network.key, from: 0, to, contract: x.contract, tokenId: x.tokenId, amount: amount || '1' }).then(
                      (p) => {
                        console.log('[poc]', `preview ${p.kind} ${p.amount} ${p.symbol} #${p.tokenId} fee<=${p.maxFee}`);
                        if (current()) setPreview(p);
                      },
                      (e) => {
                        console.log('[poc]', `preview failed: ${message(e)}`);
                        if (current()) setSendError(message(e));
                      },
                    );
                  }}
                >
                  <Text style={styles.mono}>Send to the address</Text>
                </Pressable>
              )}
              <Pressable testID={`nft-hide-${x.tokenId}`} style={styles.chip} onPress={() => void nfts.hide(x.chainId, x.contract, x.tokenId).catch(() => {})}>
                <Text style={styles.mono}>Hide</Text>
              </Pressable>
            </View>
          );
        })}
        <Text testID="private-activity" style={styles.line}>
          Private activity: {activity.items.length}
          {Object.entries(activity.errors).map(([n, e]) => ` · ${n}: ${e}`).join('')}
        </Text>
        {activity.items.slice(0, 10).map((a) => (
          <Text key={`${a.network}:${a.txid}`} style={styles.mono}>
            {a.network} {a.kind} {a.time ? new Date(a.time).toISOString().slice(0, 16) : 'time unknown'}
            {[
              ...a.received.map((m) => ` +${m.amount} ${tokenText(m)}${m.address ? ` (the sender says: from ${m.address})` : ''}`),
              ...a.sent.map((m) => ` −${m.amount} ${tokenText(m)}`),
              ...a.unshielded.map((m) => ` −${m.amount} ${tokenText(m)} public`),
            ].join('')}
            {a.nfts ? ' · NFTs too (not shown)' : ''}
          </Text>
        ))}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#071410' },
  body: { padding: 24, paddingTop: 64, gap: 12 },
  title: { color: '#e8f1ee', fontSize: 22, fontWeight: '600' },
  line: { color: '#b9c9c3', fontSize: 15 },
  mono: { color: '#e8f1ee', fontFamily: 'monospace', fontSize: 14 },
  error: { color: '#ff8a80', fontSize: 15 },
  input: { borderColor: '#2b3d37', borderWidth: 1, borderRadius: 8, padding: 12, color: '#e8f1ee' },
  button: { backgroundColor: '#3ddc97', borderRadius: 8, padding: 14, alignItems: 'center' },
  buttonText: { color: '#071410', fontWeight: '600', fontSize: 16 },
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { borderColor: '#2b3d37', borderWidth: 1, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8 },
  chipOn: { borderColor: '#3ddc97' },
});
