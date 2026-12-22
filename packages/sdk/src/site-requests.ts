import { JsonRpcProvider, TypedDataEncoder, VoidSigner, getAddress, getBytes, hexlify, isHexString, randomBytes, toUtf8String, type TransactionRequest } from 'ethers';

import { SIMPLE_7702_ACCOUNT, delegationOf, priceBatch, type PricedBatch } from './batch';

import type { SharedSql } from './db';
import { BUILT_IN_NETWORKS, shownNetworks, type NetworkInfo, type NetworksState } from './networks';
import type { Store } from './ports';
import { providerFor } from './rpc';
import { SendError, type SendService, type TrackEntry } from './send';
import type { WalletService } from './session';
import { siteKey, type SitesService, type Verification } from './sites';
import { previewCalls, type TxPreview } from './tx-preview';

/**
 * A site's provider requests (EIP-1193), on the site's own address (`createSites`): Canon's
 * `src/core/dapp.ts` and `sign.ts`, without its transport (an injected provider, WalletConnect),
 * which is the host's. A connect, a signature and a transaction wait for the user (`approve`,
 * `reject`); a read goes to the site's network; anything else is refused.
 *
 * Each site has its own network, the active one at first; a switch to a network in the list is
 * taken with no question, and the site's own RPC is never used.
 *
 * A site's calls (EIP-5792 `wallet_sendCalls`) are one batch (`priceBatch`): one transaction from
 * the site's address to itself, all or none, through its EIP-7702 account (Simple7702Account),
 * which the address delegates to with the first batch and keeps. The address pays its gas.
 */

