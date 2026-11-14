import { WalletKit, type IWalletKit, type WalletKitTypes } from '@reown/walletkit';
import { Core } from '@walletconnect/core';
import { buildApprovedNamespaces, getSdkError } from '@walletconnect/utils';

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
 * The client starts at the first unlock and stays: its sessions live in its own store, and outlast a
 * lock. A proposal or a request that comes while Ender is locked waits for the next unlock.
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

export type WalletConnectOptions = {
  /** A WalletConnect (Reown) project ID: public, as in every wallet's bundle. */
  projectId: string;
  /** What a site sees of the wallet. */
  metadata: { name: string; description: string; url: string; icons: string[] };
  sites: Pick<SitesService, 'getState' | 'preview'>;
  siteRequests: Pick<SiteRequestsService, 'request'>;
  networks: Store<NetworksState>;
  /** WalletConnect's key-value store (its keys and sessions); else its default for the platform (IndexedDB in a page). */
  storage?: CoreOptions['storage'];
  /** A prefix for its keys, for two clients on one store (tests). */
  storagePrefix?: string;
  log?: (line: string) => void;
};

const EVENTS = ['accountsChanged', 'chainChanged'];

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
  let starting: Promise<void> | null = null;
  let unlocked = false;
  /** What came while Ender was locked: handled at the next unlock, in order. */
  let held: Array<() => void> = [];
  const whenUnlocked = (run: () => void): void => {
    if (unlocked) run();
    else held.push(run);
  };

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

  const onProposal = async (k: IWalletKit, p: WalletKitTypes.SessionProposal): Promise<void> => {
    const reject = (reason: ReturnType<typeof getSdkError>, why: string) => {
      log(`walletconnect: proposal ${p.id} refused: ${why}`);
      return k.rejectSession({ id: p.id, reason }).catch(() => {});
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
    let address: string;
    try {
      const got = (await o.siteRequests.request(url, { method: 'eth_requestAccounts' }, { name: meta?.name || null, iconUri: meta?.icons?.[0] ?? null, verification, fresh: true })) as string[];
      address = got[0]!;
    } catch (e) {
      return reject(getSdkError('USER_REJECTED'), e instanceof Error ? e.message : String(e));
    }
    try {
      await k.approveSession({ id: p.id, namespaces: namespacesFor(address) });
      log(`walletconnect: session for ${origin}`);
    } catch (e) {
      // An expired proposal, or a relay that does not answer.
      log(`walletconnect: approve failed: ${e instanceof Error ? e.message : String(e)}`);
      set({ error: `The connection to ${origin} failed. Ask the site for a new code.` });
    }
    refresh();
  };

  const onRequest = async (k: IWalletKit, r: WalletKitTypes.SessionRequest): Promise<void> => {
    const answer = (response: { result: unknown } | { error: { code: number; message: string; data?: unknown } }) =>
      k.respondSessionRequest({ topic: r.topic, response: { id: r.id, jsonrpc: '2.0', ...response } as never }).catch((e: unknown) => log(`walletconnect: answer failed: ${String(e)}`));
    const session = k.getActiveSessions()[r.topic];
    const site = session ? siteOf(addressOf(session)) : null;
    if (!site) return answer({ error: { code: 4100, message: 'That site is not connected.' } });
    const chainId = Number(r.params.chainId.split(':')[1]);
    try {
      const result = await o.siteRequests.request(urlOf(site.origin), r.params.request as { method: string; params?: unknown[] }, { chainId });
      await answer({ result });
    } catch (e) {
      const p = e instanceof ProviderError ? e : new ProviderError(-32603, (e instanceof Error ? e.message : String(e)).slice(0, 200));
      await answer({ error: { code: p.code, message: p.message, ...(p.data === undefined ? {} : { data: p.data }) } });
    }
  };

  const start = (): Promise<void> =>
    (starting ??= (async () => {
      set({ phase: 'starting', error: null });
      try {
        const core = new Core({ projectId: o.projectId, telemetryEnabled: false, ...(o.storage ? { storage: o.storage } : {}), ...(o.storagePrefix ? { customStoragePrefix: o.storagePrefix } : {}) });
        const k = await WalletKit.init({ core, metadata: o.metadata });
        k.on('session_proposal', (p) => whenUnlocked(() => void onProposal(k, p)));
        k.on('session_request', (r) => whenUnlocked(() => void onRequest(k, r)));
        k.on('session_delete', () => refresh());
        kit = k;
        set({ phase: 'ready' });
        refresh();
      } catch (e) {
        // A project ID whose allowlist does not have this origin, or no relay: the next unlock tries again.
        starting = null;
        set({ phase: 'error', error: e instanceof Error ? e.message : String(e) });
      }
    })());

  const needKit = (): IWalletKit => {
    if (!kit) throw new Error(state.phase === 'error' ? `WalletConnect did not start: ${state.error}` : 'WalletConnect is starting.');
    return kit;
  };

  return {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open: async () => {
      unlocked = true;
      const waiting = held;
      held = [];
      for (const run of waiting) run();
      // Not awaited: the unlock does not wait for the relay.
      void start().then(refresh);
    },
    close: () => {
      unlocked = false;
      refresh();
    },
    reset: async () => {
      // The sessions are the reset wallet's: each one ends.
      if (!kit) return;
      for (const topic of Object.keys(kit.getActiveSessions())) await kit.disconnectSession({ topic, reason: getSdkError('USER_DISCONNECTED') }).catch(() => {});
      held = [];
      refresh();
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
