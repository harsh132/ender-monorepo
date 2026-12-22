// `bun test` in packages/sdk: the prices, from the fixed source and from scripted sources. No network.
import { expect, test } from 'bun:test';

import {
  BUILT_IN_NETWORKS,
  BUILT_IN_TOKENS,
  createPrices,
  fixedPrices,
  priceKey,
  type Asset,
  type HttpFetch,
  type NetworksState,
  type PriceSource,
  type SharedSql,
  type Store,
} from '../src';

const noFetch: HttpFetch = () => Promise.reject(new Error('no request in this test'));
const DB = {} as SharedSql;
const SEPOLIA_USDC = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';
const MAINNET_USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const MAINNET_WBTC = '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599';

/** A network list that the test changes. */
const fakeNetworks = (s: Partial<NetworksState> = {}) => {
  let state: NetworksState = {
    phase: 'ready',
    networks: [...BUILT_IN_NETWORKS],
    active: BUILT_IN_NETWORKS[3]!,
    showTestnets: true,
    error: null,
    ...s,
  };
  const listeners = new Set<() => void>();
  const store: Store<NetworksState> & { set(patch: Partial<NetworksState>): void } = {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    set: (patch) => {
      state = { ...state, ...patch };
      for (const l of listeners) l();
    },
  };
  return store;
};

/** A source that records each call and answers with `answer`, or with the fixed prices. */
const recording = (answer?: (assets: readonly Asset[]) => Promise<Array<number | null>>) => {
  const calls: Asset[][] = [];
  const source: PriceSource = (assets, fetch) => {
    calls.push([...assets]);
    return answer ? answer(assets) : fixedPrices(assets, fetch);
  };
  return { calls, source };
};

/** A promise that the test ends by hand. */
const deferred = <T>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

test('fixed prices: by chain ID and address, with no market quotes on testnets', async () => {
  const [usdcSepolia, usdcMainnet, wbtc, ethSepolia, ethMainnet, pol] = await fixedPrices(
    [
      { chainId: 11155111, address: SEPOLIA_USDC },
      { chainId: 1, address: MAINNET_USDC.toUpperCase().replace('0X', '0x') },
      { chainId: 1, address: MAINNET_WBTC },
      { chainId: 11155111, address: null },
      { chainId: 1, address: null },
      { chainId: 137, address: null },
    ],
    noFetch,
  );
  expect(usdcSepolia).toBeNull();
  expect(usdcMainnet).toBe(1);
  expect(wbtc).toBeGreaterThan(1);
  expect(ethSepolia).toBeNull();
  expect(ethMainnet).toBeGreaterThan(1);
  expect(pol).toBeGreaterThan(0);
  const all: Asset[] = BUILT_IN_NETWORKS.filter((n) => !n.isTestnet).flatMap((n) => [{ chainId: n.chainId, address: null }, ...(BUILT_IN_TOKENS[n.chainId] ?? []).map((t) => ({ chainId: n.chainId, address: t.address }))]);
  expect((await fixedPrices(all, noFetch)).every((p) => typeof p === 'number' && p > 0)).toBe(true);
});

test('fixed prices: a token that is not built in has no price, also one that calls itself "USDC"; so has an unknown chain', async () => {
  const fakeUsdc = '0x000000000000000000000000000000000000dead';
  expect(await fixedPrices([{ chainId: 11155111, address: fakeUsdc }, { chainId: 1, address: SEPOLIA_USDC }, { chainId: 84532, address: null }], noFetch)).toEqual([null, null, null]);
});

test('priceKey: lower case, and "native" for the native currency', () => {
  expect(priceKey(1, MAINNET_USDC.toUpperCase().replace('0X', '0x'))).toBe(`1:${MAINNET_USDC}`);
  expect(priceKey(1, null)).toBe('1:native');
});

