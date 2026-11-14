import { JsonRpcProvider, getAddress, getBytes, isHexString, toUtf8String, type TransactionRequest } from 'ethers';

import type { SharedSql } from './db';
import type { NetworkInfo, NetworksState } from './networks';
import type { Store } from './ports';
import { providerFor } from './rpc';
import type { SendService } from './send';
import type { WalletService } from './session';
import { siteKey, type SitesService, type Verification } from './sites';

/**
 * A site's provider requests (EIP-1193), on the site's own address (`createSites`): Canon's
 * `src/core/dapp.ts` and `sign.ts`, without its transport (an injected provider, WalletConnect),
 * which is the host's. A connect, a signature and a transaction wait for the user (`approve`,
 * `reject`); a read goes to the site's network; anything else is refused.
 *
 * Each site has its own network, the active one at first; a switch to a network in the list is
 * taken with no question, and the site's own RPC is never used.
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
  | { kind: 'connect'; name: string | null; iconUri: string | null; verification: Verification }
  /** `message`: the text of a `personal_sign` (or its hex when it is no text), or the typed data's JSON. */
  | { kind: 'sign'; method: 'personal_sign' | 'eth_signTypedData_v4'; message: string }
  /** `value` in wei; `data` as the site gave it. */
  | { kind: 'transaction'; to: string | null; value: string; data: string }
);

/** A request before it has its ID: `Omit` on each kind, not on the union (which keeps only the shared keys). */
type NewRequest = SiteRequest extends infer R ? (R extends unknown ? Omit<R, 'id'> : never) : never;

export type SiteRequestsState = {
  phase: 'locked' | 'ready';
  /** Oldest first. */
  requests: SiteRequest[];
};

export type SiteRequestsService = Store<SiteRequestsState> &
  WalletService & {
    /**
     * One request of a site. `url`: the site's address as the host knows it (the browser's origin,
     * or WalletConnect's verified one). `meta`: the site's name and icon, and how its origin was
     * checked, for a connect. Throws a `ProviderError`.
     */
    request(url: string, call: { method: string; params?: unknown[] }, meta?: { name?: string | null; iconUri?: string | null; verification?: Verification }): Promise<unknown>;
    /** The user's yes: the connect binds, the signature or the transaction is made. */
    approve(id: string): Promise<void>;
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
  return d;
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
      const rpc = (e as { info?: { error?: { code?: number; message?: string; data?: unknown } } }).info?.error;
      if (rpc && typeof rpc.code === 'number') throw new ProviderError(rpc.code, String(rpc.message ?? 'The RPC refused the request.'), rpc.data);
      last = e;
    } finally {
      provider.destroy();
    }
  }
  throw new ProviderError(-32603, `The network did not answer: ${(last instanceof Error ? last.message : String(last)).slice(0, 120)}`);
};

let counter = 0;

