// `bun test` in packages/sdk: recipients as typed or scanned, and a name's route (offline; the live ENS reads are in docs/research).
import { expect, test } from 'bun:test';

import { Interface, ZeroAddress, makeError } from 'ethers';

import { BUILT_IN_NETWORKS, checkAddress, isName, nameLookups, normalizeName, parseScan, reverseName, routeForName, type EnsProvider, type NameLookups } from '../src';

const VITALIK = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
const ZK = `0zk1${'q'.repeat(123)}`;

test('recipients: an address is taken with its checksum or with none', () => {
  expect(checkAddress(` ${VITALIK.toLowerCase()} `)).toEqual({ valid: true, checksummed: VITALIK });
  expect(checkAddress(VITALIK)).toEqual({ valid: true, checksummed: VITALIK });
  // One changed case: the checksum does not match.
  expect(checkAddress(VITALIK.replace('dA6', 'Da6')).valid).toBe(false);
  expect(checkAddress('0x1234').valid).toBe(false);
  expect(checkAddress('').valid).toBe(false);
});

test('recipients: a scanned code', () => {
  const wc = 'wc:7f6e504bfad60b485450578e05678ed3e8e8c4751d3c6160be17160d63ec90f9@2?relay-protocol=irn&symKey=587d5484ce2a2a6ee3ba1962fdd7e8588e06200c46823bd18fbd67def96ad303';
  expect(parseScan(wc)).toEqual({ kind: 'walletconnect', uri: wc });
  expect(parseScan('WC:abc@2?x=1')).toEqual({ kind: 'walletconnect', uri: 'WC:abc@2?x=1' });
  expect(parseScan(`ethereum:${VITALIK}@137?value=1e18`)).toEqual({ kind: 'address', address: VITALIK, chainId: 137, token: null });
  expect(parseScan(`ETHEREUM:pay-${VITALIK.toLowerCase()}`)).toEqual({ kind: 'address', address: VITALIK, chainId: null, token: null });
  // A token payment: the target is the token, the recipient is `address` (EIP-681's ERC-20 example).
  const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
  expect(parseScan(`ethereum:${USDC}@1/transfer?address=${VITALIK}&uint256=1e6`)).toEqual({ kind: 'address', address: VITALIK, chainId: 1, token: USDC });
  for (const bad of [
    `ethereum:${USDC}/transfer?address=0x1`, // a recipient that is no address
    `ethereum:${USDC}/transfer?uint256=1`, // no recipient
    `ethereum:${USDC}/transfer?address=${VITALIK}&address=${USDC}`, // two
    `ethereum:${USDC}/approve?address=${VITALIK}&uint256=1`, // another function
    `ethereum:${VITALIK}@137abc`, // not the grammar
    `ethereum:${VITALIK}@0`,
    `ethereum:${VITALIK}@9007199254740993`, // no safe integer
    `ethereum:${VITALIK}@foo`,
    'ethereum:vitalik.eth', // a name
  ])
    expect(parseScan(bad).kind).toBe('unknown');
  expect(parseScan(VITALIK.toLowerCase())).toEqual({ kind: 'address', address: VITALIK, chainId: null, token: null });
  expect(parseScan(VITALIK.replace('dA6', 'Da6')).kind).toBe('unknown');
  // A 0zk address in lower or upper case (QR's alphanumeric mode); mixed case is no bech32m.
  expect(parseScan(ZK)).toEqual({ kind: 'shielded', address: ZK });
  expect(parseScan(ZK.toUpperCase())).toEqual({ kind: 'shielded', address: ZK });
  expect(parseScan(`0zk1Q${'q'.repeat(122)}`).kind).toBe('unknown');
  expect(parseScan('   ').kind).toBe('unknown');
  expect(parseScan('hello').kind).toBe('unknown');
});

