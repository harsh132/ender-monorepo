import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { SEPOLIA, appDbKeyFrom, createAccounts, createBalances, createNetworks, createSession, createVault, openAppDb, type NetworkDraft } from '@ender/sdk';
import { useBalances, useStore } from '@ender/react';

import { EngineHost, channel } from './src/engine';
import { canQuickUnlock, gate } from './src/gate';
import { secrets } from './src/secrets';
import { deleteSql, openSql } from './src/sql';

const RPC = process.env.EXPO_PUBLIC_SEPOLIA_RPC ?? '';

// The SDK service lives at module scope, outside React: the same service runs in the
// extension's offscreen document, where React does not render.
const balances = createBalances({
  engine: channel.engine,
  network: SEPOLIA,
  rpcUrl: RPC,
  log: (level, message) => (level === 'error' ? console.error : console.log)('[engine]', message.slice(0, 400)),
});

// The vault holds the phrase; the password opens it, or the fingerprint (quick unlock).
const vault = createVault({ secrets, gate });
vault.load().catch(() => {});

// At each unlock the session opens the wallet database and gives it to the address book and the
// balances; at each lock it closes them.
const accounts = createAccounts();
const session = createSession({ vault, openSql, deleteSql, services: [accounts, balances] });

// The network list is in the app database, which opens at start, before any unlock: its random key
// is in the Keystore, which opens without the password.
const networks = createNetworks({ rpcOverrides: RPC ? { sepolia: [RPC] } : {} });
appDbKeyFrom(secrets)
  .then((key) => openAppDb(openSql, key))
  .then((db) => networks.open(db))
  .catch((e) => console.log('[poc]', `app database failed: ${e instanceof Error ? e.message : String(e)}`));
networks.subscribe(() => {
  const n = networks.getState();
  console.log('[poc]', `network ${n.active.key} ${n.phase} n=${n.networks.length}`);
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

// One logcat line per phase or source change, for the timing check: the cached balances
// must show before the engine scan.
let last = '';
balances.subscribe(() => {
  const s = balances.getState();
  const line = `${s.phase} source=${s.source} rows=${s.balances.length}`;
  if (line !== last) console.log('[poc]', (last = line));
});

// Each engine document says when it is ready: at start, and after each restart (each lock).
channel.engine.onEvent((e) => {
  if (e.event === 'ready') console.log('[poc]', 'engine ready');
});

const isHermes = (globalThis as { HermesInternal?: unknown }).HermesInternal != null;

export default function App() {
  const s = useBalances(balances);
  const v = useStore(vault);
  const sess = useStore(session);
  const book = useStore(accounts);
  const nets = useStore(networks);
  const custom = nets.networks.find((n) => !n.builtIn);
  const [label, setLabel] = useState('');
  const [phrase, setPhrase] = useState('');
  const [password, setPassword] = useState('');
  const [quickPassword, setQuickPassword] = useState('');
  const busy = s.phase === 'opening' || s.phase === 'syncing';

  return (
    <View style={styles.root}>
      <StatusBar style="light" />
      <EngineHost />
      <ScrollView contentContainerStyle={styles.body}>
        <Text style={styles.title}>Ender SDK POC</Text>
        <Text style={styles.line} testID="runtime">
          Runtime: {isHermes ? 'Hermes' : 'not Hermes'} · Poseidon: {s.msPerHash == null ? '…' : `${s.msPerHash.toFixed(2)} ms/hash`}
        </Text>
        {!RPC && <Text style={styles.error}>EXPO_PUBLIC_SEPOLIA_RPC is not set.</Text>}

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
              session.reset().then(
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
          Network: {nets.active.key} · {nets.phase} · {nets.networks.length} networks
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

        <Text style={styles.line} testID="phase">
          Phase: {s.phase}
          {busy && s.scan ? ` · ${s.scan.status} ${Math.round(s.scan.progress * 100)}%` : ''}
        </Text>
        {s.error && <Text style={styles.error}>{s.error}</Text>}
        {s.railgunAddress && <Text style={styles.mono}>{s.railgunAddress.slice(0, 18)}…{s.railgunAddress.slice(-8)}</Text>}
        <Text style={styles.line} testID="source">
          Source: {s.source ?? '—'}
        </Text>
        {s.balances.map((b) => (
          <Text key={`${b.bucket}:${b.token}`} style={styles.mono}>
            {b.symbol} {b.amount} · {b.bucket}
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
});
