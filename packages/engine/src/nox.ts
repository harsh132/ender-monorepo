/**
 * The mixnet for this document: Nox (Canon's `src/core/transport.ts`) or Nym, each an Anon-RPC
 * worker. In a mixnet mode (`nox`, `nym`) every JSON-RPC request of the engine (RAILGUN's
 * providers, through one ethers hook), every request to the proof-of-innocence node (it carries the
 * wallet's blinded commitments), and the SDK's own requests (`rpcFetch`) go through the worker: the
 * provider sees that someone asked, not who. Bulk public data (RAILGUN's QuickSync pages, the
 * proving keys) stays direct.
 *
 * Fails closed: a worker that cannot start fails the requests; they never go direct, or to the other
 * mixnet, on their own.
 */
import { AnonRpcWorker } from '@anon-rpc/browser-harness';
import axios from 'axios';
import { AbiCoder, FetchRequest, id, keccak256, toUtf8Bytes } from 'ethers';
import type { NoxStatus, RpcMode } from '@ender/sdk/protocol';

/**
 * Nox's worker code, from `@hisoka-io/anon-rpc-worker`, put in by the build (`../build.mjs`), or
 * null when the host app gives it after the load (mobile). No code is downloaded.
 */
declare const __NOX_BUNDLE__: string | null;

/** One use of the build's string: each use of `__NOX_BUNDLE__` is a copy of 1.8 MB in the bundle. */
const INLINE: string | null = __NOX_BUNDLE__;

/**
 * Each worker's specifier contract (it names the worker's hash and where to get it) and the RPC of
 * its chain for the specifier's read, once for each start, in the clear: it names the worker, not
 * the user. Nox's is on Sepolia, Nym's on Ethereum.
 */
const WORKERS = {
  nox: { label: 'Nox', specifier: '0x35133267A8F7EC35046a83DCA0f4Ca8A6e1b7A9A', bootstrapRpc: 'https://ethereum-sepolia-rpc.publicnode.com' },
  nym: { label: 'Nym', specifier: '0x3aCD9742C68F6d993066Ae25533e09b9e1f60eD0', bootstrapRpc: 'https://ethereum-rpc.publicnode.com' },
} as const;
type Mixnet = keyof typeof WORKERS;
const SEL_HASH = id('workerHash()').slice(0, 10);
const SEL_RESOLVERS = id('workerResolvers()').slice(0, 10);
/** The proof-of-innocence aggregator: its requests carry the wallet's blinded commitments. */
const POI_HOSTS = ['ppoi.fdi.network'];

export type Nox = {
  /** Sets the mode. The document starts in `nox` mode: until the SDK says otherwise, nothing goes direct. */
  setMode(mode: RpcMode): NoxStatus;
  /** A request of this document: through the worker in a mixnet mode, or direct. */
  fetch(url: string, init: RequestInit): Promise<Response>;
  /**
   * A request of the SDK's (`rpcFetch`): always through a worker, whatever this document's mode
   * (Nox's in `direct` mode). The SDK sends one only in a mixnet mode, or for a site's icon.
   */
  private(url: string, init: RequestInit): Promise<Response>;
};

/** A chain on this device (a test chain) is out of reach of a mixnet exit, and its requests leave nothing. */
const LOCAL = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/;

/**
 * `iframeUrl`: the worker's sandbox page, same origin as this document, when its policy refuses
 * inline scripts (the extension). Without it, the harness writes the page inline (the mobile WebView).
 */
