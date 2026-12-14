import { WalletKit, type IWalletKit, type WalletKitTypes } from '@reown/walletkit';
import { Core } from '@walletconnect/core';
import { safeJsonParse, safeJsonStringify } from '@walletconnect/safe-json';
import { buildApprovedNamespaces, getSdkError } from '@walletconnect/utils';

import type { SharedSql } from './db';
import { shownNetworks, type NetworksState } from './networks';
import type { Store } from './ports';
import type { WalletService } from './session';
import { ProviderError, SITE_METHODS, type SiteRequestsService } from './site-requests';
import { siteKey, type SitesService, type Verification } from './sites';

/**
 * WalletConnect (Reown WalletKit), the wallet's side: Ender's `src/lib/walletconnect/` and Canon's
 * `core/wc.ts`, with the decisions in `siteRequests`. A pairing gives a session proposal; the user's
 * yes is a connect of the site (its own address, `createSites`), and each request of the session goes
 * to `siteRequests` on the site's address and on the network that the request names.
 *
 * The client lives from an unlock to the next lock. Its store (its keys, pairings and sessions) is a
 * table of the wallet database, which is encrypted and opens at the unlock. A lock stops the client,
 * ends its relay connection and empties the state: while Ender is locked, no session is in memory, on
 * the relay or readable on the device. A request that a site sends while Ender is locked reaches the
 * client of the next unlock (the relay keeps it). A request that waited for the user at the lock comes
 * again at the next start, and is refused (`firstTime`): Ender cannot know whether it ran. A proposal
 * that waited is lost: the site shows a new code.
 * A reset deletes the wallet database, so the sessions go with it, and the sites are not told.
 */

export type WalletConnectSession = {
  topic: string;
  /** What the site says of itself (its metadata): a claim. */
  name: string;
  url: string;
  icon: string | null;
  /** The session's address (the site's), lower case. */
  address: string;
  /** The site (`sites`) with that address, while unlocked. */
  origin: string | null;
};

export type WalletConnectState = {
  phase: 'off' | 'starting' | 'ready' | 'error';
  error: string | null;
  sessions: WalletConnectSession[];
};

export type WalletConnectService = Store<WalletConnectState> &
  WalletService & {
    /** Pairs with a `wc:` URI (a QR code or a link); its proposal goes to the user as a connect. */
    pair(uri: string): Promise<void>;
    /** Ends a session. The site keeps its address for its next connect. */
    disconnect(topic: string): Promise<void>;
  };

type CoreOptions = NonNullable<ConstructorParameters<typeof Core>[0]>;
type WcCore = InstanceType<typeof Core>;

export type WalletConnectOptions = {
  /** A WalletConnect (Reown) project ID: public, as in every wallet's bundle. */
  projectId: string;
  /** What a site sees of the wallet. */
  metadata: { name: string; description: string; url: string; icons: string[] };
  sites: Pick<SitesService, 'getState' | 'subscribe' | 'preview' | 'disconnect'>;
  siteRequests: Pick<SiteRequestsService, 'getState' | 'subscribe' | 'request'>;
  networks: Store<NetworksState>;
  /** A prefix for its keys: WalletConnect keeps one client for each prefix on `globalThis` (tests have a dapp too). */
  storagePrefix?: string;
  log?: (line: string) => void;
};

const EVENTS = ['accountsChanged', 'chainChanged'];

/**
 * WalletConnect's key-value store, as the `walletconnect` table of the wallet database, with the
 * encoding of its own stores (`safe-json`). `live` is false after the lock of the client's unlock: a
 * read then fails (a start that a lock cut short fails, and the next unlock starts again), and a write
 * is dropped (the database is closed, and the client goes too).
 */
const kvStore = (db: SharedSql, live: () => boolean): NonNullable<CoreOptions['storage']> => {
  const open = (): SharedSql => {
    if (!live()) throw new Error('The wallet is locked.');
    return db;
  };
  return {
    getKeys: async () => (await open().all<{ key: string }>('SELECT key FROM walletconnect')).map((r) => r.key),
    getEntries: async <T>() => (await open().all<{ key: string; value: string }>('SELECT key, value FROM walletconnect')).map((r): [string, T] => [r.key, safeJsonParse(r.value) as T]),
    getItem: async <T>(key: string) => {
      const [row] = await open().all<{ value: string }>('SELECT value FROM walletconnect WHERE key = ?', [key]);
      return row ? (safeJsonParse(row.value) as T) : undefined;
    },
    setItem: async <T>(key: string, value: T) => {
      if (live()) await db.run('INSERT INTO walletconnect (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', [key, safeJsonStringify(value)]);
    },
    removeItem: async (key: string) => {
      if (live()) await db.run('DELETE FROM walletconnect WHERE key = ?', [key]);
    },
  };
};

