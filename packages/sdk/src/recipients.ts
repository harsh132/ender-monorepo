import { Interface, dnsEncode, ensNormalize, getAddress, isAddress, isHexString, namehash, type AbstractProvider } from 'ethers';

import { RAILGUN_NETWORKS, type NetworkInfo, type NetworksState } from './networks';
import { providerFor } from './rpc';

/**
 * A recipient as the user types or scans it: Ender's `wallet/address.ts`, `scan/parse-scan.ts` and
 * `ens/name-recipient.ts`, without viem (ethers resolves ENS, CCIP-Read too, through the transport).
 */

export type AddressCheck = { valid: true; checksummed: string } | { valid: false; reason: string };

/**
 * A 0x address, given only in a form that has its checksum or none (all lower or upper case). A
 * mixed-case address with a bad checksum is refused: that is how a changed character shows.
 */
export const checkAddress = (input: string): AddressCheck => {
  const text = input.trim();
  if (text.length === 0) return { valid: false, reason: 'Enter an address.' };
  if (!text.startsWith('0x') || text.length !== 42) return { valid: false, reason: 'An Ethereum address is 42 characters starting with 0x.' };
  if (!isAddress(text)) return { valid: false, reason: 'Invalid address, or its checksum does not match.' };
  return { valid: true, checksummed: getAddress(text) };
};

/** A RAILGUN address: `0zk1` and 123 bech32m characters, by its shape. The length is fixed: a form must not take a part of one that is still typed. The engine checks it in full at the spend. */
export const RAILGUN_ADDRESS = /^0zk1[02-9ac-hj-np-z]{123}$/;

export type ScanResult =
  | { kind: 'walletconnect'; uri: string }
  /**
   * A public EVM address. `chainId` only when the code gave one. `token`: the ERC-20 contract of a
   * `transfer` code (the address is then its `address` parameter, the recipient); null for the
   * network's currency.
   */
  | { kind: 'address'; address: string; chainId: number | null; token: string | null }
  | { kind: 'shielded'; address: string }
  | { kind: 'unknown'; reason: string };

/**
 * EIP-681: `ethereum:[pay-]<0x target>[@<chainId>][/<function>][?<parameters>]`, the whole text. The
 * amount (`value`, `uint256`) is not read: it is in base units, and a wrong conversion is a wrong
 * payment, so the user types it. A name as the target is refused: a payment code must not need one.
 */
