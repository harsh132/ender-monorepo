import { ZeroAddress, ensNormalize, getAddress, isAddress, type EnsResolver } from 'ethers';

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

/** A RAILGUN address: `0zk1` and bech32m characters, by its shape. The engine checks it in full at the spend. */
export const RAILGUN_ADDRESS = /^0zk1[02-9ac-hj-np-z]{90,}$/;

export type ScanResult =
  | { kind: 'walletconnect'; uri: string }
  /** A public EVM address. `chainId` only when the code gave one. */
  | { kind: 'address'; address: string; chainId: number | null }
  | { kind: 'shielded'; address: string }
  | { kind: 'unknown'; reason: string };

/**
 * EIP-681: `ethereum:[pay-]<target>[@<chainId>][/<fn>][?<params>]`. Only the target and the chain
 * are read: `value` and `uint256` are base units, and a wrong conversion is a wrong payment, so the
 * user types the amount.
 */
const EIP_681 = /^ethereum:(?:pay-)?([^@/?]+)(?:@(\d+))?/i;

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
  const payment = EIP_681.exec(text);
  if (payment) {
    const [, target, chain] = payment;
    const address = checkAddress(target!);
    // Most likely a name, which a payment code must not need.
    if (!address.valid) return { kind: 'unknown', reason: `That payment code names "${target}", which is not a valid address.` };
    return { kind: 'address', address: address.checksummed, chainId: chain ? Number(chain) : null };
  }
  if (/^0x/i.test(text)) {
    const address = checkAddress(text);
    return address.valid ? { kind: 'address', address: address.checksummed, chainId: null } : { kind: 'unknown', reason: address.reason };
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

/**
 * The real lookups of `name` on Ethereum's ENS, for a payment on `chainId`, through the network's
 * RPCs (and so the transport). The address is the one set for this chain (ENSIP-11), else ENSIP-19's
 * default for every EVM chain. Never Ethereum's (coin type 60) on another chain: a name that sets only
 * that may be a contract wallet that exists on Ethereum alone. And no default for a name of Ender's:
 * it answers each chain that it watches, and leaves the others empty on purpose.
 */
export const nameLookups = (ethereum: NetworkInfo, name: string, chainId: number): NameLookups => {
  const withResolver = async <T>(read: (r: EnsResolver) => Promise<T | null>): Promise<T | null> => {
    const provider = providerFor(ethereum);
    try {
      const resolver = await provider.getResolver(name);
      return resolver ? await read(resolver) : null;
    } finally {
      provider.destroy();
    }
  };
  // ethers' coin types: 60 is Ethereum's; a smaller number is a chain ID (it asks for 0x80000000 | chainId); 0 gives ENSIP-19's default (0x80000000).
  const forChain = async (r: EnsResolver): Promise<string | null> => {
    if (chainId === 1) return r.getAddress(60);
    // ethers reads 60 as Ethereum's coin type, not as chain 60.
    const own = chainId === 60 ? null : await r.getAddress(chainId);
    return own ?? (name.endsWith(ENDER_SUFFIX) ? null : r.getAddress(0));
  };
  return {
    railgun: () => withResolver(async (r) => (await r.getText('org.railgun')) || null),
    address: () =>
      withResolver(async (r) => {
        const a = await forChain(r);
        return a && a !== ZeroAddress ? getAddress(a) : null;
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