export const createNox = ({
  emit,
  iframeUrl,
  bundle = INLINE != null ? Promise.resolve(INLINE) : new Promise<string>(() => {}),
  nymBundle,
}: {
  emit: (status: NoxStatus) => void;
  iframeUrl?: string;
  /** Nox's worker code; by default the build's. */
  bundle?: Promise<string>;
  /**
   * Loads Nym's worker code (18.6 MB), at the first `nym` mode only. A host without it fails the
   * requests in `nym` mode.
   */
  nymBundle?: () => Promise<string>;
}): Nox => {
  const realFetch: typeof fetch = globalThis.fetch.bind(globalThis);
  const status: NoxStatus = { mode: 'nox', state: 'off', error: null, bootMs: null, mixed: 0, clear: 0 };
  const report = (patch: Partial<NoxStatus>): void => {
    Object.assign(status, patch);
    emit({ ...status });
  };
  // The counts change at each request: they go out at most once a second.
  let counted: ReturnType<typeof setTimeout> | null = null;
  const count = (key: 'mixed' | 'clear'): void => {
    status[key] += 1;
    counted ??= setTimeout(() => {
      counted = null;
      emit({ ...status });
    }, 1000);
  };

  // A blob of the string has the same UTF-8 bytes as the file, so the same keccak. Each code loads once.
  const loaded: Partial<Record<Mixnet, Promise<{ hash: string; url: string }>>> = {};
  const code = (net: Mixnet) =>
    (loaded[net] ??= (net === 'nox' ? bundle : nymBundle ? nymBundle() : Promise.reject(new Error('This app has no Nym worker. Use Nox, or direct RPC.'))).then((text) => ({
      hash: keccak256(toUtf8Bytes(text)),
      url: URL.createObjectURL(new Blob([text], { type: 'text/javascript' })),
    })));
  // The harness reads the specifier through this provider. Its list of places to get the worker is
  // answered with the packaged bytes; the contract still decides: `workerHash()` must equal their
  // keccak, and the harness checks it again.
  const bootstrap = (net: Mixnet) => ({
    request: async ({ method, params }: { method: string; params?: unknown[] }): Promise<unknown> => {
      const data = method === 'eth_call' ? (params?.[0] as { data?: string } | undefined)?.data : undefined;
      if (data === SEL_RESOLVERS) return AbiCoder.defaultAbiCoder().encode(['string[]'], [[(await code(net)).url]]);
      const r = await realFetch(WORKERS[net].bootstrapRpc, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: params ?? [] }),
      });
      const j = (await r.json()) as { result?: unknown; error?: { message: string } };
      if (j.error) throw new Error(j.error.message);
      if (data === SEL_HASH && j.result !== (await code(net)).hash) throw new Error(`The ${WORKERS[net].label} worker in this build is out of date. Update Ender, or use direct RPC.`);
      return j.result;
    },
  });

  // `direct` mode keeps Nox for `private` (a site's icon).
  const mixnet = (): Mixnet => (status.mode === 'nym' ? 'nym' : 'nox');
  let worker: { net: Mixnet; w: AnonRpcWorker } | null = null;
  const ensure = (): AnonRpcWorker => {
    const net = mixnet();
    if (worker?.net === net) return worker.w;
    // One worker at a time: the other mixnet's stops, and its requests in flight fail.
    worker?.w.close();
    report({ state: 'booting', error: null, bootMs: null });
    // A proof blocks this renderer for seconds: with the worker's 5 s default, a late reply skips a
    // tunnel exit for 10 minutes (Canon).
    const w = new AnonRpcWorker({ address: WORKERS[net].specifier, config: { tlsOpenTimeoutMs: 30_000 }, ...(iframeUrl ? { iframeUrl } : {}), preExisting: { rpcProvider: bootstrap(net) } });
    const mine = { net, w };
    worker = mine;
    const started = Date.now();
    w.ready.then(
      () => worker === mine && report({ state: 'ready', bootMs: Date.now() - started }),
      (e: unknown) => {
        if (worker !== mine) return;
        worker = null;
        report({ state: 'error', error: e instanceof Error ? e.message : String(e) });
      },
    );
    return w;
  };

  const viaMixnet = async (url: string, init: RequestInit): Promise<Response> => {
    count('mixed');
    return (ensure().fetch as typeof fetch)(url, init);
  };
  const direct = (url: string, init: RequestInit): Promise<Response> => {
    count('clear');
    return realFetch(url, init);
  };
  const nox: Nox = {
    setMode: (mode) => {
      report({ mode });
      if (mode !== 'direct') ensure();
      return { ...status };
    },
    fetch: (url, init) => (status.mode !== 'direct' && !LOCAL.test(url) ? viaMixnet(url, init) : direct(url, init)),
    private: (url, init) => (LOCAL.test(url) ? direct(url, init) : viaMixnet(url, init)),
  };

  // Every ethers request of this document: RAILGUN's providers.
  FetchRequest.registerGetUrl(async (req) => {
    const res = await nox.fetch(req.url, {
      method: req.method,
      headers: Object.fromEntries(Object.entries(req.headers)),
      body: req.body ? new Uint8Array(req.body) : undefined,
    });
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => (headers[k] = v));
    return { statusCode: res.status, statusMessage: res.statusText, headers, body: new Uint8Array(await res.arrayBuffer()) };
  });
  // The proof-of-innocence node's requests (axios, which uses XHR in a browser unless told).
  axios.defaults.adapter = 'fetch';
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (status.mode !== 'direct' && /^https:/.test(url) && POI_HOSTS.includes(new URL(url).host)) {
      const request = input instanceof Request ? input : null;
      return viaMixnet(url, {
        method: init?.method ?? request?.method,
        headers: init?.headers ?? (request ? Object.fromEntries(request.headers.entries()) : undefined),
        body: init?.body ?? (request && request.method !== 'GET' ? await request.text() : undefined),
      });
    }
    return realFetch(input, init);
  }) as typeof fetch;

  return nox;
};
