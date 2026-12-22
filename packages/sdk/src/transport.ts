import { FetchRequest, decodeBase64, toUtf8Bytes, toUtf8String } from 'ethers';

import { SETTING, readSetting, writeSetting } from './db/settings';
import type { NoxStatus, RpcMode, RpcResponse } from './engine/protocol';
import type { Engine, Sql, Store } from './ports';
import type { AppService } from './session';

/**
 * Where the RPC requests go (Canon's `src/core/transport.ts`). In a mixnet mode (`nox`, `nym`),
 * every ethers request of the SDK goes to the engine document (`rpcFetch`), which sends it through
 * that mixnet's Anon-RPC worker, as it sends RAILGUN's own: the RPC provider sees that someone
 * asked, not who. In `direct` mode both go straight to the RPC.
 *
 * Fails closed: until the app database gives the user's choice the mode is `nox`, and when the
 * worker cannot start the requests fail. They never go direct on their own.
 */
export type TransportState = {
  mode: RpcMode;
  /** Allow automatic reverse lookups for public recipients at review time. */
  autoEns: boolean;
  /** The engine document's worker (Nym's in `nym` mode, else Nox's), as it reported last. */
  nox: NoxStatus['state'];
  error: string | null;
  bootMs: number | null;
  /** This realm's requests (the SDK's), through a mixnet and direct. */
  mixed: number;
  clear: number;
  /** The engine document's own requests (RAILGUN's, and the proof-of-innocence node's). */
  engine: { mixed: number; clear: number };
};

export type TransportService = Store<TransportState> &
  AppService & {
    /** Saves the mode in the app database and tells the engine document. */
    setMode(mode: RpcMode): Promise<void>;
    setAutoEns(on: boolean): Promise<void>;
    /**
     * An HTTP request of the SDK's that is not an ethers request (Ender's sponsor), sent as the RPC
     * requests are: through the mixnet in a mixnet mode. Text bodies.
     */
    fetch: HttpFetch;
    /**
     * A GET for bytes (an image) of a site's choice: always through a mixnet (Nox in `direct` mode), with no
     * redirect; a local address is refused, and a body above `maxBytes`.
     */
    fetchBytes(url: string, maxBytes: number): Promise<{ status: number; type: string; bytes: Uint8Array }>;
  };

/** The part of `fetch` that the SDK uses for a service of its own (Ender's sponsor, the swap services). */
export type HttpFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<Response>;

/** An RPC on this device. */
export const isLocalRpc = (url: string): boolean => /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|\?|$)/i.test(url);

export const createTransport = ({ engine }: { engine: Engine }): TransportService => {
  let state: TransportState = { mode: 'nox', autoEns: false, nox: 'off', error: null, bootMs: null, mixed: 0, clear: 0, engine: { mixed: 0, clear: 0 } };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<TransportState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };
  const take = (s: NoxStatus): void =>
    set({ nox: s.state, error: s.error, bootMs: s.bootMs, engine: { mixed: s.mixed, clear: s.clear } });

  let db: Sql | null = null;
  /**
   * The preference saves, in their order, each in the database that was open at its call. They need
   * the database only, never the engine: a close waits for them, and the session closes the database
   * after that. Never rejected: each call gets its own save's error.
   */
  let saves: Promise<unknown> = Promise.resolve();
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
    if (state.mode === 'direct' || isLocalRpc(req.url)) {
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
    open: (d) => {
      // At once: a change in the same turn saves in this database.
      db = d;
      // The read comes after the saves of the changes before this call: it must not read a mode between two of them.
      const before = saves;
      return serial(async () => {
        await before;
        // A setting that cannot be read leaves `nox`: closed, not open.
        const saved = await readSetting(d, SETTING.rpcMode).catch(() => null);
        const autoEns = await readSetting(d, SETTING.autoEns).catch(() => null);
        set({ mode: saved === 'direct' || saved === 'nym' ? saved : 'nox', autoEns: db === d && autoEns === '1' });
        await tell();
      });
    },
    close: () => {
      db = null;
      set({ autoEns: false });
      return saves.then(() => {});
    },
    fetch: async (url, init) => {
      if (state.mode === 'direct' || isLocalRpc(url)) {
        set({ clear: state.clear + 1 });
        return fetch(url, init);
      }
      set({ mixed: state.mixed + 1 });
      const res = await engine.send<RpcResponse>({ type: 'rpcFetch', url, method: init.method, headers: init.headers, body: init.body ?? null });
      // A status that has no body (204, 304, …) takes none: the constructor throws on any, also an empty one.
      const noBody = [101, 103, 204, 205, 304].includes(res.status);
      return new Response(noBody ? null : res.body, { status: res.status, statusText: res.statusText, headers: res.headers });
    },
    // Through a mixnet in every mode: the URL is a site's, and React Native's fetch follows a redirect
    // (to a local address too) whatever `redirect` says. The engine refuses redirects and local hosts.
    fetchBytes: async (url, maxBytes) => {
      set({ mixed: state.mixed + 1 });
      const res = await engine.send<RpcResponse>({ type: 'rpcFetch', url, method: 'GET', headers: {}, body: null, base64: true, maxBytes });
      const type = Object.entries(res.headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? '';
      return { status: res.status, type, bytes: decodeBase64(res.body) };
    },
    setAutoEns: (on) => {
      const d = db;
      if (!d) return Promise.reject(new Error('Unlock the wallet first.'));
      const saved = saves.then(async () => {
        await writeSetting(d, SETTING.autoEns, on ? '1' : '0');
        if (db === d) set({ autoEns: on });
      });
      saves = saved.catch(() => {});
      return saved;
    },
    // The new mode here and in the engine document, in the order of the calls, and its save at once in
    // the database of the call: a lock while the engine answers must not drop the save (the next unlock
    // would read the old mode). A failed save rejects: the mode holds for this session, and the next
    // one starts from the saved one.
    setMode: (mode) => {
      const d = db;
      const saved = d ? saves.then(() => writeSetting(d, SETTING.rpcMode, mode)) : Promise.resolve();
      saves = saved.catch(() => {});
      const applied = serial(async () => {
        set({ mode });
        await tell();
      });
      return Promise.allSettled([applied, saved]).then((results) => {
        for (const r of results) if (r.status === 'rejected') throw r.reason;
      });
    },
  };
};
