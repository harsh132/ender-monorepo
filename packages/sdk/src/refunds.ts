import type { BalancesService } from './balances';
import type { UsedAddress } from './engine/protocol';
import { RAILGUN_NETWORKS, type NetworksState } from './networks';
import type { Engine, Store } from './ports';
import { read } from './public-balances';
import { providerFor } from './rpc';
import type { SendService } from './send';
import type { WalletService } from './session';
import type { TokensState } from './tokens';

/**
 * Money that came back to a one-time address after a private payment or swap used it: a swap's or a
 * bridge's refund, or a payment that its receiver returned. `spend.previewRecover` brings it back to
 * the private balance. Plain JSON, so that it can cross a Chrome port.
 */
export type Refund = {
  /** The network's key. */
  network: string;
  chainId: number;
  /** The one-time address, lower case. */
  address: string;
  /** Lower case; null for the native currency. */
  token: string | null;
  symbol: string;
  /** False for a token that the user added: its symbol can copy another token's. */
  builtIn: boolean;
  decimals: number;
  /** Base units. */
  raw: string;
  /** When it was read, in ms. */
  readAt: number;
};

export type RefundsState = {
  refunds: Refund[];
  /** A look runs. */
  checking: boolean;
  /** By network key: the last look could not read every address; what it found before stays. */
  errors: Record<string, string>;
};

export type RefundsService = Store<RefundsState> &
  WalletService & {
    /** Looks at every one-time address that the wallet used, on the networks whose private balance is open. */
    check(): Promise<void>;
  };

/** The look after an unlock takes the addresses that were used in this time: a refund comes soon, or on request. */
const RECENT_MS = 30 * 24 * 60 * 60 * 1000;

/** Between two addresses: asked together, an RPC would see that they are one person's. */
const PAUSE_MS = 3_000;

const NO_ANSWER = 'The network did not answer for each one-time address.';

/** The reads of an address after a recovery from it: its old rows would offer money that is not there any more. */
const TRIES = 3;

/**
 * Looks for refunds one time for each network in an unlock, after the first read of its private
 * balance, and when the host asks (`check`). Each address has its own requests, with a pause after
 * them: never two addresses in one request.
 *
 * ponytail: the RPC can still guess from the times that the addresses are one wallet's; through the
 * mixnet it does not see whose. A different RPC for each address is the fix.
 */