test('recipients: what is a name', () => {
  expect(isName('vitalik.eth')).toBe(true);
  expect(isName('polite-map-238.ender.my')).toBe(true);
  for (const no of ['vitalik', VITALIK, ZK, '.eth', 'a.', 'a b.eth']) expect(isName(no)).toBe(false);
  expect(normalizeName(' Vitalik.ETH ')).toBe('vitalik.eth');
  expect(normalizeName('a\u0000b.eth')).toBeNull();
});

/** Lookups that count their calls. */
const lookups = (railgun: () => Promise<string | null>, address: () => Promise<string | null>) => {
  const calls: string[] = [];
  const l: NameLookups = {
    railgun: () => (calls.push('railgun'), railgun()),
    address: () => (calls.push('address'), address()),
  };
  return { l, calls };
};

test("recipients: a name's route", async () => {
  // Another name asks for both at once; the 0zk wins where it can be paid.
  let x = lookups(async () => ZK, async () => VITALIK);
  expect(await routeForName('a.eth', x.l, () => true)).toEqual({ kind: 'private', address: ZK });
  expect(x.calls).toEqual(['address', 'railgun']);
  expect(await routeForName('a.eth', x.l, () => false)).toEqual({ kind: 'public', address: VITALIK });

  // A name of Ender's asks for its 0zk alone, and for an address only when the 0zk cannot be paid.
  x = lookups(async () => ZK, async () => VITALIK);
  expect(await routeForName('a.ender.my', x.l, () => true)).toEqual({ kind: 'private', address: ZK });
  expect(x.calls).toEqual(['railgun']);
  expect(await routeForName('a.ender.my', x.l, async () => false)).toEqual({ kind: 'public', address: VITALIK });
  expect(x.calls).toEqual(['railgun', 'railgun', 'address']);

  // A failed 0zk lookup throws: never a public payment instead.
  x = lookups(async () => Promise.reject(new Error('gateway down')), async () => VITALIK);
  await expect(routeForName('a.eth', x.l, () => true)).rejects.toThrow('gateway down');
  // No record: unresolved.
  x = lookups(async () => null, async () => null);
  expect(await routeForName('a.eth', x.l, () => true)).toEqual({ kind: 'unresolved' });
  // A failed address lookup when the 0zk wins is not unhandled.
  x = lookups(async () => ZK, async () => Promise.reject(new Error('rpc down')));
  expect(await routeForName('a.eth', x.l, () => true)).toEqual({ kind: 'private', address: ZK });
});

/**
 * A resolver for `nameLookups`, in memory: `records` by function signature and argument, each a
 * value or an Error (a revert). `profiles`: what its ERC-165 says that it has (`supports`: an Error
 * for a revert, or a raw answer); `wildcard`: ENSIP-10.
 */