const EIP_681 = /^ethereum:(?:pay-)?(0x[0-9a-f]{40})(?:@([1-9][0-9]*))?(?:\/([a-z_][a-z0-9_]*))?(?:\?([^#]*))?$/i;

/** An EIP-681 code, or the reason it is not one that Ender can pay. */
const payment = (m: RegExpExecArray): ScanResult => {
  const [, target, chain, fn, query] = m;
  const unknown = (reason: string): ScanResult => ({ kind: 'unknown', reason });
  const contract = checkAddress(target!);
  if (!contract.valid) return unknown(`That payment code's address is not valid: ${contract.reason}`);
  const chainId = chain ? Number(chain) : null;
  if (chainId !== null && !Number.isSafeInteger(chainId)) return unknown('That payment code names a network that does not exist.');
  if (!fn) return { kind: 'address', address: contract.checksummed, chainId, token: null };
  // A token payment: the target is the token's contract, and the recipient is a parameter.
  if (fn !== 'transfer') return unknown(`That payment code calls "${fn}" on a contract, which Ender does not do.`);
  const to = new URLSearchParams(query ?? '').getAll('address');
  if (to.length !== 1) return unknown('That token payment code does not name one recipient.');
  const recipient = checkAddress(to[0]!);
  if (!recipient.valid) return unknown(`That token payment code's recipient is not valid: ${recipient.reason}`);
  return { kind: 'address', address: recipient.checksummed, chainId, token: contract.checksummed };
};

/**
 * What a QR code's text is. The schemes match in any case (QR's alphanumeric mode is upper case
 * only); the payload's case is kept, as it carries the address's checksum.
 */
export const parseScan = (raw: string): ScanResult => {
  const text = raw.trim();
  if (text.length === 0) return { kind: 'unknown', reason: 'That code is empty.' };
  // First: a pairing URI has a `?` and an `@`, which a looser test could read as a payment.
  if (/^wc:/i.test(text)) return { kind: 'walletconnect', uri: text };
  // Bech32m is all lower or all upper case.
  const lower = text.toLowerCase();
  if ((text === lower || text === text.toUpperCase()) && RAILGUN_ADDRESS.test(lower)) return { kind: 'shielded', address: lower };
  if (/^ethereum:/i.test(text)) {
    const m = EIP_681.exec(text);
    return m ? payment(m) : { kind: 'unknown', reason: 'That payment code is not one that Ender can read (it may name a name, not an address).' };
  }
  if (/^0x/i.test(text)) {
    const address = checkAddress(text);
    return address.valid ? { kind: 'address', address: address.checksummed, chainId: null, token: null } : { kind: 'unknown', reason: address.reason };
  }
  return { kind: 'unknown', reason: 'That is not an address or an app connection code.' };
};

/** The end of the names that Ender gives (`<name>.ender.my`). */
const ENDER_SUFFIX = '.ender.my';

/** Whether a recipient field holds a name, not an address. */
export const isName = (input: string): boolean => {
  const text = input.trim();
  return text.includes('.') && !/\s/.test(text) && !/^0x/i.test(text) && !/^0zk/i.test(text) && !text.startsWith('.') && !text.endsWith('.');
};

/** The name as ENS hashes it (ENSIP-15), or null when it cannot be one. */
export const normalizeName = (input: string): string | null => {
  try {
    return ensNormalize(input.trim());
  } catch {
    return null;
  }
};

export type NameRoute = { kind: 'private'; address: string } | { kind: 'public'; address: string } | { kind: 'unresolved' };

/** A name's two records, each read when it is needed. A lookup that fails throws; a record that is not set is null. */
export type NameLookups = {
  railgun: () => Promise<string | null>;
  address: () => Promise<string | null>;
};

/**
 * Where a payment to `name` goes: its 0zk address (`org.railgun`) when this wallet can pay it on
 * this network, else its public address. A name of Ender's asks for its 0zk alone first: each
 * `addr` answer uses one of the recipient's stealth addresses, and counts towards their name's
 * hourly limit. Another name asks for both at once.
 *
 * A failed `org.railgun` lookup throws, and is never read as "no record": a network error must not
 * turn a private payment into a public one.
 */
export const routeForName = async (name: string, lookups: NameLookups, canPayPrivately: (zk: string) => boolean | Promise<boolean>): Promise<NameRoute> => {
  const both = name.endsWith(ENDER_SUFFIX) ? null : lookups.address();
  // So that its failure is not unhandled when the 0zk wins; the await below still sees it.
  both?.catch(() => undefined);
  const railgun = await lookups.railgun();
  if (railgun && (await canPayPrivately(railgun))) return { kind: 'private', address: railgun };
  const address = await (both ?? lookups.address());
  return address ? { kind: 'public', address } : { kind: 'unresolved' };
};

/** What a lookup needs of a provider: ethers finds the resolver (a wildcard one of a parent too); the calls are this file's. */
export type EnsProvider = Pick<AbstractProvider, 'getResolver' | 'call' | 'destroy'>;

const RESOLVER = new Interface([
  'function supportsInterface(bytes4 id) view returns (bool)',
  'function addr(bytes32 node) view returns (address)',
  'function addr(bytes32 node, uint256 coinType) view returns (bytes)',
  'function text(bytes32 node, string key) view returns (string)',
  'function resolve(bytes name, bytes data) view returns (bytes)',
]);
/** ERC-165 IDs of the resolver profiles that a lookup reads. */
const PROFILE: Record<string, string> = { 'addr(bytes32)': '0x3b3b57de', 'addr(bytes32,uint256)': '0xf1cb7e06', 'text(bytes32,string)': '0x59d1d43c' };

/**
 * One record of `name`, or null when the name has no resolver, its resolver has no such profile, or
 * the record is empty. A revert of the record's call, a CCIP-Read gateway that fails and an RPC that
 * fails all throw: ethers' `EnsResolver` (and viem's lenient mode) read a revert as no record, and a
 * 0zk lookup must not turn a failure into a public payment.
 */
const record = async (provider: EnsProvider, name: string, fn: string, args: unknown[]): Promise<unknown> => {
  const resolver = await provider.getResolver(name);
  if (!resolver) return null;
  const fragment = RESOLVER.getFunction(fn)!;
  const wildcard = await resolver.supportsWildcard();
  if (!wildcard) {
    // A resolver that says it has no such profile cannot hold the record (an old resolver has no
    // multicoin addresses). Only its clear "no" is none: a revert or a malformed answer throws.
    const answer = await provider.call({ to: resolver.address, data: RESOLVER.encodeFunctionData('supportsInterface', [PROFILE[fn]]) });
    if (!isHexString(answer, 32) || BigInt(answer) > 1n) throw new Error('The name’s resolver gave a malformed answer.');
    if (BigInt(answer) === 0n) return null;
  }
  const call = RESOLVER.encodeFunctionData(fragment, [namehash(name), ...args]);
  // ENSIP-10: a wildcard resolver answers `resolve(name, call)`; CCIP-Read for an off-chain one.
  const raw = await provider.call({ to: resolver.address, data: wildcard ? RESOLVER.encodeFunctionData('resolve', [dnsEncode(name, 255), call]) : call, enableCcipRead: true });
  const inner = wildcard ? (RESOLVER.decodeFunctionResult('resolve', raw)[0] as string) : raw;
  if (inner === '0x') return null;
  return RESOLVER.decodeFunctionResult(fragment, inner)[0];
};

/** An address record: none when empty, or when it is the zero address; any other record that is not 20 bytes throws. */
const evmAddress = (value: unknown): string | null => {
  if (value == null) return null;
  const hex = String(value);
  if (hex === '0x') return null;
  if (!isHexString(hex, 20)) throw new Error('The name gives an address that is not an EVM address.');
  return BigInt(hex) === 0n ? null : getAddress(hex);
};

/** ENSIP-19's coin type for every EVM chain that a name sets no address for. */
const DEFAULT_EVM_COIN_TYPE = 0x80000000n;

/**
 * The real lookups of `name` on Ethereum's ENS, for a payment on `chainId`, through the network's
 * RPCs (and so the transport). The address is the one set for this chain (ENSIP-11: coin type 60 on
 * Ethereum, `0x80000000 | chainId` elsewhere), else ENSIP-19's default for every EVM chain. Never
 * Ethereum's on another chain: a name that sets only that may be a contract wallet that exists on
 * Ethereum alone. And no default for a name of Ender's: it answers each chain that it watches, and
 * leaves the others empty on purpose.
 */
export const nameLookups = (ethereum: NetworkInfo, name: string, chainId: number, open: (n: NetworkInfo) => EnsProvider = providerFor): NameLookups => {
  const read = async <T>(f: (p: EnsProvider) => Promise<T>): Promise<T> => {
    const provider = open(ethereum);
    try {
      return await f(provider);
    } finally {
      provider.destroy();
    }
  };
  return {
    railgun: () => read(async (p) => ((await record(p, name, 'text(bytes32,string)', ['org.railgun'])) as string | null) || null),
    address: () =>
      read(async (p) => {
        if (chainId === 1) return evmAddress(await record(p, name, 'addr(bytes32)', []));
        if (!Number.isSafeInteger(chainId) || chainId <= 0 || chainId >= 0x80000000) throw new Error('That network has no ENS coin type.');
        const own = evmAddress(await record(p, name, 'addr(bytes32,uint256)', [DEFAULT_EVM_COIN_TYPE | BigInt(chainId)]));
        if (own || name.endsWith(ENDER_SUFFIX)) return own;
        return evmAddress(await record(p, name, 'addr(bytes32,uint256)', [DEFAULT_EVM_COIN_TYPE]));
      }),
  };
};

/**
 * Where a payment to `name` on `chainId` goes, with the wallet's Ethereum network for ENS. A 0zk
 * address is used only on a RAILGUN network. Resolve a name when the user commits to it, not at each
 * key: the RPC, ENS's gateways and Ender's learn which name is paid.
 */
export const resolveName = async (networks: Pick<NetworksState, 'networks'>, name: string, chainId: number): Promise<NameRoute> => {
  const normal = normalizeName(name);
  if (!normal || !isName(normal)) throw new Error('That is not a name.');
  const ethereum = networks.networks.find((n) => n.chainId === 1);
  if (!ethereum) throw new Error('Names need the Ethereum network.');
  const paid = networks.networks.find((n) => n.chainId === chainId);
  const railgun = !!paid && paid.builtIn && !!RAILGUN_NETWORKS[paid.key];
  return routeForName(normal, nameLookups(ethereum, normal, chainId), (zk) => railgun && RAILGUN_ADDRESS.test(zk));
};

/** Optional, display-only. ethers checks the Ethereum primary name against its
 * forward record. On other chains require the payment network's record too. */
export async function reverseName(
  networks: Pick<NetworksState, 'networks'>,
  input: string,
  chainId: number,
  open: (n: NetworkInfo) => EnsProvider & Pick<AbstractProvider, 'lookupAddress'> = providerFor,
): Promise<string | null> {
  const address = checkAddress(input);
  if (!address.valid) return null;
  const ethereum = networks.networks.find((n) => n.chainId === 1);
  if (!ethereum) throw new Error('Names need the Ethereum network.');
  const provider = open(ethereum);
  try {
    const primary = await provider.lookupAddress(address.checksummed);
    const name = primary && normalizeName(primary);
    if (!name || !isName(name)) return null;
    if (chainId !== 1 && (await nameLookups(ethereum, name, chainId, open).address()) !== address.checksummed) return null;
    return name;
  } finally {
    provider.destroy();
  }
}
