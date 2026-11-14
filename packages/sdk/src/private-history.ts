import { formatUnits } from 'ethers';

import type { BalancesService } from './balances';
import type { HistoryAmount, HistoryItem } from './engine/protocol';
import { RAILGUN_NETWORKS, type NetworksState } from './networks';
import type { Engine, Store } from './ports';
import type { WalletService } from './session';
import { HIDDEN, type TokensService } from './tokens';

/**
 * The private activity: each private transaction of the wallet on the RAILGUN networks that show
 * (a make private, a make public, a send, a receive), from RAILGUN's engine, which builds it from
 * the wallet's own notes. No server: the received payments that Ender's backend gave are here too.
 * A network is read again each time the engine gives its balances (a scan, its poller), and it is
 * forgotten at each lock.
 */

export type PrivateMove = {
  token: string;
  symbol: string;
  /** False for a token that is not built in: its symbol is its contract's claim. */
  builtIn: boolean;
  raw: string;
  amount: string;
  /**
   * A send or a make public: the recipient. A receive: the sender's 0zk address as the sender wrote
   * it (the sender chooses it: a claim, not a proof), or null.
   */
  address: string | null;
  /** The sender's text, without hidden characters, at most 280 characters. */
  memo: string | null;
};

export type PrivateActivity = {
  /** The network's key. */
  network: string;
  chainId: number;
  txid: string;
  /** The block time in ms; null when the engine has none. */
  time: number | null;
  block: number | null;
  kind: HistoryItem['category'];
  received: PrivateMove[];
  sent: PrivateMove[];
  unshielded: PrivateMove[];
  broadcasterFee: PrivateMove | null;
  /** It moved NFTs too, which these lists do not show: a UI says so. */
  nfts: boolean;
};

export type PrivateHistoryState = {
  /**
   * Newest first by time; then the items with no time (the engine may have none for an old note),
   * by network, newest block first: a UI shows them as of an unknown time, not as new.
   */
  items: PrivateActivity[];
  /** By network key: the last read failed (its earlier items stay). */
  errors: Record<string, string>;
};

export type PrivateHistoryService = Store<PrivateHistoryState> & WalletService;

const MEMO_MAX = 280;

export const createPrivateHistory = ({
  engine,
  balances,
  tokens,
  networks,
  readMs = 120_000,
}: {
  engine: Engine;
  balances: Pick<BalancesService, 'getState' | 'subscribe' | 'walletId'>;
  tokens: Pick<TokensService, 'getState' | 'subscribe'>;
  networks: Store<NetworksState>;
  /** The most that one history read may take (default 120 s). */
  readMs?: number;
}): PrivateHistoryService => {
  let state: PrivateHistoryState = { items: [], errors: {} };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<PrivateHistoryState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };

  /** By network key: the engine's items, as it gave them. */
  let raw = new Map<string, HistoryItem[]>();
  let errors: Record<string, string> = {};
  /** By network key: the balances' `updatedAt` that the last read started for. */
  let seen = new Map<string, number>();
  /** Networks that a read runs for, and networks that changed during it. */
  let running = new Set<string>();
  let dirty = new Set<string>();
  let generation = 0;
  let open = false;
  let stops: Array<() => void> = [];

  const move = (chainId: number, a: HistoryAmount): PrivateMove => {
    const t = tokens.getState().tokens.find((k) => k.chainId === chainId && k.address === a.token);
    const memo = a.memo?.replace(HIDDEN, '').trim().slice(0, MEMO_MAX) || null;
    return {
      token: a.token,
      symbol: t?.symbol ?? `${a.token.slice(0, 6)}…`,
      builtIn: t?.builtIn ?? false,
      raw: a.amount,
      amount: t ? formatUnits(BigInt(a.amount), t.decimals) : a.amount,
      address: a.address,
      memo,
    };
  };

  /** The items of the networks that show now, with the tokens' symbols. */
  const show = (): void => {
    const b = balances.getState();
    const items: PrivateActivity[] = [];
    for (const scan of b.scans) {
      const chainId = chainIdOf(scan.network);
      if (chainId == null) continue;
      for (const h of raw.get(scan.network) ?? [])
        items.push({
          network: scan.network,
          chainId,
          txid: h.txid,
          time: h.time == null ? null : h.time * 1000,
          block: h.block,
          kind: h.category,
          received: h.received.map((a) => move(chainId, a)),
          sent: h.sent.map((a) => move(chainId, a)),
          unshielded: h.unshielded.map((a) => move(chainId, a)),
          broadcasterFee: h.broadcasterFee ? move(chainId, h.broadcasterFee) : null,
          nfts: h.nfts,
        });
    }
    // Block numbers mean something only on their own network.
    const order = new Map(b.scans.map((x, i) => [x.network, i]));
    items.sort((x, y) => {
      if (x.time != null && y.time != null) return y.time - x.time;
      if (x.time != null || y.time != null) return x.time != null ? -1 : 1;
      return order.get(x.network)! - order.get(y.network)! || (y.block ?? 0) - (x.block ?? 0);
    });
    const shown = new Set(b.scans.map((s) => s.network));
    set({ items, errors: Object.fromEntries(Object.entries(errors).filter(([k]) => shown.has(k))) });
  };

  /** Reads the network's history; a change during the read reads it again. Only this unlock's answers count. */
  const read = (key: string): void => {
    dirty.add(key);
    if (running.has(key)) return;
    const mine = generation;
    const busy = running;
    busy.add(key);
    void (async () => {
      try {
        while (dirty.delete(key)) {
          const id = balances.walletId();
          const networkName = RAILGUN_NETWORKS[key];
          if (!id || !networkName) return;
          try {
            // A deadline: an answer that never comes must not hold the network's reads until the lock.
            let timer: ReturnType<typeof setTimeout> | undefined;
            const items = await Promise.race([
              engine.send<HistoryItem[]>({ type: 'history', networkName, walletId: id }),
              new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('The engine did not give the history in time.')), readMs))),
            ]).finally(() => clearTimeout(timer));
            if (mine !== generation) return;
            raw.set(key, items);
            delete errors[key];
          } catch (e) {
            if (mine !== generation) return;
            errors[key] = e instanceof Error ? e.message : String(e);
          }
          show();
        }
      } finally {
        busy.delete(key);
      }
    })();
  };

  /** Each network whose balances the engine gave since its last read. */
  const onBalances = (): void => {
    if (!open) return;
    const b = balances.getState();
    for (const scan of b.scans) {
      if (scan.updatedAt == null || seen.get(scan.network) === scan.updatedAt) continue;
      seen.set(scan.network, scan.updatedAt);
      read(scan.network);
    }
    show();
  };

  const chainIdOf = (key: string): number | null => networks.getState().networks.find((n) => n.key === key)?.chainId ?? null;

  return {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open: async () => {
      open = true;
      stops = [balances.subscribe(onBalances), tokens.subscribe(show)];
      onBalances();
    },
    close: () => {
      open = false;
      generation++;
      for (const s of stops) s();
      stops = [];
      raw = new Map();
      errors = {};
      seen = new Map();
      running = new Set();
      dirty = new Set();
      set({ items: [], errors: {} });
    },
  };
};
