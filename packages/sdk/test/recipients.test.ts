// `bun test` in packages/sdk: recipients as typed or scanned, and a name's route (offline; the live ENS reads are in docs/research).
import { expect, test } from 'bun:test';

import { checkAddress, isName, normalizeName, parseScan, routeForName, type NameLookups } from '../src';

const VITALIK = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
const ZK = `0zk1${'q'.repeat(100)}`;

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
  expect(parseScan(`ethereum:${VITALIK}@137?value=1e18`)).toEqual({ kind: 'address', address: VITALIK, chainId: 137 });
  expect(parseScan(`ETHEREUM:pay-${VITALIK.toLowerCase()}/transfer?address=0x1`)).toEqual({ kind: 'address', address: VITALIK, chainId: null });
  expect(parseScan('ethereum:vitalik.eth').kind).toBe('unknown');
  expect(parseScan(VITALIK.toLowerCase())).toEqual({ kind: 'address', address: VITALIK, chainId: null });
  expect(parseScan(VITALIK.replace('dA6', 'Da6')).kind).toBe('unknown');
  // A 0zk address in lower or upper case (QR's alphanumeric mode); mixed case is no bech32m.
  expect(parseScan(ZK)).toEqual({ kind: 'shielded', address: ZK });
  expect(parseScan(ZK.toUpperCase())).toEqual({ kind: 'shielded', address: ZK });
  expect(parseScan(`0zk1Q${'q'.repeat(99)}`).kind).toBe('unknown');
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