/** An EIP-1193 error: 4001 the user refused, 4100 not connected (or locked), 4200 not supported, 4902 an unknown network. */
export class ProviderError extends Error {
  constructor(
    readonly code: number,
    message: string,
    /** An RPC's revert data, as it gave it. */
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

/** What waits for the user. Plain JSON, so that it can cross a Chrome port. */
export type SiteRequest = {
  id: string;
  origin: string;
  /** The site's address: the one it would get, for a connect. Lower case. */
  address: string;
  /** The site's network when it asked: a later switch does not move the request. */
  chainId: number;
} & (
  /**
   * `verification`: how the origin was checked (`UNKNOWN`: the origin is only what the page says of
   * itself). `known`: the site already has an address (it connected before). An unchecked origin
   * that is known can be another page that claims the site: a UI must show both, and make the user
   * confirm such a connect plainly, as the approval gives that page the site's address and its funds.
   */
  | { kind: 'connect'; name: string | null; iconUri: string | null; verification: Verification; known: boolean }
  /** `message`: the text of a `personal_sign` (or its hex when it is no text), or the typed data's JSON. */
  | { kind: 'sign'; method: 'personal_sign' | 'eth_signTypedData_v4'; message: string }
  /**
   * `value` in wei; `data` as the site gave it; `fee`: the most that the network fee can be, in wei
   * (the gas limit × the most per gas). `preview`: what it would do (`previewCalls`), `pending` until
   * its simulation ends; advice only.
   */
  | { kind: 'transaction'; to: string | null; value: string; data: string; fee: string; preview: TxPreview }
  /**
   * A site's calls (`wallet_sendCalls`), in one transaction, all or none: each call's `value` in wei
   * and `data` as the site gave it; `fee` as for a transaction. `delegates`: the address has no code
   * yet, and delegates to Simple7702Account with this transaction, for good (a UI must say so).
   */
  | { kind: 'calls'; calls: Array<{ to: string; value: string; data: string }>; fee: string; delegates: boolean; preview: TxPreview }
);

/** A request before it has its ID: `Omit` on each kind, not on the union (which keeps only the shared keys). */
type NewRequest = SiteRequest extends infer R ? (R extends unknown ? Omit<R, 'id'> : never) : never;

export type SiteRequestsState = {
  phase: 'locked' | 'ready';
  /** Oldest first. */
  requests: SiteRequest[];
  /** How many approved transactions are on their way to the network: a host asks before a lock while there are some. */
  sending: number;
};

export type SiteRequestsService = Store<SiteRequestsState> &
  WalletService & {
    /**
     * One request of a site. `url`: the site's address as the host knows it (the browser's origin,
     * or WalletConnect's verified one). `meta`: the site's name and icon, and how its origin was
     * checked, for a connect; `chainId`, the network that the request names (WalletConnect's), in
     * place of the site's; `fresh`, a connect that asks the user though the site is connected (a new
     * WalletConnect session); `signal`, the end of the request (WalletConnect's expiry): a question
     * that still waits then goes from the list, and the request fails. Throws a `ProviderError`.
     */
    request(
      url: string,
      call: { method: string; params?: unknown[] },
      meta?: { name?: string | null; iconUri?: string | null; verification?: Verification; chainId?: number; fresh?: boolean; signal?: AbortSignal },
    ): Promise<unknown>;
    /**
     * The user's yes: the connect binds, the signature or the transaction is made. It ends when the
     * site has its answer, and gives the error that the site got (a network that refused the
     * transaction, a lock), or null: the host can tell the user.
     */
    approve(id: string): Promise<ProviderError | null>;
    /** The user's no: the site gets 4001. */
    reject(id: string): void;
    /** The site's network (chain ID). */
    chainOf(url: string): number | null;
  };

/** Reads that go to the site's network as they are (Canon's list). */
const READ_METHODS = new Set([
  'eth_blockNumber', 'eth_call', 'eth_estimateGas', 'eth_feeHistory', 'eth_gasPrice', 'eth_getBalance',
  'eth_getBlockByHash', 'eth_getBlockByNumber', 'eth_getCode', 'eth_getLogs', 'eth_getStorageAt',
  'eth_getTransactionByHash', 'eth_getTransactionCount', 'eth_getTransactionReceipt', 'eth_maxPriorityFeePerGas',
]);

/** Every method that `request` serves (for WalletConnect's namespace). */
export const SITE_METHODS: readonly string[] = [
  'eth_chainId', 'net_version', 'eth_accounts', 'eth_requestAccounts', 'wallet_requestPermissions', 'wallet_getPermissions',
  'wallet_revokePermissions', 'wallet_switchEthereumChain', 'wallet_addEthereumChain', 'personal_sign', 'eth_signTypedData_v4',
  'eth_sendTransaction', 'wallet_getCapabilities', 'wallet_sendCalls', 'wallet_getCallsStatus', ...READ_METHODS,
];

/** The most calls in one batch (EIP-5792's 5740 above it). */
const MAX_CALLS = 20;

/** EIP-5792's capabilities: none is supported, so one that is not `optional` is 5700. */
const noCapabilities = (caps: unknown): void => {
  if (caps == null) return;
  if (typeof caps !== 'object' || Array.isArray(caps)) throw new ProviderError(-32602, 'The capabilities are not an object.');
  for (const [name, c] of Object.entries(caps)) {
    if (!c || typeof c !== 'object' || (c as { optional?: unknown }).optional !== true) throw new ProviderError(5700, `Ender does not support the capability ${name}.`);
  }
};

/** `wallet_sendCalls`'s request (version 2.0.0), checked: the site's address and network, and each call. */
const callsOf = (given: unknown, address: string, chainId: number): { id: string | null; calls: Array<{ to: string; value: bigint; data: string }> } => {
  if (!given || typeof given !== 'object' || Array.isArray(given)) throw new ProviderError(-32602, 'wallet_sendCalls takes an object.');
  const raw = given as Record<string, unknown>;
  if (raw.version !== '2.0.0') throw new ProviderError(-32602, `Ender supports version 2.0.0 of wallet_sendCalls, not ${JSON.stringify(raw.version)?.slice(0, 20)}.`);
  if (raw.from != null && String(raw.from).toLowerCase() !== address) throw new ProviderError(-32602, 'The calls are not from this site’s address.');
  if (typeof raw.chainId !== 'string' || !isHexString(raw.chainId) || BigInt(raw.chainId) !== BigInt(chainId)) throw new ProviderError(5710, 'The calls are not for the site’s network.');
  if (raw.id != null && (typeof raw.id !== 'string' || !raw.id || raw.id.length > 256)) throw new ProviderError(-32602, 'The ID of the calls is not a string.');
  noCapabilities(raw.capabilities);
  if (!Array.isArray(raw.calls) || !raw.calls.length) throw new ProviderError(-32602, 'There are no calls.');
  if (raw.calls.length > MAX_CALLS) throw new ProviderError(5740, `Ender sends at most ${MAX_CALLS} calls together.`);
  const calls = raw.calls.map((c: unknown) => {
    if (!c || typeof c !== 'object' || Array.isArray(c)) throw new ProviderError(-32602, 'A call is not an object.');
    const x = c as Record<string, unknown>;
    noCapabilities(x.capabilities);
    if (x.to == null) throw new ProviderError(-32602, 'A call with no `to` (a new contract) cannot be in a batch.');
    let to: string;
    try {
      to = getAddress(String(x.to)).toLowerCase();
    } catch {
      throw new ProviderError(-32602, 'A call’s `to` is not an address.');
    }
    // A call to the account itself would act on the account (its own `execute`): not a site's to make.
    if (to === address) throw new ProviderError(-32602, 'A call to the site’s own address cannot be in a batch.');
    const data = x.data ?? '0x';
    if (!isHexString(data, true)) throw new ProviderError(-32602, 'A call’s data is not hex.');
    return { to, value: x.value == null ? 0n : qty(x.value, 'value'), data };
  });
  return { id: (raw.id as string | undefined) ?? null, calls };
};

type RpcReceipt = { status: string; blockHash: string; blockNumber: string; gasUsed: string; transactionHash: string; logs: Array<{ address: string; data: string; topics: string[] }> };

/** A quantity of the site's: a number, or a decimal or hex string, not negative. Anything else is -32602. */
const qty = (v: unknown, what: string): bigint => {
  try {
    if (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) {
      const b = BigInt(v);
      if (b >= 0n) return b;
    }
  } catch {
    // Below.
  }
  throw new ProviderError(-32602, `The ${what} is not a number.`);
};

/** A `personal_sign` message: what is signed (the bytes of whole-byte hex, else the text), and the text that the user sees. */
const message = (raw: unknown): { signed: string | Uint8Array; text: string } => {
  if (typeof raw !== 'string') throw new ProviderError(-32602, 'The message is not a string.');
  if (!isHexString(raw, true)) return { signed: raw, text: raw };
  const signed = getBytes(raw);
  try {
    return { signed, text: toUtf8String(signed) };
  } catch {
    return { signed, text: raw };
  }
};

type TypedData = { domain: Record<string, unknown>; types: Record<string, Array<{ name: string; type: string }>>; message: Record<string, unknown>; primaryType?: string };

/** `eth_signTypedData_v4`'s data: the second parameter, as JSON or as an object (copied, so that the site cannot change it later); its domain's network must be the site's. */
const typedData = (params: unknown[], chainId: number): TypedData => {
  const raw = params[1];
  let parsed: unknown;
  try {
    parsed = JSON.parse(typeof raw === 'string' ? raw : JSON.stringify(raw));
  } catch {
    throw new ProviderError(-32602, 'The typed data is not JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || !('types' in parsed) || !('message' in parsed)) throw new ProviderError(-32602, 'That is not typed data.');
  const d = parsed as TypedData;
  // As MetaMask: a signature for another network is not what the site's network shows.
  if (d.domain?.chainId != null && qty(d.domain.chainId, 'typed data’s chain ID') !== BigInt(chainId)) throw new ProviderError(-32602, 'The typed data is for another network.');
  const types = signedTypes(d);
  // Checked now, so that data that cannot be signed is refused with no question.
  try {
    TypedDataEncoder.hash((d.domain ?? {}) as never, types, d.message);
  } catch (e) {
    throw new ProviderError(-32602, `The typed data cannot be signed: ${(e instanceof Error ? e.message : String(e)).slice(0, 120)}`);
  }
  return { ...d, types };
};

/**
 * The types that EIP-712 v4 encodes: `primaryType` and the types that it reaches, with no
 * `EIP712Domain` (ethers builds the domain's). ethers takes the primary type as the one type that no
 * other names, and refuses data with an unused type; MetaMask (eth-sig-util) uses `primaryType` and
 * leaves the others out of the hash, so do the same.
 */
const signedTypes = (d: TypedData): TypedData['types'] => {
  // Own properties only: a type may be named `constructor` or `toString`.
  const all = new Map(Object.entries(d.types).filter(([name]) => name !== 'EIP712Domain'));
  if (typeof d.primaryType !== 'string') return Object.fromEntries(all);
  if (!all.has(d.primaryType)) throw new ProviderError(-32602, `The typed data has no type ${d.primaryType}.`);
  const kept = new Map<string, TypedData['types'][string]>();
  const visit = (name: string): void => {
    const fields = all.get(name);
    if (kept.has(name) || !fields) return;
    kept.set(name, fields);
    for (const field of fields) visit(String(field?.type ?? '').replace(/(\[\d*\])+$/, ''));
  };
  visit(d.primaryType);
  return Object.fromEntries(kept);
};

type RpcErrorBody = { code?: unknown; message?: unknown; data?: unknown };
/** The RPC's own JSON-RPC error in an ethers error (ethers puts it in one of three places), or null when the RPC did not answer. */
const rpcError = (e: unknown): ProviderError | null => {
  const x = e as { error?: RpcErrorBody; info?: { error?: RpcErrorBody; info?: { error?: RpcErrorBody } } };
  const r = x?.info?.error ?? x?.error ?? x?.info?.info?.error;
  return r && typeof r.code === 'number' ? new ProviderError(r.code, String(r.message ?? 'The RPC refused the request.'), r.data) : null;
};

/**
 * A read on the network's RPCs, in order: the next one only when one does not answer. An RPC's own
 * error (a revert, with its data) goes back to the site as it is.
 */
const read = async (n: NetworkInfo, method: string, params: unknown[]): Promise<unknown> => {
  let last: unknown;
  for (const url of n.rpcUrls) {
    const provider = new JsonRpcProvider(url, n.chainId, { staticNetwork: true, batchMaxCount: 1 });
    try {
      return await provider.send(method, params);
    } catch (e) {
      const rpc = rpcError(e);
      if (rpc) throw rpc;
      last = e;
    } finally {
      provider.destroy();
    }
  }
  throw new ProviderError(-32603, `The network did not answer: ${(last instanceof Error ? last.message : String(last)).slice(0, 120)}`);
};

/** The site's transaction with its gas limit and fees (the site's, else the network's); its nonce only when the site gave one. An RPC's refusal (a revert in the estimate) goes back to the site. */
const priced = async (n: NetworkInfo, address: string, tx: TransactionRequest): Promise<TransactionRequest> => {
  const provider = providerFor(n);
  try {
    const out = await new VoidSigner(address, provider).populateTransaction({ ...tx, chainId: n.chainId });
    if (tx.nonce == null) delete out.nonce;
    return out as TransactionRequest;
  } catch (e) {
    throw rpcError(e) ?? new ProviderError(-32603, `The network could not price the transaction: ${(e instanceof Error ? e.message : String(e)).slice(0, 120)}`);
  } finally {
    provider.destroy();
  }
};

let counter = 0;

export const createSiteRequests = ({
  sites,
  networks,
  send,
}: {
  sites: Pick<SitesService, 'getState' | 'preview' | 'connect' | 'disconnect' | 'signer'>;
  networks: Store<NetworksState>;
  send: Pick<SendService, 'submit' | 'getState'>;
}): SiteRequestsService => {
  let state: SiteRequestsState = { phase: 'locked', requests: [], sending: 0 };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<SiteRequestsState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };

  /** `payload`: what is signed, as the user saw it (a message, typed data or a transaction), taken when the site asked. */
  type Pending = { request: SiteRequest; url: string; payload: unknown; resolve: (v: unknown) => void; reject: (e: ProviderError) => void };
  const pending = new Map<string, Pending>();
  /** By origin: the site's network for this unlock. */
  // ponytail: for the unlock only; keep it in the site's dapps row when a UI shows it.
  let chains = new Map<string, number>();
  /** One for each unlock and lock: work that started before a lock does not go on after it. */
  let generation = 0;
  /** By `chainId:address`: a site's transactions go one at a time, from the nonce to the broadcast, so that two approvals do not take the same nonce. New for each unlock: an old approval that is stuck on an RPC does not hold the next unlock's (`used` keeps their nonces apart). */
  let sending = new Map<string, Promise<unknown>>();
  /**
   * By `chainId:address`: the nonces that a broadcast took (or is taking), the site's own ones too,
   * each with its number of broadcasts that run, or that an RPC accepted. An automatic nonce is the RPC's
   * pending count, or the first one above it that is not here (the RPC's count can be late, or lower
   * than before). Kept across a lock: a broadcast that started before it can still be on its way.
   */
  // ponytail: never pruned (one number for each site transaction while the app runs); prune below a confirmed count if that grows.
  const used = new Map<string, Map<number, number>>();
  /**
   * By `bundleKey(origin, id)`: a site's calls (`wallet_sendCalls`) and their transaction, for
   * `wallet_getCallsStatus`. Each site has its own IDs: another site cannot learn of them (5720).
   */
  // ponytail: for the unlock only (after a lock, 5730); keep them in the database if sites ask for an old one.
  let bundles = new Map<string, { chainId: number; hash: string | null }>();
  // An origin has no space: the first one ends it.
  const bundleKey = (origin: string, id: string): string => `${origin} ${id}`;

  /** A network that shows: a hidden testnet is not one for a site. */
  const network = (chainId: number): NetworkInfo | undefined => shownNetworks(networks.getState()).find((n) => n.chainId === chainId);
  /** A network in the list that does not show: a testnet while the setting is off. */
  const hidden = (chainId: number): boolean => !network(chainId) && networks.getState().networks.some((n) => n.chainId === chainId);
  /**
   * The site's network: the active one when the site first asks, kept when the active one changes.
   * A network that no longer shows (the user turned test networks off): the active one again, and
   * the host tells the site `chainChanged`.
   */
  const chainFor = (origin: string): number | null => {
    let c = chains.get(origin);
    if (c == null || !network(c)) {
      const active = networks.getState().active;
      if (!active) return null;
      chains.set(origin, (c = active.chainId));
    }
    return c;
  };
  const connected = (origin: string) => sites.getState().sites.find((x) => x.origin === origin && x.connected) ?? null;

  /** Waits for the user. `since`: the generation when the site asked. `signal`: the request's end. */
  /** A change to a question that still waits (its preview), in the list and in its pending entry. */
  const update = (id: string, patch: Partial<SiteRequest>): void => {
    const p = pending.get(id);
    if (!p) return;
    p.request = { ...p.request, ...patch } as SiteRequest;
    set({ requests: state.requests.map((r) => (r.id === id ? p.request : r)) });
  };

  /** Waits for the user. `since`: the generation when the site asked. `signal`: the request's end. `asked`: after the question shows, with its ID. */
  const ask = (url: string, since: number, request: NewRequest, payload: unknown = null, signal?: AbortSignal, asked?: (id: string) => void): Promise<unknown> =>
    new Promise((resolve, reject) => {
      // A lock (and maybe a new unlock) while the request was being made (a transaction's estimate).
      if (state.phase !== 'ready' || generation !== since) return reject(new ProviderError(4100, 'Ender locked.'));
      const expired = () => new ProviderError(-32603, 'The request expired.');
      if (signal?.aborted) return reject(expired());
      const id = `${Date.now().toString(36)}-${++counter}`;
      const full = { ...request, id } as SiteRequest;
      pending.set(id, { request: full, url, payload, resolve, reject });
      set({ requests: [...state.requests, full] });
      asked?.(id);
      // Still waiting at the end: it goes from the list. After an approval it is no longer here.
      signal?.addEventListener('abort', () => {
        if (pending.has(id)) take(id).reject(expired());
      });
    });

  const take = (id: string): Pending => {
    const p = pending.get(id);
    if (!p) throw new Error('That request is not waiting.');
    pending.delete(id);
    set({ requests: state.requests.filter((r) => r.id !== id) });
    return p;
  };

  /** The site's transaction, as the site's address signs it: the site's network, and none of its own fields that the wallet sets. */
  const transaction = (given: unknown, address: string, chainId: number): TransactionRequest => {
    if (!given || typeof given !== 'object' || Array.isArray(given)) throw new ProviderError(-32602, 'That is not a transaction.');
    const raw = given as Record<string, unknown>;
    if ('authorizationList' in raw || raw.type === '0x4' || raw.type === 4) throw new ProviderError(4001, 'Ender does not sign an account delegation for a site.');
    if (raw.from != null && String(raw.from).toLowerCase() !== address) throw new ProviderError(-32602, 'The transaction is not from this site’s address.');
    if (raw.chainId != null && qty(raw.chainId, 'chain ID') !== BigInt(chainId)) throw new ProviderError(-32602, 'The transaction is for another network.');
    let to: string | null = null;
    if (raw.to != null) {
      try {
        to = getAddress(String(raw.to)).toLowerCase();
      } catch {
        throw new ProviderError(-32602, 'The transaction’s `to` is not an address.');
      }
    }
    // `input`: the newer name of `data`.
    const data = raw.data ?? raw.input ?? '0x';
    if (!isHexString(data, true)) throw new ProviderError(-32602, 'The transaction’s data is not hex.');
    const tx: TransactionRequest = { to, value: raw.value == null ? 0n : qty(raw.value, 'value'), data };
    if (raw.gas != null) tx.gasLimit = qty(raw.gas, 'gas');
    if (raw.gasPrice != null) tx.gasPrice = qty(raw.gasPrice, 'gas price');
    if (raw.maxFeePerGas != null) tx.maxFeePerGas = qty(raw.maxFeePerGas, 'fee');
    if (raw.maxPriorityFeePerGas != null) tx.maxPriorityFeePerGas = qty(raw.maxPriorityFeePerGas, 'fee');
    // A site's nonce replaces or cancels its transaction: kept. With none, the wallet's at the approval.
    if (raw.nonce != null) {
      const nonce = qty(raw.nonce, 'nonce');
      if (nonce > BigInt(Number.MAX_SAFE_INTEGER)) throw new ProviderError(-32602, 'The nonce is not a number.');
      tx.nonce = Number(nonce);
    }
    return tx;
  };

  const service: SiteRequestsService = {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open: async (_db: SharedSql) => {
      generation++;
      chains = new Map();
      sending = new Map();
      bundles = new Map();
      set({ phase: 'ready', requests: [], sending: 0 });
    },
    close: () => {
      // A lock: every waiting request ends, and an approval that has not sent yet stops (`live`).
      generation++;
      for (const p of pending.values()) p.reject(new ProviderError(4100, 'Ender locked.'));
      pending.clear();
      chains = new Map();
      sending = new Map();
      bundles = new Map();
      set({ phase: 'locked', requests: [], sending: 0 });
    },
    chainOf: (url) => {
      const origin = siteKey(url);
      return origin ? chainFor(origin) : null;
    },

    request: async (url, call, meta = {}) => {
      const origin = siteKey(url);
      if (!origin) throw new ProviderError(-32602, 'That is not a site.');
      const params = Array.isArray(call.params) ? call.params : [];
      const since = generation;
      const chainId = meta.chainId ?? chainFor(origin);
      if (chainId == null) throw new ProviderError(4902, 'Add a network in Ender first.');
      // A network that the request names (WalletConnect) must show too: a session from before the
      // user turned test networks off can still name one.
      if (meta.chainId != null && hidden(meta.chainId)) throw new ProviderError(4902, 'Ender does not have that network.');
      const site = state.phase === 'ready' ? connected(origin) : null;
      const accounts = site ? [site.address] : [];

      switch (call.method) {
        case 'eth_chainId':
          // EIP-1193: hex with no leading zero (`0x1`).
          return `0x${chainId.toString(16)}`;
        case 'net_version':
          return String(chainId);
        case 'eth_accounts':
          return accounts;
        case 'eth_requestAccounts':
        case 'wallet_requestPermissions': {
          let got = accounts;
          if (!site || meta.fresh) {
            if (state.phase !== 'ready') throw new ProviderError(4100, 'Unlock Ender first.');
            const preview = sites.preview(url);
            if (!preview) throw new ProviderError(4100, 'Unlock Ender first.');
            got = (await ask(url, since, {
              kind: 'connect',
              origin,
              address: preview.address,
              chainId,
              name: meta.name ?? null,
              iconUri: meta.iconUri ?? null,
              verification: meta.verification ?? 'UNKNOWN',
              known: preview.known,
            }, null, meta.signal)) as string[];
          }
          return call.method === 'eth_requestAccounts' ? got : [{ parentCapability: 'eth_accounts' }];
        }
        case 'wallet_getPermissions':
          return site ? [{ parentCapability: 'eth_accounts' }] : [];
        case 'wallet_getCapabilities': {
          // EIP-5792: atomic batches are `ready` (the address delegates with its first batch) on the
          // built-in networks, which all have Simple7702Account, and `unsupported` on the site's own
          // network when it is not one of them. The networks are the built-in ones and the site's
          // own: the same list for every user (the user's own networks and the testnet setting would
          // let sites tell users apart). A network asked for that is not in it is left out; a chain ID
          // that is not one is -32602.
          if (!site) throw new ProviderError(4100, 'Connect first.');
          const [address, asked] = params;
          if (typeof address !== 'string') throw new ProviderError(-32602, 'wallet_getCapabilities takes an address.');
          try {
            getAddress(address);
          } catch {
            throw new ProviderError(-32602, 'That is not a valid address.');
          }
          if (address.toLowerCase() !== site.address) throw new ProviderError(4100, 'That address is not connected to this site.');
          if (asked !== undefined && !Array.isArray(asked)) throw new ProviderError(-32602, 'wallet_getCapabilities takes a list of chain IDs.');
          const known = [...new Set([...BUILT_IN_NETWORKS.map((x) => x.chainId), chainId])].map((c) => `0x${c.toString(16)}`);
          // A chain ID is hex with 0x and no leading zero (EIP-5792).
          for (const c of asked ?? []) if (typeof c !== 'string' || !/^0x(0|[1-9a-f][0-9a-f]*)$/i.test(c)) throw new ProviderError(-32602, `${JSON.stringify(c)} is not a chain ID.`);
          const ids = Array.isArray(asked) ? [...new Set((asked as string[]).map((c) => c.toLowerCase()))].filter((c) => known.includes(c)) : known;
          const ready = new Set(BUILT_IN_NETWORKS.map((x) => `0x${x.chainId.toString(16)}`));
          return Object.fromEntries(ids.map((id) => [id, { atomic: { status: ready.has(id) ? 'ready' : 'unsupported' } }]));
        }
        case 'wallet_revokePermissions':
          if (site) await sites.disconnect(origin);
          return null;
        case 'wallet_switchEthereumChain':
        case 'wallet_addEthereumChain': {
          // A network in the list only; the site's own RPC is never used.
          const raw = (params[0] as { chainId?: string } | undefined)?.chainId;
          let want: number;
          try {
            want = Number(BigInt(raw ?? ''));
          } catch {
            throw new ProviderError(-32602, 'That is not a chain ID.');
          }
          if (!network(want)) throw new ProviderError(4902, 'Ender does not have that network.');
          chains.set(origin, want);
          return null;
        }
        case 'personal_sign':
        case 'eth_signTypedData_v4': {
          if (!site) throw new ProviderError(4100, 'Connect first.');
          const request = { kind: 'sign', method: call.method, origin, address: site.address, chainId } as const;
          if (call.method === 'personal_sign') {
            const m = message(params[0]);
            return ask(url, since, { ...request, message: m.text }, m.signed, meta.signal);
          }
          const d = typedData(params, chainId);
          return ask(url, since, { ...request, message: JSON.stringify(d) }, d, meta.signal);
        }
        case 'eth_sendTransaction': {
          if (!site) throw new ProviderError(4100, 'Connect first.');
          // Checked now, so that a refusal needs no question.
          const tx = transaction(params[0], site.address, chainId);
          const n = network(chainId);
          if (!n) throw new ProviderError(4902, 'Ender does not have the site’s network.');
          // The gas and the fees now, so that the user sees the most that the fee can be, and that is what is signed.
          const full = await priced(n, site.address, tx);
          const fee = BigInt(full.gasLimit ?? 0) * BigInt(full.maxFeePerGas ?? full.gasPrice ?? 0);
          const shown = { kind: 'transaction', origin, address: site.address, chainId, to: (tx.to as string | null) ?? null, value: String(tx.value), data: String(tx.data), fee: fee.toString(), preview: { status: 'pending' } } as const;
          // The simulation runs while the question waits, and fills its preview.
          return ask(url, since, shown, full, meta.signal, (id) => {
            // With the gas, fees and nonce that will be signed: a contract can act otherwise with others.
            const f = full as { gasLimit?: bigint; gasPrice?: bigint; maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint; nonce?: number };
            void previewCalls(n, site.address, [
              { to: shown.to, value: tx.value as bigint, data: shown.data, gasLimit: f.gasLimit, gasPrice: f.gasPrice, maxFeePerGas: f.maxFeePerGas, maxPriorityFeePerGas: f.maxPriorityFeePerGas, nonce: f.nonce },
            ])
              .catch((e): TxPreview => ({ status: 'done', simulated: false, ok: null, calls: [], changes: [], warnings: [{ text: `Could not simulate: ${e instanceof Error ? e.message : String(e)}`, danger: false }] }))
              .then((preview) => update(id, { preview } as Partial<SiteRequest>));
          });
        }
        case 'wallet_sendCalls': {
          if (!site) throw new ProviderError(4100, 'Connect first.');
          // Checked now, so that a refusal needs no question.
          const asked = callsOf(params[0], site.address, chainId);
          const n = network(chainId);
          if (!n) throw new ProviderError(5710, 'Ender does not have the site’s network.');
          if (asked.id !== null && (bundles.has(bundleKey(origin, asked.id)) || [...pending.values()].some((p) => p.request.origin === origin && (p.payload as { id?: string } | null)?.id === asked.id))) throw new ProviderError(5720, 'Those calls’ ID is taken.');
          // One transaction or none: a network or an address that cannot batch refuses the calls (EIP-5792's 5760).
          // ponytail: no calls one after another when the site allows it (`atomicRequired: false`); add them if a site needs them on a network with no batch.
          let priced: PricedBatch;
          try {
            priced = await priceBatch(n, sites.signer(origin), asked.calls);
          } catch (e) {
            if (e instanceof SendError) throw new ProviderError(e.kind === 'insufficient-funds' ? -32603 : 5760, e.message);
            throw rpcError(e) ?? new ProviderError(-32603, `The network could not price the calls: ${(e instanceof Error ? e.message : String(e)).slice(0, 120)}`);
          }
          const shown = {
            kind: 'calls',
            origin,
            address: site.address,
            chainId,
            calls: priced.calls.map((c) => ({ to: c.to.toLowerCase(), value: c.value.toString(), data: c.data })),
            fee: priced.maxFee.toString(),
            delegates: priced.delegation === 'none',
            preview: { status: 'pending' },
          } as const;
          const id = asked.id ?? hexlify(randomBytes(32));
          return ask(url, since, shown, { id, priced }, meta.signal, (qid) => {
            // Each call from the address, in turn: what the batch's calls do, as the account makes them with the address as the sender.
            void previewCalls(n, site.address, priced.calls.map((c) => ({ to: c.to, value: c.value, data: c.data })))
              .catch((e): TxPreview => ({ status: 'done', simulated: false, ok: null, calls: [], changes: [], warnings: [{ text: `Could not simulate: ${e instanceof Error ? e.message : String(e)}`, danger: false }] }))
              .then((preview) => update(qid, { preview } as Partial<SiteRequest>));
          });
        }
        case 'wallet_getCallsStatus': {
          const id = params[0];
          // Only this site's own calls.
          const b = typeof id === 'string' ? bundles.get(bundleKey(origin, id)) : undefined;
          if (!b) throw new ProviderError(5730, 'Ender does not know those calls.');
          const n = network(b.chainId);
          if (!n) throw new ProviderError(4902, 'Ender does not have the network of those calls.');
          // No hash yet: the approval is still signing or sending it.
          const r = b.hash ? ((await read(n, 'eth_getTransactionReceipt', [b.hash])) as RpcReceipt | null) : null;
          // The history's watch found that no RPC knows the transaction: it will not be mined.
          const dropped = !r && !!b.hash && send.getState().transactions.some((t) => t.chainId === b.chainId && t.hash === b.hash && t.status === 'failed' && t.blockNumber === null);
          // 100: pending; 200: confirmed; 400: not on the chain, and not sent again; 500: the transaction reverted, and with it every call.
          return {
            version: '2.0.0',
            id,
            chainId: `0x${b.chainId.toString(16)}`,
            atomic: true,
            status: dropped ? 400 : !r ? 100 : r.status === '0x1' ? 200 : 500,
            ...(r ? { receipts: [{ logs: r.logs.map((l) => ({ address: l.address, data: l.data, topics: l.topics })), status: r.status, blockHash: r.blockHash, blockNumber: r.blockNumber, gasUsed: r.gasUsed, transactionHash: r.transactionHash }] } : {}),
          };
        }
      }
      if (READ_METHODS.has(call.method)) {
        const n = network(chainId);
        if (!n) throw new ProviderError(4902, 'Ender does not have the site’s network.');
        return read(n, call.method, params);
      }
      // eth_sign signs a digest blind: never.
      throw new ProviderError(4200, `${call.method} is not supported.`);
    },

    approve: async (id) => {
      const p = take(id);
      const { request } = p;
      const mine = generation;
      const live = () => {
        if (generation !== mine) throw new ProviderError(4100, 'Ender locked.');
      };
      try {
        if (request.kind === 'connect') {
          const site = await sites.connect(p.url, { name: request.name, iconUri: request.iconUri, verification: request.verification });
          live();
          p.resolve([site.address]);
          return null;
        }
        live();
        // The user can turn its network off while the question waits.
        if (hidden(request.chainId)) throw new ProviderError(4902, 'Ender does not have the site’s network.');
        const signer = sites.signer(request.origin);
        if (signer.address.toLowerCase() !== request.address) throw new ProviderError(4100, 'The site’s address changed. Ask again.');
        if (request.kind === 'sign') {
          let signature: string;
          if (request.method === 'personal_sign') signature = await signer.signMessage(p.payload as string | Uint8Array);
          else {
            // The types that `typedData` kept (`signedTypes`).
            const d = p.payload as TypedData;
            signature = await signer.signTypedData(d.domain as never, d.types, d.message);
          }
          live();
          p.resolve(signature);
          return null;
        }
        const n = network(request.chainId);
        if (!n) throw new ProviderError(4902, 'Ender does not have the site’s network.');
        const provider = providerFor(n);
        set({ sending: state.sending + 1 });
        try {
          const wallet = signer.connect(provider);
          const batch = request.kind === 'calls' ? (p.payload as { id: string; priced: PricedBatch }) : null;
          // This unlock's list, and this approval's own entry in it: a later unlock's is not this one's to change.
          const book = bundles;
          const slot = batch ? bundleKey(request.origin, batch.id) : '';
          const reserved = { chainId: request.chainId, hash: null as string | null };
          if (batch && book.has(slot)) throw new ProviderError(5720, 'Those calls’ ID is taken.');
          // The calls: one type 4 transaction to the address itself, with the gas and fees that the user saw.
          const given: TransactionRequest = batch
            ? { to: request.address, data: batch.priced.data, value: 0n, gasLimit: batch.priced.gasLimit, maxFeePerGas: batch.priced.maxFeePerGas, maxPriorityFeePerGas: batch.priced.maxPriorityFeePerGas, type: 4 }
            : (p.payload as TransactionRequest);
          if (batch) book.set(slot, reserved);
          const key = `${request.chainId}:${request.address}`;
          const queue = sending;
          const run = (queue.get(key) ?? Promise.resolve()).then(async () => {
            live();
            // The nonce only: the gas and the fees are the ones that the user saw.
            const tx = await wallet.populateTransaction(given);
            const taken = used.get(key) ?? new Map<number, number>();
            used.set(key, taken);
            if (given.nonce == null) {
              let next = Number(tx.nonce);
              // A batch takes two nonces: its own, and its authorization's (the next one).
              while (taken.has(next) || (batch && taken.has(next + 1))) next++;
              tx.nonce = next;
            }
            if (batch) {
              // The address's code now: an authorization would replace a delegation that other software set after the question.
              const now = delegationOf(await provider.getCode(request.address));
              if (now !== 'none' && now !== 'ours') throw new ProviderError(5760, 'The site address’s code changed (another delegation, or a contract). Nothing was sent.');
              // A delegation that the question did not show (it was cleared since): not without a new question.
              if (now === 'none' && request.kind === 'calls' && !request.delegates) throw new ProviderError(5760, 'The site address’s delegation was cleared since the question, and this batch would set it again. Nothing was sent: ask again.');
              // The address is the authority and the sender: the chain takes the transaction's nonce first.
              tx.authorizationList = [await wallet.authorize({ address: SIMPLE_7702_ACCOUNT, nonce: BigInt(tx.nonce!) + 1n, chainId: BigInt(request.chainId) })];
            }
            live();
            const signed = await wallet.signTransaction(tx);
            live();
            // Taken before the broadcast, with no wait after the check: a lock now cannot let another unlock take it.
            const nonces = batch ? [Number(tx.nonce), Number(tx.nonce) + 1] : [Number(tx.nonce)];
            for (const nonce of nonces) taken.set(nonce, (taken.get(nonce) ?? 0) + 1);
            /** No RPC took it: this broadcast's count only (another broadcast of the nonce keeps it). */
            const free = (): void => {
              for (const nonce of nonces) {
                const left = taken.get(nonce)! - 1;
                if (left > 0) taken.set(nonce, left);
                else taken.delete(nonce);
              }
            };
            // In the history before its broadcast, with the site as the kind's detail: the wallet signed it for a site.
            const entry: TrackEntry = { chainId: request.chainId, kind: 'site', to: batch ? request.address : (request as { to: string | null }).to, token: null, symbol: n.nativeCurrency.symbol, decimals: n.nativeCurrency.decimals, amount: batch ? batch.priced.value.toString() : (request as { value: string }).value };
            const { hash, answered } = await send.submit(n, signed, entry, request.address, 'site').catch((e: unknown) => {
              free();
              throw e;
            });
            // No clear answer: it can still arrive. The site gets its hash, and the history shows it as
            // pending, so that nobody sends it again after an error.
            if (!answered) free();
            return hash;
          });
          queue.set(key, run.catch(() => {}));
          let sent: string;
          try {
            sent = await run;
          } catch (e) {
            // Not sent: the ID is free again.
            if (batch && book.get(slot) === reserved) book.delete(slot);
            throw e;
          }
          reserved.hash = sent;
          p.resolve(batch ? { id: batch.id } : sent);
          return null;
        } finally {
          provider.destroy();
          // A lock set it to 0, and a later unlock counts its own.
          if (generation === mine) set({ sending: state.sending - 1 });
        }
      } catch (e) {
        const error = e instanceof ProviderError ? e : new ProviderError(-32603, (e instanceof Error ? e.message : String(e)).slice(0, 200));
        p.reject(error);
        return error;
      }
    },

    reject: (id) => {
      take(id).reject(new ProviderError(4001, 'The user refused the request.'));
    },
  };
  return service;
};
