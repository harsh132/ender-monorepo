import { BUILT_IN_NETWORKS, BUILT_IN_TOKENS, shownNetworks, type NetworksState } from './networks';
import type { Store } from './ports';
import type { WalletService } from './session';
import type { HttpFetch } from './transport';

/**
 * The US dollar price of each asset, for the amounts that the UI shows in dollars. The prices come
 * from a `PriceSource`. Today the only source is `fixedPrices`; a real provider is one more
 * `PriceSource`, and several providers are one `PriceSource` that asks the others.
 */

/** A network's native currency (`address` null) or one of its tokens. Never a symbol: any token can call itself "USDC". */
export type Asset = { chainId: number; address: string | null };

/**
 * Gives, for each asset, the US dollars of one whole token, or null for no price, in the same
 * order. Many assets in one call: a real provider then needs one request. `fetch` is the SDK's
 * transport (Nox in `nox` mode): a provider must send its requests through it, so that it does not
 * learn the device's IP address.
 */
export type PriceSource = (assets: readonly Asset[], fetch: HttpFetch) => Promise<Array<number | null>>;

/** The key of an asset in `PricesState.prices`. The UI makes the same key to read a price. */
export const priceKey = (chainId: number, address: string | null): string => `${chainId}:${address?.toLowerCase() ?? 'native'}`;

/**
 * Fixed development values for mainnets, set on 2026-12-03. They never change.
 */
const FIXED_USD: Readonly<Record<string, number>> = {
  ETH: 3000,
  WETH: 3000,
  POL: 0.5,
  WPOL: 0.5,
  BNB: 450,
  WBNB: 450,
  WBTC: 100_000,
  BTCB: 100_000,
  ARB: 0.5,
  USDC: 1,
  'USDC.e': 1,
  USDT: 1,
  USDT0: 1,
  DAI: 1,
};

/** By `priceKey`, from the SDK's own lists: a token that the user adds is not in them, also with the symbol "USDC". */
const FIXED: ReadonlyMap<string, number> = new Map(
  BUILT_IN_NETWORKS.filter((n) => !n.isTestnet).flatMap((n) => [
    [priceKey(n.chainId, null), FIXED_USD[n.nativeCurrency.symbol]],
    ...(BUILT_IN_TOKENS[n.chainId] ?? []).map((t) => [priceKey(n.chainId, t.address), FIXED_USD[t.symbol]] as const),
  ]).filter((e): e is [string, number] => e[1] !== undefined),
);

/** The source until a real provider comes: no request. */
export const fixedPrices: PriceSource = async (assets) => assets.map((a) => FIXED.get(priceKey(a.chainId, a.address)) ?? null);

export type Price = { usd: number; /** When the source gave it (ms since the epoch). */ at: number };

export type PricesState = {
  /** `locked`: no prices. `loading`: a request runs (the prices from before stay). */
  phase: 'locked' | 'loading' | 'ready' | 'error';
  /** By `priceKey`. An asset with no price is not here. */
  prices: Record<string, Price>;
  /** The last request's error; the prices from before stay. */
  error: string | null;
};

export type PricesService = Store<PricesState> &
  WalletService & {
    /** Asks the source again. Ends when the answer is in the state. */
    refresh(): Promise<void>;
  };

export type PricesOptions = {
  networks: Store<NetworksState>;
  fetch: HttpFetch;
  /** None: `fixedPrices`. */
  source?: PriceSource;
  /** How long the source has to answer. */
  timeoutMs?: number;
  /** Asks again after this time. None: only at a change of the networks and at `refresh` (the fixed prices never change). */
  refreshMs?: number;
};

/**
 * A wallet service, not an app service: the prices are for the balances, which show only after an
 * unlock, so a real provider gets no request while the wallet is locked, and a lock stops a periodic
 * refresh. It waits for the network list, which the app database gives (in the extension it opens
 * with the session too, after this service).
 */
export const createPrices = ({ networks, fetch, source = fixedPrices, timeoutMs = 15_000, refreshMs }: PricesOptions): PricesService => {
  let state: PricesState = { phase: 'locked', prices: {}, error: null };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<PricesState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };
  let opened = false;
  /** Moves at each request and at each close: only the newest request's answer shows. */
  let generation = 0;
  /** The assets of the last request, as one string: a change of the networks that does not change them asks nothing. */
  let asked: string | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  /**
   * The native currency and every built-in token of each built-in mainnet, not what the
   * wallet holds: the source then cannot learn the user's tokens. A network that the user added is
   * not in the request: the source must not learn which networks the user added, either. Null
   * until the network list is open.
   */
  const assets = (): Asset[] | null => {
    const s = networks.getState();
    if (s.phase !== 'ready') return null;
    return shownNetworks(s)
      .filter((n) => n.builtIn && !n.isTestnet)
      .flatMap((n) => [{ chainId: n.chainId, address: null }, ...(BUILT_IN_TOKENS[n.chainId] ?? []).map((t) => ({ chainId: n.chainId, address: t.address }))]);
  };

  const load = async (list: Asset[]): Promise<void> => {
    const mine = ++generation;
    asked = list.map((a) => priceKey(a.chainId, a.address)).join(' ');
    if (!list.length) return set({ phase: 'ready', prices: {}, error: null });
    // Discard stale quotes immediately when a network is removed or marked as a testnet.
    const keys = new Set(list.map((a) => priceKey(a.chainId, a.address)));
    set({ phase: 'loading', prices: Object.fromEntries(Object.entries(state.prices).filter(([key]) => keys.has(key))) });
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const answer = await Promise.race([
        source(list, fetch),
        new Promise<never>((_, reject) => (deadline = setTimeout(() => reject(new Error('The price source did not answer in time.')), timeoutMs))),
      ]);
      if (!Array.isArray(answer) || answer.length !== list.length) throw new Error(`The price source gave ${Array.isArray(answer) ? answer.length : 'no'} answers for ${list.length} assets.`);
      if (mine !== generation) return;
      const at = Date.now();
      const prices: Record<string, Price> = {};
      list.forEach((a, i) => {
        const usd = answer[i];
        if (typeof usd === 'number' && Number.isFinite(usd) && usd > 0) prices[priceKey(a.chainId, a.address)] = { usd, at };
      });
      set({ phase: 'ready', prices, error: null });
    } catch (e) {
      if (mine === generation) set({ phase: 'error', error: e instanceof Error ? e.message : String(e) });
    } finally {
      clearTimeout(deadline);
    }
  };

  const onNetworks = (): void => {
    if (!opened) return;
    const list = assets();
    if (list && list.map((a) => priceKey(a.chainId, a.address)).join(' ') !== asked) void load(list);
  };
  networks.subscribe(onNetworks);

  const refresh = (): Promise<void> => {
    if (!opened) return Promise.reject(new Error('Unlock the wallet first.'));
    const list = assets();
    return list ? load(list) : Promise.resolve();
  };

  return {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open: async () => {
      opened = true;
      asked = null;
      set({ phase: 'loading', error: null });
      if (timer) clearInterval(timer);
      if (refreshMs) timer = setInterval(() => void refresh(), refreshMs);
      const list = assets();
      if (list) await load(list);
    },
    close: () => {
      opened = false;
      generation++;
      if (timer) clearInterval(timer);
      timer = null;
      set({ phase: 'locked', prices: {}, error: null });
    },
    refresh,
  };
};