export const createRefunds = ({
  engine,
  networks,
  tokens,
  balances,
  send,
  pauseMs = PAUSE_MS,
  recentMs = RECENT_MS,
}: {
  engine: Engine;
  networks: Store<NetworksState>;
  tokens: Store<TokensState>;
  balances: Pick<BalancesService, 'getState' | 'subscribe' | 'walletId' | 'loadNetwork'>;
  send: Pick<SendService, 'getState' | 'subscribe'>;
  pauseMs?: number;
  recentMs?: number;
}): RefundsService => {
  let state: RefundsState = { refunds: [], checking: false, errors: {} };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<RefundsState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };
  /** Moves at each open and close: a look of an earlier unlock writes nothing. */
  let session = 0;
  let open = false;
  let stops: Array<() => void> = [];
  /** The networks that this unlock looked at by itself. */
  let looked = new Set<string>();
  /** The recoveries whose end was seen, with that end: a lost one can still arrive. `history`: the ends of earlier unlocks are in it, which need no read. */
  let ended = new Set<string>();
  let history = false;
  /** One look at a time. */
  let queue: Promise<void> = Promise.resolve();
  let waiting = 0;

  /** The native currency and each listed token at one address. Gives false when a read failed: then the address keeps its rows. */
  const readAddress = async (key: string, address: string, mine: number): Promise<boolean> => {
    const n = networks.getState().networks.find((m) => m.key === key);
    if (!n) return true;
    const assets = [{ token: null, ...n.nativeCurrency, builtIn: true }, ...tokens.getState().tokens.filter((t) => t.chainId === n.chainId).map((t) => ({ ...t, token: t.address }))];
    const provider = providerFor(n);
    try {
      const raws = await Promise.allSettled(assets.map((a) => read(provider, a.token, address)));
      if (mine !== session) return true;
      const readAt = Date.now();
      const old = state.refunds.filter((r) => r.network === key && r.address === address);
      const rows = assets.flatMap((a, i): Refund[] => {
        const raw = raws[i]!;
        if (raw.status === 'rejected') return old.filter((r) => r.token === a.token);
        return raw.value > 0n ? [{ network: key, chainId: n.chainId, address, token: a.token, symbol: a.symbol, builtIn: a.builtIn, decimals: a.decimals, raw: raw.value.toString(), readAt }] : [];
      });
      set({ refunds: [...state.refunds.filter((r) => !old.includes(r)), ...rows] });
      return raws.every((r) => r.status === 'fulfilled');
    } finally {
      provider.destroy();
    }
  };

  /** The error of a network; null takes it away. */
  const fail = (key: string, error: string | null): void => {
    const { [key]: _, ...others } = state.errors;
    set({ errors: error ? { ...others, [key]: error } : others });
  };

  /** After the looks that run. A lock ends it. */
  const enqueue = (work: (mine: number) => Promise<void>): Promise<void> => {
    const mine = session;
    waiting += 1;
    set({ checking: true });
    queue = queue
      .then(() => (mine === session ? work(mine) : undefined))
      .catch(() => {})
      .finally(() => {
        if (mine === session && --waiting === 0) set({ checking: false });
      });
    return queue;
  };

  /** `since`: only the addresses that were used after this (ms), and those with no known time. */
  const look = (key: string, since: number): Promise<void> =>
    enqueue(async (mine) => {
      const networkName = RAILGUN_NETWORKS[key];
      const walletId = balances.walletId();
      if (!networkName || !walletId) return;
      let error: string | null = null;
      try {
        await balances.loadNetwork(key);
        const used = await engine.send<UsedAddress[]>({ type: 'usedAddresses', networkName, walletId });
        for (const { address } of used.filter((u) => u.time === null || u.time * 1000 >= since)) {
          if (mine !== session) return;
          if (!(await readAddress(key, address, mine))) error = NO_ANSWER;
          await new Promise((ok) => setTimeout(ok, pauseMs));
        }
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
      }
      if (mine !== session) return;
      fail(key, error);
    });

  /** The networks whose private balance was read in this unlock. */
  const readNetworks = (): string[] => balances.getState().scans.filter((s) => s.checkedAt != null && s.status === 'done').map((s) => s.network);

  const onBalances = (): void => {
    if (!open || tokens.getState().phase !== 'ready') return;
    for (const key of readNetworks()) {
      if (looked.has(key)) continue;
      looked.add(key);
      void look(key, Date.now() - recentMs);
    }
  };

  /** A recovery that ended changed its address: read that one again. */
  const onSend = (): void => {
    const { phase, transactions } = send.getState();
    if (!open || phase !== 'ready') return;
    const fresh = history;
    history = true;
    for (const t of transactions) {
      if (t.kind !== 'recover' || t.status === 'pending' || !t.to || ended.has(`${t.id} ${t.status}`)) continue;
      ended.add(`${t.id} ${t.status}`);
      if (!fresh) continue;
      const address = t.to.toLowerCase();
      // Also with no row: a look that runs can have read the address before this end.
      const key = networks.getState().networks.find((n) => n.builtIn && n.chainId === t.chainId)?.key;
      if (!key) continue;
      void enqueue(async (mine) => {
        for (let i = 0; i < TRIES && mine === session; i++) {
          if (await readAddress(key, address, mine)) return;
          await new Promise((ok) => setTimeout(ok, pauseMs));
        }
        if (mine === session) fail(key, NO_ANSWER);
      });
    }
  };

  return {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open: async () => {
      session += 1;
      open = true;
      for (const stop of stops) stop();
      stops = [balances.subscribe(onBalances), tokens.subscribe(onBalances), send.subscribe(onSend)];
      onSend();
      onBalances();
    },
    close: () => {
      session += 1;
      open = false;
      for (const stop of stops) stop();
      stops = [];
      looked = new Set();
      ended = new Set();
      history = false;
      waiting = 0;
      set({ refunds: [], checking: false, errors: {} });
    },
    check: async () => {
      if (!open) throw new Error('Unlock the wallet first.');
      const keys = readNetworks();
      for (const key of keys) looked.add(key);
      await Promise.all(keys.map((key) => look(key, 0)));
    },
  };
};