test('prices: no prices while locked; after the open, the price of each asset with its time; a lock forgets them', async () => {
  const networks = fakeNetworks();
  const prices = createPrices({ networks, fetch: noFetch });
  expect(prices.getState()).toEqual({ phase: 'locked', prices: {}, error: null });
  const before = Date.now();
  await prices.open(DB, '');
  const s = prices.getState();
  expect(s.phase).toBe('ready');
  expect(s.prices[priceKey(11155111, SEPOLIA_USDC)]).toBeUndefined();
  expect(s.prices[priceKey(1, null)]?.usd).toBeGreaterThan(1);
  expect(s.prices[priceKey(1, null)]!.at).toBeGreaterThanOrEqual(before);
  prices.close();
  expect(prices.getState()).toEqual({ phase: 'locked', prices: {}, error: null });
  await expect(prices.refresh()).rejects.toThrow('Unlock');
});

test('prices: the source gets the built-in tokens of each built-in network that shows, not what a wallet holds or a network that the user added, and the fetch it is given', async () => {
  const networks = fakeNetworks({ showTestnets: false });
  const fetches: HttpFetch[] = [];
  const { calls, source } = recording();
  const prices = createPrices({
    networks,
    fetch: noFetch,
    source: (a, f) => {
      fetches.push(f);
      return source(a, f);
    },
  });
  await prices.open(DB, '');
  expect(fetches).toEqual([noFetch]);
  const expected = BUILT_IN_NETWORKS.filter((n) => !n.isTestnet).flatMap((n) => [priceKey(n.chainId, null), ...BUILT_IN_TOKENS[n.chainId]!.map((t) => priceKey(n.chainId, t.address))]);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.map((a) => priceKey(a.chainId, a.address))).toEqual(expected);
  // A network that the user added is not in a request: the assets did not change, so the service asks nothing.
  const added = { ...BUILT_IN_NETWORKS[3]!, key: 'custom-84532', chainId: 84532, isTestnet: false, builtIn: false };
  networks.set({ networks: [...BUILT_IN_NETWORKS, added] });
  await Bun.sleep(0);
  expect(calls).toHaveLength(1);
  await prices.refresh();
  expect(calls[1]!.map((a) => priceKey(a.chainId, a.address))).toEqual(expected);
  expect(prices.getState().prices[priceKey(84532, null)]).toBeUndefined();
});

test('prices: testnet visibility never requests quotes and reclassification clears stale prices', async () => {
  const networks = fakeNetworks({ showTestnets: false });
  const { calls, source } = recording();
  const prices = createPrices({ networks, fetch: noFetch, source });
  await prices.open(DB, '');
  expect(prices.getState().prices[priceKey(11155111, SEPOLIA_USDC)]).toBeUndefined();
  networks.set({ showTestnets: true });
  await Bun.sleep(0);
  expect(calls).toHaveLength(1);
  expect(prices.getState().prices[priceKey(11155111, SEPOLIA_USDC)]).toBeUndefined();
  networks.set({ networks: BUILT_IN_NETWORKS.map((n) => n.chainId === 1 ? { ...n, isTestnet: true } : n) });
  expect(prices.getState().prices[priceKey(1, null)]).toBeUndefined();
  expect(calls[1]!.some((a) => a.chainId === 1 || a.chainId === 11155111)).toBe(false);
  networks.set({ active: BUILT_IN_NETWORKS[0]! });
  await Bun.sleep(0);
  expect(calls).toHaveLength(2);
  await prices.refresh();
  expect(calls).toHaveLength(3);
  networks.set({ networks: BUILT_IN_NETWORKS.filter((n) => n.key === 'sepolia') });
  expect(prices.getState()).toEqual({ phase: 'ready', prices: {}, error: null });
  expect(calls).toHaveLength(3);
});

