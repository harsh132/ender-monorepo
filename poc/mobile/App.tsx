import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { SEPOLIA, createBalances } from '@ender/sdk';
import { useBalances } from '@ender/react';

import { EngineHost, channel } from './src/engine';
import { openSql } from './src/sql';

const RPC = process.env.EXPO_PUBLIC_SEPOLIA_RPC ?? '';

// The SDK service lives at module scope, outside React: the same service runs in the
// extension's offscreen document, where React does not render.
const balances = createBalances({
  openSql,
  engine: channel.engine,
  network: SEPOLIA,
  rpcUrl: RPC,
  log: (level, message) => (level === 'error' ? console.error : console.log)('[engine]', message.slice(0, 400)),
});

// One logcat line per phase or source change, for the timing check: the cached balances
// must show before the engine scan.
let last = '';
balances.subscribe(() => {
  const s = balances.getState();
  const line = `${s.phase} source=${s.source} rows=${s.balances.length}`;
  if (line !== last) console.log('[poc]', (last = line));
});

const isHermes = (globalThis as { HermesInternal?: unknown }).HermesInternal != null;

export default function App() {
  const s = useBalances(balances);
  const [phrase, setPhrase] = useState('');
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

        {(s.phase === 'locked' || s.phase === 'error') && (
          <>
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
            <Pressable testID="open" style={styles.button} onPress={() => balances.open(phrase)}>
              <Text style={styles.buttonText}>Open</Text>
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
