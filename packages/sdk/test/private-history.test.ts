// `bun test` in packages/sdk: the private activity, read from the engine's history after each balance update.
import { expect, test } from 'bun:test';

import { BUILT_IN_NETWORKS, createPrivateHistory, type BalancesState, type EngineCommand, type NetworksState, type TokensState } from '../src';
import type { HistoryItem } from '../src/engine/protocol';

const WETH = '0xfff9976782d46cc05630d1f6ebab18b2324d6b14';
const ODD = '0x1111111111111111111111111111111111111111';

/** A store with `set`. */
const store = <S extends object>(initial: S) => {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    getState: () => state,
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    set: (patch: Partial<S>) => {
      state = { ...state, ...patch };
      for (const l of listeners) l();
    },
  };
};

const scan = (network: string, updatedAt: number | null) => ({ network, status: 'done' as const, progress: 1, checkedAt: 1, updatedAt, error: null, readyAt: null, txidPaused: false });

const item = (txid: string, time: number | null, extra: Partial<HistoryItem> = {}): HistoryItem => ({
  txid,
  time,
  block: time,
  category: 'receive',
  received: [],
  sent: [],
  unshielded: [],
  broadcasterFee: null,
  ...extra,
});

const until = async (check: () => boolean) => {
  for (let i = 0; i < 400 && !check(); i++) await Bun.sleep(5);
  expect(check()).toBe(true);
};

const setup = () => {
  const asked: EngineCommand[] = [];
  /** The next answers, in order: an item list, an error, or a promise. */
  const answers: Array<HistoryItem[] | Error | Promise<HistoryItem[]>> = [];
  const engine = {
    send: async <T>(c: EngineCommand): Promise<T> => {
      asked.push(c);
      const a = answers.shift() ?? [];
      if (a instanceof Error) throw a;
      return (await a) as T;
    },
    onEvent: () => () => {},
  };
  const balances = Object.assign(store<BalancesState>({ phase: 'ready', railgunAddress: '0zk1', balances: [], scans: [scan('sepolia', null)], error: null, msPerHash: null }), { walletId: () => 'wallet-1' });
  const tokens = store<TokensState>({
    phase: 'ready',
    tokens: [{ chainId: 11155111, address: WETH, symbol: 'WETH', name: 'Wrapped Ether', decimals: 18, builtIn: true }],
    error: null,
  });
  const networks = store<NetworksState>({ phase: 'ready', networks: [...BUILT_IN_NETWORKS], active: BUILT_IN_NETWORKS[0]!, showTestnets: true } as NetworksState);
  const history = createPrivateHistory({ engine: engine as never, balances, tokens, networks });
  return { asked, answers, balances, tokens, history };
};

