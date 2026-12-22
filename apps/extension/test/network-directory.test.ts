import { expect, test } from 'bun:test';

import { networkLabel, rpcPrivacy } from '../src/network-directory';
import { mergeChainDirectory } from '@ender/sdk';
import { bundledDirectory, parseDirectory, searchDirectory } from '../src/network-directory';
import { networkDraftOf } from '../src/wallet/adapt';

const parse = (data: unknown) => parseDirectory(mergeChainDirectory(data, data));

test('built-in results are searchable, respect testnet settings and use public HTTPS providers', () => {
  const find = (term: string, tests = false) => searchDirectory(bundledDirectory, term, new Set([8453]), tests);
  expect(find('Base')).toEqual([]);
  expect(find('Base', true).map((n) => n.chainId)).toEqual([84532]);
  expect(find('optimism')[0]?.chainId).toBe(10);
  const bnb = find('bsc').find((n) => n.chainId === 56)!;
  expect(new Set(bnb.rpcs.map(({ url }) => new URL(url).host)).size).toBeGreaterThan(1);
  expect(new Set(bundledDirectory.map((n) => n.chainId)).size).toBe(bundledDirectory.length);
  for (const n of bundledDirectory) {
    expect(n.bundled).toBe(true);
    const [entry] = parse([{ ...n, rpc: n.rpcs, nativeCurrency: { symbol: n.symbol, decimals: n.decimals } }]);
    expect(entry?.rpcs).toEqual(n.rpcs);
  }
});

const chain = {
  name: 'Base', chainId: 8453, isTestnet: false, nativeCurrency: { symbol: 'ETH', decimals: 18 },
  rpc: ['https://mainnet.base.org', { url: 'https://mainnet.base.org/' }, { url: 'https://other.example/rpc', tracking: 'limited' }],
  explorers: [{ url: 'https://scan.example' }, { url: 'https://basescan.org', standard: 'EIP3091' }],
};

test('directory keeps usable unique providers and prefers the standard explorer', () => {
  expect(parse([chain, chain])).toMatchObject([{
    name: 'Base', chainId: 8453, symbol: 'ETH', decimals: 18, explorer: 'https://basescan.org/',
    rpcs: [{ url: 'https://mainnet.base.org/', tracking: 'unspecified' }, { url: 'https://other.example/rpc', tracking: 'limited' }],
  }]);
});

test('ignore malformed, retired or flagged chains, key templates and private endpoints', () => {
  const invalid = [
    { status: 'deprecated' }, { redFlags: ['reusedChainId'] },
    { nativeCurrency: { decimals: 37, symbol: 'BAD' } }, { chainId: 0 },
    { rpc: [null, 'wss://example.org', 'https://rpc.example/${API_KEY}', 'http://example.org', 'https://localhost/',
      'https://127.0.0.1/', 'https://user@example.org/', 'https://rpc.example?token=example', 'https://host.local'] },
  ];
  expect(() => parse([null, ...invalid.map((item) => ({ ...chain, ...item }))])).toThrow();
  expect(() => parse({})).toThrow();
});

test('local search matches ID, aliases and symbols, excluding added chains and disabled testnets', () => {
  const list = parse([chain, {
    ...chain, name: 'OP Mainnet', chainSlug: 'optimism', chainId: 10,
  }, {
    ...chain, name: 'Trial', isTestnet: true, chainId: 200, nativeCurrency: { symbol: 'Trial', decimals: 6 },
  }]);
  const find = (q: string, tests = false) => searchDirectory(list, q, new Set([8453]), tests).map((n) => n.chainId);
  expect(find('base')).toEqual([]);
  expect(find('10')).toEqual([10]);
  expect(find(' opTiMism ')).toEqual([10]);
  expect(find('eth')).toEqual([10]);
  expect(find('')).toEqual([10]);
  expect(find('trial', true)).toEqual([200]);
  const draft = networkDraftOf({ ...list[2]!, rpcUrl: 'https://rpc.example/' });
  expect(draft.isTestnet).toBe(true);
  expect(draft.nativeCurrency.decimals).toBe(6);
});

test('network labels use chain identity and the local endpoint independently of preinstallation', () => {
  const label = (chainId: number, rpcHost = 'rpc.example', isTestnet = false) => networkLabel({ chainId, rpcHost, isTestnet });
  expect(label(1)).toBe('Mainnet');
  expect(label(56)).toBe('Mainnet');
  expect(label(11155111, 'rpc.example', true)).toBe('Testnet');
  expect(label(31337)).toBe('Local network');
  expect(label(999999, 'localhost:8545')).toBe('Local network');
  expect(label(999999)).toBe('Custom network');
});
test('RPC warnings follow the transport and distinguish local nodes from similarly named hosts', () => {
  expect(rpcPrivacy('nym', 'http://127.0.0.1:8545')).toContain('local node');
  expect(rpcPrivacy('nox', 'https://localhost.example')).toContain('through Nox');
  expect(rpcPrivacy('nym')).toContain('through Nym');
  expect(rpcPrivacy('direct')).toContain('sees your IP address');
});
