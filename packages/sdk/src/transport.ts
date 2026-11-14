import { FetchRequest, decodeBase64, toUtf8Bytes, toUtf8String } from 'ethers';

import { SETTING, readSetting, writeSetting } from './db/settings';
import type { NoxStatus, RpcMode, RpcResponse } from './engine/protocol';
import type { Engine, Sql, Store } from './ports';
import type { AppService } from './session';

/**
 * Where the RPC requests go (Canon's `src/core/transport.ts`). In `nox` mode, every ethers request
 * of the SDK goes to the engine document (`rpcFetch`), which sends it through Nox, the Anon-RPC
 * mixnet worker, as it sends RAILGUN's own: the RPC provider sees that someone asked, not who. In
 * `direct` mode both go straight to the RPC.
 *
 * Fails closed: until the app database gives the user's choice the mode is `nox`, and when the
 * worker cannot start the requests fail. They never go direct on their own.
 */
export type TransportState = {
  mode: RpcMode;
  /** The engine document's worker, as it reported last. */
  nox: NoxStatus['state'];
  error: string | null;
  bootMs: number | null;
  /** This realm's requests (the SDK's), through Nox and direct. */
  mixed: number;
  clear: number;
  /** The engine document's own requests (RAILGUN's, and the proof-of-innocence node's). */
  engine: { mixed: number; clear: number };
};

export type TransportService = Store<TransportState> &
  AppService & {
    /** Saves the mode in the app database and tells the engine document. */
    setMode(mode: RpcMode): Promise<void>;
    /**
     * An HTTP request of the SDK's that is not an ethers request (Ender's sponsor), sent as the RPC
     * requests are: through Nox in `nox` mode. Text bodies.
     */
    fetch: HttpFetch;
    /**
     * A GET for bytes (an image) of a site's choice: through Nox in `nox` mode, a local address too;
     * no redirect in `direct` mode; a body above `maxBytes` is refused while it comes.
     */
    fetchBytes(url: string, maxBytes: number): Promise<{ status: number; type: string; bytes: Uint8Array }>;
  };

/** The part of `fetch` that the SDK uses for a service of its own (Ender's sponsor). */
export type HttpFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<Response>;

/**
 * A body of at most `max` bytes, read as it comes (a larger one is cancelled). React Native's fetch has
 * no stream: there the whole body is read, then checked.
 */
export const readLimited = async (res: Response, max: number): Promise<Uint8Array> => {
  const tooLarge = () => new Error(`The answer is larger than ${max} bytes.`);
  if (Number(res.headers.get('content-length') ?? 0) > max) {
    await res.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  if (!res.body?.getReader) {
    const all = new Uint8Array(await res.arrayBuffer());
    if (all.length > max) throw tooLarge();
    return all;
  }
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

/** An RPC on this device. */
const LOCAL = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/;

export const createTransport = ({ engine }: { engine: Engine }): TransportService => {
  let state: TransportState = { mode: 'nox', nox: 'off', error: null, bootMs: null, mixed: 0, clear: 0, engine: { mixed: 0, clear: 0 } };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<TransportState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };
  const take = (s: NoxStatus): void =>
    set({ nox: s.state, error: s.error, bootMs: s.bootMs, engine: { mixed: s.mixed, clear: s.clear } });

  let db: Sql | null = null;
  /** Tells the engine document the mode; a document that is restarting hears it at its `ready`. */
  const tell = (): Promise<void> =>
    engine.send<NoxStatus>({ type: 'transport', mode: state.mode }).then(take, () => {});

  engine.onEvent((e) => {
    // A new document starts in `nox` mode: it hears the user's choice now.
    if (e.event === 'ready') void tell();
    else if (e.event === 'nox') take(e.status);
  });

  // One hook for every ethers request of this realm.
  const direct = FetchRequest.createGetUrlFunc();
  FetchRequest.registerGetUrl(async (req, signal) => {
    // A chain on this device (a test chain) is out of reach of a mixnet exit, and its requests leave nothing.
    if (state.mode === 'direct' || LOCAL.test(req.url)) {
      set({ clear: state.clear + 1 });
      return direct(req, signal);
    }
    set({ mixed: state.mixed + 1 });
    const res = await engine.send<RpcResponse>({
      type: 'rpcFetch',
      url: req.url,
      method: req.method,
      headers: Object.fromEntries(Object.entries(req.headers)),
      body: req.body ? toUtf8String(req.body) : null,
    });
    return { statusCode: res.status, statusMessage: res.statusText, headers: res.headers, body: toUtf8Bytes(res.body) };
  });

  /** One open or change of mode at a time: a setting read late must not undo a newer choice. */
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(job: () => Promise<T>): Promise<T> => {
    const done = queue.then(job, job);
    queue = done.catch(() => {});
    return done;
  };

  return {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open: (d) =>
      serial(async () => {
        db = d;
        // A setting that cannot be read leaves `nox`: closed, not open.
        const saved = await readSetting(d, SETTING.rpcMode).catch(() => null);
        set({ mode: saved === 'direct' ? 'direct' : 'nox' });
        await tell();
      }),
    close: () => {
      db = null;
    },
    fetch: async (url, init) => {
      if (state.mode === 'direct' || LOCAL.test(url)) {
        set({ clear: state.clear + 1 });
        return fetch(url, init);
      }
      set({ mixed: state.mixed + 1 });
      const res = await engine.send<RpcResponse>({ type: 'rpcFetch', url, method: init.method, headers: init.headers, body: init.body });
      // A status that has no body (204, 304, …) takes none: the constructor throws on any, also an empty one.
      const noBody = [101, 103, 204, 205, 304].includes(res.status);
      return new Response(noBody ? null : res.body, { status: res.status, statusText: res.statusText, headers: res.headers });
    },
    fetchBytes: async (url, maxBytes) => {
      if (state.mode === 'direct') {
        set({ clear: state.clear + 1 });
        // No redirect: the site's https address could send the device to an http or a local one.
        const res = await fetch(url, { redirect: 'error' });
        return { status: res.status, type: res.headers.get('content-type') ?? '', bytes: await readLimited(res, maxBytes) };
      }
      set({ mixed: state.mixed + 1 });
      const res = await engine.send<RpcResponse>({ type: 'rpcFetch', url, method: 'GET', headers: {}, body: null, base64: true, maxBytes });
      const type = Object.entries(res.headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? '';
      return { status: res.status, type, bytes: decodeBase64(res.body) };
    },
    // The new mode at once, here and in the engine document; then it is saved. A failed save rejects:
    // the mode holds for this session, and the next one starts from the saved one.
    setMode: (mode) =>
      serial(async () => {
        set({ mode });
        await tell();
        if (db) await writeSetting(db, SETTING.rpcMode, mode);
      }),
  };
};