const STOPPED = 'WalletConnect is stopped: the wallet is locked.';

/** The relayer's provider, as `stop` sees it: its socket connection (`WsConnection`). */
type Provider = { connection?: { socket?: { close(): void }; events?: { on(event: string, l: () => void): void }; register?: unknown } };

/** A provider whose connection makes no socket again (an open, a send), and whose socket that is opening closes at its open. */
const seal = (p: Provider | undefined): void => {
  const c = p?.connection;
  if (!c) return;
  c.register = () => Promise.reject(new Error(STOPPED));
  c.events?.on('open', () => c.socket?.close());
};

/**
 * Stops a client for good: its heartbeat (the expiries), its relay connection, and the relayer's ways
 * to open that connection again by itself (a network change, whose listener cannot be removed; a send;
 * a subscription; a connect that was running at the lock). Then the global client goes, so that
 * nothing names the stopped one.
 */
const stop = async (core: WcCore, globalKey: string): Promise<void> => {
  const relayer = core.relayer as unknown as Record<string, unknown>;
  core.heartbeat.stop();
  // Each way back checks this flag (a connect checks it before each try), and a connect sets it to false.
  Object.defineProperty(relayer, 'transportExplicitlyClosed', { configurable: true, get: () => true, set: () => {} });
  // A connect that was running at the lock (it waited in `createProvider`, or for its socket) gets no socket.
  let provider = relayer.provider as Provider;
  seal(provider);
  Object.defineProperty(relayer, 'provider', {
    configurable: true,
    get: () => provider,
    set: (p: Provider) => {
      seal(p);
      provider = p;
    },
  });
  relayer.transportOpen = async () => {};
  relayer.restartTransport = async () => {};
  relayer.toEstablishConnection = async () => {
    throw new Error(STOPPED);
  };
  await core.relayer.transportClose().catch(() => {});
  // After the close, which uses it: the network listener's "offline" calls it too.
  relayer.transportDisconnect = async () => {};
  const g = globalThis as Record<string, unknown>;
  if (g[globalKey] === core) {
    delete g[globalKey];
    delete g[`${globalKey}_count`];
  }
};

/** Request IDs stay this long in `walletconnect_requests`: longer than WalletConnect lets a request wait (7 days). */
const REQUEST_IDS_KEPT = 30 * 24 * 60 * 60 * 1000;

/**
 * True the first time that any client of this wallet gets the request. A request that an earlier
 * client got (it waited for the user at a lock, or the lock came before WalletConnect wrote that it
 * was answered) comes again at the next start: Ender cannot know whether it ran, so it is refused,
 * and a payment is never sent two times.
 */
const firstTime = async (db: SharedSql, id: number): Promise<boolean> => {
  if ((await db.all('SELECT 1 FROM walletconnect_requests WHERE id = ?', [id])).length) return false;
  await db.run('INSERT INTO walletconnect_requests (id, seen_at) VALUES (?, ?)', [id, Date.now()]);
  return true;
};

/** The URL of a site's key (`siteKey`): an https site's key has no scheme. */
const urlOf = (origin: string): string => (origin.includes('://') ? origin : `https://${origin}`);