const fakeEns = (o: { records: Record<string, unknown>; profiles?: string[]; supports?: Error | string; wildcard?: boolean; none?: boolean }) => {
  const iface = new Interface([
    'function supportsInterface(bytes4 id) view returns (bool)',
    'function addr(bytes32 node) view returns (address)',
    'function addr(bytes32 node, uint256 coinType) view returns (bytes)',
    'function text(bytes32 node, string key) view returns (string)',
    'function resolve(bytes name, bytes data) view returns (bytes)',
  ]);
  const ids: Record<string, string> = { '0x3b3b57de': 'addr(bytes32)', '0xf1cb7e06': 'addr(bytes32,uint256)', '0x59d1d43c': 'text(bytes32,string)' };
  const asked: string[] = [];
  const answer = (data: string): string => {
    const tx = iface.parseTransaction({ data })!;
    const revert = () => makeError('execution reverted', 'CALL_EXCEPTION', { action: 'call', data: '0x', reason: null, transaction: { data }, invocation: null, revert: null });
    if (tx.name === 'supportsInterface' && o.supports instanceof Error) throw revert();
    if (tx.name === 'supportsInterface' && o.supports !== undefined) return o.supports;
    if (tx.name === 'supportsInterface') return iface.encodeFunctionResult(tx.fragment, [(o.profiles ?? Object.values(ids)).includes(ids[tx.args[0]] ?? '')]);
    const key = tx.fragment.format() === 'addr(bytes32,uint256)' ? `${tx.fragment.format()}:${tx.args[1]}` : tx.fragment.format() === 'text(bytes32,string)' ? `text:${tx.args[1]}` : tx.fragment.format();
    asked.push(key);
    const v = o.records[key];
    if (v instanceof Error) throw revert();
    if (v === undefined) return iface.encodeFunctionResult(tx.fragment, [tx.fragment.outputs[0]!.type === 'address' ? ZeroAddress : tx.fragment.outputs[0]!.type === 'string' ? '' : '0x']);
    return iface.encodeFunctionResult(tx.fragment, [v]);
  };
  const provider: EnsProvider = {
    getResolver: async () => (o.none ? null : ({ address: '0x00000000000000000000000000000000000000e5', supportsWildcard: async () => !!o.wildcard } as never)),
    call: async (tx) => {
      const data = String(tx.data);
      if (!o.wildcard || data.startsWith(iface.getFunction('supportsInterface')!.selector)) return answer(data);
      const outer = iface.parseTransaction({ data })!;
      return iface.encodeFunctionResult('resolve', [answer(outer.args[1])]);
    },
    destroy: () => {},
  };
  return { open: () => provider, asked };
};

const ETH = BUILT_IN_NETWORKS.find((n) => n.chainId === 1)!;
const OTHER = '0x2211d1D0020DAEA8039E46Cf1367962070d77DA9';
const coin = (chainId: number) => `addr(bytes32,uint256):${0x80000000 + chainId}`;