export const createSiteRequests = ({
  sites,
  networks,
  send,
}: {
  sites: Pick<SitesService, 'getState' | 'preview' | 'connect' | 'disconnect' | 'signer'>;
  networks: Store<NetworksState>;
  send: Pick<SendService, 'track'>;
}): SiteRequestsService => {
  let state: SiteRequestsState = { phase: 'locked', requests: [] };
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

  const network = (chainId: number): NetworkInfo | undefined => networks.getState().networks.find((n) => n.chainId === chainId);
  const chainFor = (origin: string): number => chains.get(origin) ?? networks.getState().active.chainId;
  const connected = (origin: string) => sites.getState().sites.find((x) => x.origin === origin && x.connected) ?? null;

  /** Waits for the user. */
  const ask = (url: string, request: NewRequest, payload: unknown = null): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = `${Date.now().toString(36)}-${++counter}`;
      const full = { ...request, id } as SiteRequest;
      pending.set(id, { request: full, url, payload, resolve, reject });
      set({ requests: [...state.requests, full] });
    });

  const take = (id: string): Pending => {
    const p = pending.get(id);
    if (!p) throw new Error('That request is not waiting.');
    pending.delete(id);
    set({ requests: state.requests.filter((r) => r.id !== id) });
    return p;
  };

  /** The site's transaction, as the site's address signs it: the site's network, and none of its own fields that the wallet sets. */
  const transaction = (raw: Record<string, unknown>, address: string, chainId: number): TransactionRequest => {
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
    return tx;
  };

  const service: SiteRequestsService = {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open: async (_db: SharedSql) => {
      chains = new Map();
      set({ phase: 'ready', requests: [] });
    },
    close: () => {
      // A lock: every waiting request ends.
      for (const p of pending.values()) p.reject(new ProviderError(4100, 'Ender locked.'));
      pending.clear();
      chains = new Map();
      set({ phase: 'locked', requests: [] });
    },
    chainOf: (url) => {
      const origin = siteKey(url);
      return origin ? chainFor(origin) : null;
    },

    request: async (url, call, meta = {}) => {
      const origin = siteKey(url);
      if (!origin) throw new ProviderError(-32602, 'That is not a site.');
      const params = Array.isArray(call.params) ? call.params : [];
      const chainId = chainFor(origin);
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
          if (!site) {
            if (state.phase !== 'ready') throw new ProviderError(4100, 'Unlock Ender first.');
            const preview = sites.preview(url);
            if (!preview) throw new ProviderError(4100, 'Unlock Ender first.');
            got = (await ask(url, {
              kind: 'connect',
              origin,
              address: preview.address,
              chainId,
              name: meta.name ?? null,
              iconUri: meta.iconUri ?? null,
              verification: meta.verification ?? 'UNKNOWN',
            })) as string[];
          }
          return call.method === 'eth_requestAccounts' ? got : [{ parentCapability: 'eth_accounts' }];
        }
        case 'wallet_getPermissions':
          return site ? [{ parentCapability: 'eth_accounts' }] : [];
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
            return ask(url, { ...request, message: m.text }, m.signed);
          }
          const d = typedData(params, chainId);
          return ask(url, { ...request, message: JSON.stringify(d) }, d);
        }
        case 'eth_sendTransaction': {
          if (!site) throw new ProviderError(4100, 'Connect first.');
          const raw = (params[0] ?? {}) as Record<string, unknown>;
          // Checked now, so that a refusal needs no question.
          const tx = transaction(raw, site.address, chainId);
          if (!network(chainId)) throw new ProviderError(4902, 'Ender does not have the site’s network.');
          return ask(url, { kind: 'transaction', origin, address: site.address, chainId, to: (tx.to as string | null) ?? null, value: String(tx.value), data: String(tx.data) }, tx);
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
      try {
        if (request.kind === 'connect') {
          const site = await sites.connect(p.url, { name: request.name, iconUri: request.iconUri, verification: request.verification });
          p.resolve([site.address]);
          return;
        }
        const signer = sites.signer(request.origin);
        if (signer.address.toLowerCase() !== request.address) throw new ProviderError(4100, 'The site’s address changed. Ask again.');
        if (request.kind === 'sign') {
          if (request.method === 'personal_sign') p.resolve(await signer.signMessage(p.payload as string | Uint8Array));
          else {
            const d = p.payload as TypedData;
            const types = { ...d.types };
            delete types.EIP712Domain;
            p.resolve(await signer.signTypedData(d.domain as never, types, d.message));
          }
          return;
        }
        const n = network(request.chainId);
        if (!n) throw new ProviderError(4902, 'Ender does not have the site’s network.');
        const provider = providerFor(n);
        try {
          const sent = await signer.connect(provider).sendTransaction({ ...(p.payload as TransactionRequest), chainId: request.chainId });
          // In the history, with the site as the kind's detail: the wallet signed it for a site.
          await send
            .track({ chainId: request.chainId, kind: 'site', to: request.to, token: null, symbol: n.nativeCurrency.symbol, decimals: n.nativeCurrency.decimals, amount: request.value }, sent.hash, request.address, 'site')
            .catch(() => {});
          p.resolve(sent.hash);
        } finally {
          provider.destroy();
        }
      } catch (e) {
        p.reject(e instanceof ProviderError ? e : new ProviderError(-32603, (e instanceof Error ? e.message : String(e)).slice(0, 200)));
      }
    },

    reject: (id) => {
      take(id).reject(new ProviderError(4001, 'The user refused the request.'));
    },
  };
  return service;
};