export const createWalletConnect = (o: WalletConnectOptions): WalletConnectService => {
  let state: WalletConnectState = { phase: 'off', error: null, sessions: [] };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<WalletConnectState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };
  const log = o.log ?? (() => {});

  let kit: IWalletKit | null = null;
  let core: WcCore | null = null;
  let starting: Promise<void> | null = null;
  let unlocked = false;
  /** The wallet database while unlocked. */
  let db: SharedSql | null = null;
  /** Moves at each open and close: a client of an earlier unlock stops, and its store is dropped. */
  let generation = 0;
  /** The global client of this prefix (WalletConnect's `Core` returns it in place of a new one). */
  const globalKey = `_walletConnectCore_${o.storagePrefix ?? ''}`;
  /**
   * What came while Ender was locked, or before the services that it needs were open (the session
   * opens its services together): handled in order once they are.
   */
  let held: Array<{ id: number; run: (signal: AbortSignal) => void }> = [];
  /** By WalletConnect's ID: each live proposal and request, ended when WalletConnect says it expired. */
  const live = new Map<number, AbortController>();
  const ready = (): boolean =>
    unlocked && o.networks.getState().phase === 'ready' && o.sites.getState().phase === 'ready' && o.siteRequests.getState().phase === 'ready';
  const drain = (): void => {
    while (ready() && held.length) {
      const h = held.shift()!;
      const c = live.get(h.id);
      if (c && !c.signal.aborted) h.run(c.signal);
    }
  };
  const whenReady = (id: number, run: (signal: AbortSignal) => void): void => {
    live.set(id, new AbortController());
    held.push({ id, run });
    drain();
  };
  /** An expired proposal or request: it is not handled, and its question goes from the list. */
  const expire = (id: number): void => {
    live.get(id)?.abort();
    live.delete(id);
    held = held.filter((h) => h.id !== id);
  };
  o.networks.subscribe(drain);
  o.sites.subscribe(drain);
  o.siteRequests.subscribe(drain);

  const addressOf = (s: { namespaces: Record<string, { accounts: string[] }> }): string => s.namespaces.eip155?.accounts?.[0]?.split(':')[2]?.toLowerCase() ?? '';
  const siteOf = (address: string) => (address ? (o.sites.getState().sites.find((x) => x.address === address) ?? null) : null);

  const refresh = (): void => {
    if (!kit) return;
    set({
      sessions: Object.values(kit.getActiveSessions()).map((s) => {
        const address = addressOf(s);
        return { topic: s.topic, name: s.peer.metadata.name, url: s.peer.metadata.url, icon: s.peer.metadata.icons?.[0] ?? null, address, origin: siteOf(address)?.origin ?? null };
      }),
    });
  };

  /** The networks that the wallet shows, as CAIP-2. */
  const chains = (): string[] => shownNetworks(o.networks.getState()).map((n) => `eip155:${n.chainId}`);

  const onProposal = async (k: IWalletKit, p: WalletKitTypes.SessionProposal, signal: AbortSignal): Promise<void> => {
    const reject = (reason: ReturnType<typeof getSdkError>, why: string) => {
      log(`walletconnect: proposal ${p.id} refused: ${why}`);
      // A stopped client sends nothing: its relay connection would open again.
      return kit === k ? k.rejectSession({ id: p.id, reason }).catch(() => {}) : undefined;
    };
    const meta = p.params.proposer.metadata;
    const verified = p.verifyContext?.verified;
    // Where the request came from, as WalletConnect's verify saw it, else what the site says of itself.
    const origin = siteKey(verified?.origin) ?? siteKey(meta?.url);
    const v = verified?.validation;
    const verification: Verification = verified?.isScam ? 'SCAM' : v === 'VALID' || v === 'INVALID' ? v : 'UNKNOWN';
    if (verification === 'SCAM') return reject(getSdkError('USER_REJECTED'), 'WalletConnect flags the site as a scam');
    if (!origin) return reject(getSdkError('UNSUPPORTED_ACCOUNTS'), 'the site has no origin, so it can have no address of its own');
    const url = urlOf(origin);
    const preview = o.sites.preview(url);
    if (!preview) return reject(getSdkError('USER_REJECTED'), 'Ender is locked');
    const namespacesFor = (address: string) =>
      buildApprovedNamespaces({
        proposal: p.params,
        supportedNamespaces: { eip155: { chains: chains(), methods: [...SITE_METHODS], events: EVENTS, accounts: chains().map((c) => `${c}:${address}`) } },
      });
    try {
      // Checked before the question: a network or a method that Ender does not have.
      namespacesFor(preview.address);
    } catch (e) {
      return reject(getSdkError('UNSUPPORTED_CHAINS'), (e as Error).message);
    }
    const before = o.sites.getState().sites.some((x) => x.origin === origin && x.connected);
    let address: string;
    try {
      const got = (await o.siteRequests.request(url, { method: 'eth_requestAccounts' }, { name: meta?.name || null, iconUri: meta?.icons?.[0] ?? null, verification, fresh: true, signal })) as string[];
      address = got[0]!;
    } catch (e) {
      return reject(getSdkError('USER_REJECTED'), e instanceof Error ? e.message : String(e));
    }
    // Again after the question: the user can turn test networks off while it waits. The site's
    // connect is then undone, unless it was connected before.
    let namespaces: ReturnType<typeof namespacesFor>;
    try {
      namespaces = namespacesFor(address);
    } catch (e) {
      if (!before) await o.sites.disconnect(origin).catch(() => {});
      return reject(getSdkError('UNSUPPORTED_CHAINS'), (e as Error).message);
    }
    if (kit !== k) return;
    try {
      await k.approveSession({ id: p.id, namespaces });
      log(`walletconnect: session for ${origin}`);
    } catch (e) {
      // An expired proposal, or a relay that does not answer.
      log(`walletconnect: approve failed: ${e instanceof Error ? e.message : String(e)}`);
      // After a lock the state stays empty: it does not name the site.
      if (kit === k) set({ error: `The connection to ${origin} failed. Ask the site for a new code.` });
    }
    refresh();
  };

  const onRequest = async (k: IWalletKit, r: WalletKitTypes.SessionRequest, signal: AbortSignal): Promise<void> => {
    // A stopped client sends nothing: its relay connection would open again. The next unlock's
    // client gets the request again from its store.
    const answer = async (response: { result: unknown } | { error: { code: number; message: string; data?: unknown } }) =>
      kit !== k ? undefined : k.respondSessionRequest({ topic: r.topic, response: { id: r.id, jsonrpc: '2.0', ...response } as never }).catch((e: unknown) => log(`walletconnect: answer failed: ${String(e)}`));
    const session = k.getActiveSessions()[r.topic];
    const site = session ? siteOf(addressOf(session)) : null;
    if (!session || !site) return answer({ error: { code: 4100, message: 'That site is not connected.' } });
    const chainId = Number(r.params.chainId.split(':')[1]);
    const call = r.params.request as { method: string; params?: unknown[] };
    if (call.method === 'wallet_switchEthereumChain' || call.method === 'wallet_addEthereumChain') {
      // A WalletConnect request names its network, so the switch is the dapp's: Ender tells it with
      // `chainChanged`, for a network of the session only (the site's own RPC is never used).
      let want: number;
      try {
        want = Number(BigInt((call.params?.[0] as { chainId?: string } | undefined)?.chainId ?? ''));
      } catch {
        return answer({ error: { code: -32602, message: 'That is not a chain ID.' } });
      }
      const chains = new Set((session.namespaces.eip155?.accounts ?? []).map((a) => a.split(':').slice(0, 2).join(':')));
      if (!want || !chains.has(`eip155:${want}`)) return answer({ error: { code: 4902, message: 'That network is not in this connection.' } });
      // A session from before the user turned test networks off can still have a hidden one.
      if (!shownNetworks(o.networks.getState()).some((n) => n.chainId === want)) return answer({ error: { code: 4902, message: 'Ender does not have that network.' } });
      if (kit !== k) return;
      try {
        await k.emitSessionEvent({ topic: r.topic, event: { name: 'chainChanged', data: `0x${want.toString(16)}` }, chainId: `eip155:${want}` });
      } catch (e) {
        return answer({ error: { code: -32603, message: `The switch did not reach the site: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200) } });
      }
      return answer({ result: null });
    }
    try {
      const result = await o.siteRequests.request(urlOf(site.origin), call, { chainId, signal });
      await answer({ result });
    } catch (e) {
      const p = e instanceof ProviderError ? e : new ProviderError(-32603, (e instanceof Error ? e.message : String(e)).slice(0, 200));
      await answer({ error: { code: p.code, message: p.message, ...(p.data === undefined ? {} : { data: p.data }) } });
    }
  };

  const start = (): Promise<void> => {
    // With no project ID the client still starts, and only a pairing fails (the relay refuses it): say so now.
    if (!o.projectId.trim()) {
      set({ phase: 'error', error: 'No WalletConnect project ID: the host gives one (a Reown project).' });
      return Promise.resolve();
    }
    if (starting) return starting;
    const d = db;
    if (!d) return Promise.reject(new Error('Unlock the wallet first.'));
    const mine = generation;
    const current = (): boolean => generation === mine;
    set({ phase: 'starting', error: null });
    // A listener can lock at that change: then nothing starts (and no start of an earlier unlock stays in `starting`).
    if (!current()) return Promise.resolve();
    return (starting = (async () => {
      let c: WcCore | null = null;
      try {
        // One client for each unlock, on that unlock's database. WalletConnect keeps the last client of
        // each prefix on globalThis, and its `Core` returns that one (with the store of an earlier unlock).
        const g = globalThis as Record<string, unknown>;
        delete g[globalKey];
        delete g[`${globalKey}_count`];
        c = new Core({ projectId: o.projectId, telemetryEnabled: false, storage: kvStore(d, current), ...(o.storagePrefix ? { customStoragePrefix: o.storagePrefix } : {}) });
        // Known at once: a lock during the start stops it (the core can connect before its kit is ready).
        core = c;
        const k = await WalletKit.init({ core: c, metadata: o.metadata });
        if (!current()) return stop(c, globalKey);
        // Only the client of this unlock acts: a stopped one can still fire a timer.
        k.on('session_proposal', (p) => kit === k && whenReady(p.id, (signal) => void onProposal(k, p, signal).finally(() => live.delete(p.id))));
        k.on('session_request', (r) => {
          if (kit !== k) return;
          void firstTime(d, r.id).then(
            (first) => {
              if (kit !== k) return;
              if (first) whenReady(r.id, (signal) => void onRequest(k, r, signal).finally(() => live.delete(r.id)));
              else void k.respondSessionRequest({ topic: r.topic, response: { id: r.id, jsonrpc: '2.0', error: { code: 4001, message: 'Ender was locked before it answered. Ask again.' } } as never }).catch(() => {});
            },
            // The database closed: a lock came, and this client is stopped.
            () => {},
          );
        });
        // An expired one is not handled, and its question goes (a dapp that has stopped waiting gets no answer).
        k.on('proposal_expire', ({ id }) => kit === k && expire(id));
        k.on('session_request_expire', ({ id }) => kit === k && expire(id));
        k.on('session_delete', () => kit === k && refresh());
        kit = k;
        set({ phase: 'ready' });
        refresh();
        void d.run('DELETE FROM walletconnect_requests WHERE seen_at < ?', [Date.now() - REQUEST_IDS_KEPT]).catch(() => {});
      } catch (e) {
        if (c) {
          if (core === c) core = null;
          await stop(c, globalKey);
        }
        // A lock cut the start short: the next unlock starts again.
        if (!current()) return;
        // A project ID whose allowlist does not have this origin, or no relay: the next unlock tries again.
        starting = null;
        set({ phase: 'error', error: e instanceof Error ? e.message : String(e) });
      }
    })());
  };

  const needKit = (): IWalletKit => {
    // A lock stops the client: no kit while locked.
    if (!kit) throw new Error(state.phase === 'error' ? `WalletConnect did not start: ${state.error}` : unlocked ? 'WalletConnect is starting.' : 'Unlock the wallet first.');
    return kit;
  };

  return {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open: async (d) => {
      db = d;
      unlocked = true;
      drain();
      // Not awaited: the unlock does not wait for the relay. An error is in the state.
      void start().catch(() => {});
    },
    close: () => {
      generation += 1;
      unlocked = false;
      db = null;
      starting = null;
      const c = core;
      kit = null;
      core = null;
      // What waits for the user is not answered: the next unlock's client refuses each such request.
      for (const id of [...live.keys()]) expire(id);
      set({ phase: 'off', error: null, sessions: [] });
      return c ? stop(c, globalKey) : undefined;
    },
    pair: async (uri) => {
      const text = uri.trim();
      if (!/^wc:/i.test(text)) throw new Error('That is not a WalletConnect code (wc:…).');
      await start();
      await needKit().pair({ uri: text });
    },
    disconnect: async (topic) => {
      await needKit().disconnectSession({ topic, reason: getSdkError('USER_DISCONNECTED') });
      refresh();
    },
  };
};