test('recipients: name lookups read the exact records, and a failed one throws', async () => {
  const fail = new Error('revert');
  // A 0zk record whose call reverts: the lookup throws, and the route never falls back to a public address.
  let ens = fakeEns({ records: { 'text:org.railgun': fail, 'addr(bytes32)': VITALIK } });
  const lookups = nameLookups(ETH, 'a.eth', 1, ens.open);
  await expect(lookups.railgun()).rejects.toThrow();
  await expect(routeForName('a.eth', lookups, () => true)).rejects.toThrow();
  // The same through a wildcard (ENSIP-10) resolver.
  ens = fakeEns({ wildcard: true, records: { 'text:org.railgun': fail } });
  await expect(nameLookups(ETH, 'a.eth', 1, ens.open).railgun()).rejects.toThrow();
  ens = fakeEns({ wildcard: true, records: { 'text:org.railgun': ZK } });
  expect(await nameLookups(ETH, 'a.eth', 1, ens.open).railgun()).toBe(ZK);
  // A failed or malformed profile check is a failure too, not "no profile": never a public route.
  for (const supports of [fail, '0x01', `0x${'00'.repeat(31)}02`]) {
    ens = fakeEns({ supports, records: { 'text:org.railgun': ZK, 'addr(bytes32)': VITALIK } });
    await expect(nameLookups(ETH, 'a.eth', 1, ens.open).railgun()).rejects.toThrow();
    await expect(routeForName('a.eth', nameLookups(ETH, 'a.eth', 1, ens.open), () => true)).rejects.toThrow();
  }
  // No text profile, no resolver, an empty record: none.
  expect(await nameLookups(ETH, 'a.eth', 1, fakeEns({ profiles: ['addr(bytes32)'], records: { 'text:org.railgun': fail } }).open).railgun()).toBeNull();
  expect(await nameLookups(ETH, 'a.eth', 1, fakeEns({ none: true, records: {} }).open).railgun()).toBeNull();
  expect(await nameLookups(ETH, 'a.eth', 1, fakeEns({ records: {} }).open).railgun()).toBeNull();

  // Ethereum: `addr(node)`. Another chain: its own coin type, else the default; never Ethereum's.
  expect(await nameLookups(ETH, 'a.eth', 1, fakeEns({ records: { 'addr(bytes32)': VITALIK } }).open).address()).toBe(VITALIK);
  ens = fakeEns({ records: { 'addr(bytes32)': VITALIK, [coin(42161)]: OTHER.toLowerCase(), [coin(0)]: VITALIK.toLowerCase() } });
  expect(await nameLookups(ETH, 'a.eth', 42161, ens.open).address()).toBe(OTHER);
  expect(await nameLookups(ETH, 'a.eth', 10, ens.open).address()).toBe(VITALIK);
  expect(await nameLookups(ETH, 'a.eth', 10, fakeEns({ records: { 'addr(bytes32)': VITALIK } }).open).address()).toBeNull();
  // Chain 60 is chain 60 (0x8000003c), not Ethereum's coin type 60.
  ens = fakeEns({ records: { [coin(60)]: OTHER.toLowerCase(), [coin(0)]: VITALIK.toLowerCase() } });
  expect(await nameLookups(ETH, 'a.eth', 60, ens.open).address()).toBe(OTHER);
  expect(ens.asked).toEqual([coin(60)]);
  // A zero record for the chain is none: the default answers.
  ens = fakeEns({ records: { [coin(42161)]: ZeroAddress, [coin(0)]: VITALIK.toLowerCase() } });
  expect(await nameLookups(ETH, 'a.eth', 42161, ens.open).address()).toBe(VITALIK);
  // A name of Ender's has no default.
  ens = fakeEns({ records: { [coin(0)]: VITALIK.toLowerCase() } });
  expect(await nameLookups(ETH, 'a.ender.my', 42161, ens.open).address()).toBeNull();
  // A record that is no EVM address (a 32-byte one, zero or not), and a revert: errors.
  await expect(nameLookups(ETH, 'a.eth', 42161, fakeEns({ records: { [coin(42161)]: `0x${'00'.repeat(32)}`, [coin(0)]: VITALIK.toLowerCase() } }).open).address()).rejects.toThrow();
  await expect(nameLookups(ETH, 'a.eth', 42161, fakeEns({ records: { [coin(42161)]: `0x${'11'.repeat(32)}` } }).open).address()).rejects.toThrow();
  await expect(nameLookups(ETH, 'a.eth', 42161, fakeEns({ records: { [coin(42161)]: fail } }).open).address()).rejects.toThrow();
  // A resolver with no multicoin profile (an old one) has no address for another chain.
  expect(await nameLookups(ETH, 'a.eth', 42161, fakeEns({ profiles: ['addr(bytes32)', 'text(bytes32,string)'], records: { [coin(42161)]: fail } }).open).address()).toBeNull();
});

test('reverse ENS is optional, public only and checked for the payment chain', async () => {
  const nets = { networks: [ETH] };
  let closed = 0;
  const open = () => ({
    ...fakeEns({ records: { [coin(42161)]: OTHER } }).open(),
    lookupAddress: async () => 'Mira.eth',
    destroy: () => { closed++; },
  });
  expect(await reverseName(nets, ZK, 1, open)).toBeNull();
  expect(closed).toBe(0);
  expect(await reverseName(nets, VITALIK, 1, open)).toBe('mira.eth');
  expect(closed).toBe(1);
  expect(await reverseName(nets, VITALIK, 42161, open)).toBeNull();
  expect(await reverseName(nets, OTHER, 42161, open)).toBe('mira.eth');
  expect(closed).toBe(5);
  const noMatch = () => ({ ...open(), lookupAddress: async () => null });
  expect(await reverseName(nets, VITALIK, 1, noMatch)).toBeNull();
  const failure = () => ({ ...open(), lookupAddress: async () => { throw new Error('offline'); } });
  await expect(reverseName(nets, VITALIK, 1, failure)).rejects.toThrow('offline');
  expect(closed).toBe(7);
  await expect(reverseName({ networks: [] }, VITALIK, 1, open)).rejects.toThrow('Ethereum network');
});