test('prices: an open before the network list is ready waits for it', async () => {
  const networks = fakeNetworks({ phase: 'opening' });
  const { calls, source } = recording();
  const prices = createPrices({ networks, fetch: noFetch, source });
  await prices.open(DB, '');
  expect(calls).toHaveLength(0);
  expect(prices.getState().phase).toBe('loading');
  networks.set({ phase: 'ready' });
  await Bun.sleep(0);
  expect(calls).toHaveLength(1);
  expect(prices.getState().phase).toBe('ready');
});

test('prices: a source that throws, that is too slow or that gives the wrong number of answers: the error, and the prices from before stay with their times', async () => {
  const networks = fakeNetworks();
  let mode: 'ok' | 'throw' | 'slow' | 'short' = 'ok';
  const source: PriceSource = async (assets, f) => {
    if (mode === 'throw') throw new Error('rate limited');
    if (mode === 'slow') return new Promise(() => {});
    if (mode === 'short') return [1];
    return fixedPrices(assets, f);
  };
  const prices = createPrices({ networks, fetch: noFetch, source, timeoutMs: 20 });
  await prices.open(DB, '');
  const good = prices.getState().prices;
  expect(Object.keys(good).length).toBeGreaterThan(1);
  for (const [m, error] of [
    ['throw', 'rate limited'],
    ['slow', 'in time'],
    ['short', 'gave 1 answers'],
  ] as const) {
    mode = m;
    await prices.refresh();
    expect(prices.getState().phase).toBe('error');
    expect(prices.getState().error).toContain(error);
    expect(prices.getState().prices).toEqual(good);
  }
  mode = 'ok';
  await prices.refresh();
  expect(prices.getState()).toMatchObject({ phase: 'ready', error: null });
});

test('prices: a price that is not a finite number above zero is no price', async () => {
  const networks = fakeNetworks({ networks: [BUILT_IN_NETWORKS[0]!] });
  const prices = createPrices({ networks, fetch: noFetch, source: async (assets) => assets.map((a) => a.address === MAINNET_USDC ? 2 : a.address ? -1 : NaN) });
  await prices.open(DB, '');
  expect(prices.getState().prices).toEqual({ [priceKey(1, MAINNET_USDC)]: { usd: 2, at: expect.any(Number) } });
  const zero = createPrices({ networks, fetch: noFetch, source: async (assets) => assets.map((_, i) => [0, Infinity, '3' as never][i % 3]!) });
  await zero.open(DB, '');
  expect(zero.getState().prices).toEqual({});
});

test('prices: an answer that comes after a newer request, or after the close, does not show', async () => {
  const networks = fakeNetworks({ networks: [BUILT_IN_NETWORKS[0]!] });
  const quotes = (usd: number) => [usd, ...BUILT_IN_TOKENS[1]!.map(() => null)];
  const answers: Array<ReturnType<typeof deferred<Array<number | null>>>> = [];
  const source: PriceSource = () => {
    const d = deferred<Array<number | null>>();
    answers.push(d);
    return d.promise;
  };
  const prices = createPrices({ networks, fetch: noFetch, source });
  const first = prices.open(DB, '');
  const second = prices.refresh();
  // The newer request answers first, then the older one.
  answers[1]!.resolve(quotes(3000));
  await second;
  answers[0]!.resolve(quotes(1));
  await first;
  expect(prices.getState().prices[priceKey(1, null)]?.usd).toBe(3000);
  // After the close: nothing shows.
  const third = prices.refresh();
  prices.close();
  answers[2]!.resolve(quotes(5));
  await third;
  expect(prices.getState()).toEqual({ phase: 'locked', prices: {}, error: null });
});

test('prices: a periodic refresh asks again until the close', async () => {
  const networks = fakeNetworks();
  const { calls, source } = recording();
  const prices = createPrices({ networks, fetch: noFetch, source, refreshMs: 10 });
  await prices.open(DB, '');
  await Bun.sleep(35);
  expect(calls.length).toBeGreaterThanOrEqual(3);
  prices.close();
  const n = calls.length;
  await Bun.sleep(30);
  expect(calls.length).toBe(n);
});