test('private history: read after each balance update, with symbols, amounts and clean memos, newest first', async () => {
  const w = setup();
  const hidden = String.fromCharCode(0x202e) + String.fromCharCode(0x200b);
  w.answers.push([
    item('0xold', 1_700_000_000, { category: 'shield', received: [{ token: WETH, amount: '5000000000000000', address: null, memo: null }] }),
    item('0xnew', 1_700_000_100, { received: [{ token: WETH, amount: '1000000000000000', address: '0zk1sender', memo: `thanks${hidden} for ${'x'.repeat(400)}` }] }),
    item('0xodd', null, { category: 'send', sent: [{ token: ODD, amount: '42', address: '0zk1friend', memo: null }], broadcasterFee: { token: WETH, amount: '7', address: null, memo: null } }),
  ]);
  await w.history.open(null as never, '');
  // No balances from the engine yet: no read.
  expect(w.asked).toEqual([]);
  w.balances.set({ scans: [scan('sepolia', 1)] });
  await until(() => w.history.getState().items.length === 3);
  expect(w.asked).toEqual([{ type: 'history', networkName: 'Ethereum_Sepolia', walletId: 'wallet-1' }]);
  const [first, second, third] = w.history.getState().items;
  // No time: first (the newest); then by time.
  expect(first).toMatchObject({ txid: '0xodd', time: null, kind: 'send', sent: [{ token: ODD, symbol: '0x1111…', builtIn: false, raw: '42', amount: '42', address: '0zk1friend' }], broadcasterFee: { symbol: 'WETH', raw: '7' } });
  expect(second).toMatchObject({ txid: '0xnew', network: 'sepolia', chainId: 11155111, time: 1_700_000_100_000, kind: 'receive', received: [{ symbol: 'WETH', builtIn: true, amount: '0.001', address: '0zk1sender' }] });
  expect(second!.received[0]!.memo).toBe(`thanks for ${'x'.repeat(269)}`);
  expect(third).toMatchObject({ txid: '0xold', kind: 'shield', received: [{ amount: '0.005', memo: null }] });
  // The same update again: no read.
  w.balances.set({ scans: [scan('sepolia', 1)] });
  await Bun.sleep(20);
  expect(w.asked.length).toBe(1);
  // A token that the list learns later: its symbol shows.
  w.tokens.set({ tokens: [...w.tokens.getState().tokens, { chainId: 11155111, address: ODD, symbol: 'ODD', name: 'Odd', decimals: 0, builtIn: false }] });
  expect(w.history.getState().items[0]!.sent[0]).toMatchObject({ symbol: 'ODD', amount: '42' });
});

test('private history: an update during a read reads again; a failed read keeps the items; a hidden network and a lock clear them', async () => {
  const w = setup();
  let release!: (v: HistoryItem[]) => void;
  w.answers.push(new Promise<HistoryItem[]>((r) => (release = r)), [item('0xb', 2), item('0xa', 1)]);
  await w.history.open(null as never, '');
  w.balances.set({ scans: [scan('sepolia', 1)] });
  await until(() => w.asked.length === 1);
  // A second update while the first read waits: one more read after it, and its answer wins.
  w.balances.set({ scans: [scan('sepolia', 2)] });
  await Bun.sleep(20);
  expect(w.asked.length).toBe(1);
  release([item('0xa', 1)]);
  await until(() => w.asked.length === 2 && w.history.getState().items.length === 2);
  expect(w.history.getState().items.map((i) => i.txid)).toEqual(['0xb', '0xa']);
  // A failed read: the error, and the items stay.
  w.answers.push(new Error('Could not load RAILGUN wallet transaction history.'));
  w.balances.set({ scans: [scan('sepolia', 3)] });
  await until(() => !!w.history.getState().errors.sepolia);
  expect(w.history.getState().items.length).toBe(2);
  // The next read that works clears the error.
  w.answers.push([item('0xc', 3)]);
  w.balances.set({ scans: [scan('sepolia', 4)] });
  await until(() => !w.history.getState().errors.sepolia);
  expect(w.history.getState().items.map((i) => i.txid)).toEqual(['0xc']);
  // A network that no longer shows: its items go.
  w.balances.set({ scans: [] });
  expect(w.history.getState().items).toEqual([]);
  w.balances.set({ scans: [scan('sepolia', 4)] });
  expect(w.history.getState().items.length).toBe(1);
  // A lock: nothing stays, and an answer that comes after it is not shown.
  let late!: (v: HistoryItem[]) => void;
  w.answers.push(new Promise<HistoryItem[]>((r) => (late = r)));
  w.balances.set({ scans: [scan('sepolia', 5)] });
  await until(() => w.asked.length === 5);
  w.history.close();
  late([item('0xlate', 9)]);
  await Bun.sleep(20);
  expect(w.history.getState()).toEqual({ items: [], errors: {} });
  // After the lock, a balance update reads nothing until the next open.
  w.balances.set({ scans: [scan('sepolia', 6)] });
  await Bun.sleep(20);
  expect(w.asked.length).toBe(5);
});
