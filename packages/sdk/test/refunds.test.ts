// `bun test` in packages/sdk: money that came back to a used one-time address is found. A small
// JSON-RPC server answers the balances; the engine, the private balances and the records are fakes.
import { afterAll, beforeEach, expect, test } from 'bun:test';

import { BUILT_IN_NETWORKS, BUILT_IN_TOKENS, createRefunds, type BalancesState, type Engine, type EngineCommand, type ListedToken, type NetworksState, type SendState, type TokensState, type UsedAddress } from '../src';

const ADDRESS = (i: number) => `0x${String(i).padStart(40, '0')}`;
const NOW = Math.floor(Date.now() / 1000);
/** By address: its balance of the native currency; `fail`: its reads fail. */
let held: Record<string, bigint> = {};
let fail = new Set<string>();
/** While set, each answer waits for it, with the balances from before. */
let waits: Promise<void> | null = null;
/** The addresses of each HTTP request, in order. */
let requests: string[][] = [];

type Call = { id: number; method: string; params: [unknown, ...unknown[]] };
const addressOf = (c: Call): string => (c.method === 'eth_getBalance' ? String(c.params[0]) : `0x${(c.params[0] as { data: string }).data.slice(-40)}`).toLowerCase();
const rpc = Bun.serve({
  port: 0,
  fetch: async (req) => {
    const body = (await req.json()) as Call | Call[];
    const calls = [body].flat();
    requests.push([...new Set(calls.map(addressOf))]);
    const answers = calls.map((c) => {
      const address = addressOf(c);
      if (fail.has(address)) return { jsonrpc: '2.0', id: c.id, error: { code: -32000, message: 'no' } };
      return { jsonrpc: '2.0', id: c.id, result: c.method === 'eth_getBalance' ? `0x${(held[address] ?? 0n).toString(16)}` : `0x${'0'.repeat(64)}` };
    });
    await waits;
    return Response.json(Array.isArray(body) ? answers : answers[0]);
  },
});
afterAll(() => void rpc.stop(true));
beforeEach(() => {
  held = {};
  fail = new Set();
  requests = [];
  waits = null;
});

const until = async (check: () => boolean) => {
  for (const end = Date.now() + 5_000; !check(); await Bun.sleep(10)) if (Date.now() > end) throw new Error('timed out');
};

const setup = (used: UsedAddress[]) => {
  const network = { ...BUILT_IN_NETWORKS.find((n) => n.key === 'sepolia')!, rpcUrls: [`http://127.0.0.1:${rpc.port}`] };
  const networks: NetworksState = { phase: 'ready', networks: [network], active: network, showTestnets: true, error: null };
  const tokens: TokensState = { phase: 'ready', tokens: BUILT_IN_TOKENS[11155111]!.map((t): ListedToken => ({ ...t, chainId: 11155111, builtIn: true })), error: null };
  const store = <S>(state: S) => {
    const listeners = new Set<() => void>();
    return { getState: () => state, subscribe: (l: () => void) => (listeners.add(l), () => void listeners.delete(l)), set: (s: S) => ((state = s), listeners.forEach((l) => l())) };
  };
  const scan = { network: 'sepolia', status: 'scanning' as const, progress: 0, checkedAt: null, updatedAt: null, error: null, failures: 0, readyAt: null, txidPaused: false };
  const balances = store<BalancesState>({ phase: 'ready', railgunAddress: '0zk-own', balances: [], scans: [scan], error: null, msPerHash: null });
  const send = store<SendState>({ phase: 'ready', transactions: [], error: null });
  const commands: EngineCommand[] = [];
  const engine: Engine = { send: async <T>(c: EngineCommand) => (commands.push(c), used as T), onEvent: () => () => {}, restart: () => {} };
  const refunds = createRefunds({ engine, networks: store(networks), tokens: store(tokens), balances: { ...balances, walletId: () => 'w1', loadNetwork: async () => {} }, send, pauseMs: 1 });
  return { refunds, commands, send, scanned: () => balances.set({ ...balances.getState(), scans: [{ ...scan, status: 'done', progress: 1, checkedAt: Date.now() }] }) };
};

test('refunds: after the first scan, the recent one-time addresses are read, never two in one request; "check" reads the old ones too', async () => {
  const [recent, unknown, old] = [ADDRESS(1), ADDRESS(2), ADDRESS(3)];
  held = { [recent]: 5n, [old]: 7n };
  const w = setup([{ address: recent, time: NOW - 60 }, { address: unknown, time: null }, { address: old, time: NOW - 40 * 24 * 3600 }]);
  await w.refunds.open({} as never, '');
  expect(w.commands).toEqual([]);
  w.scanned();
  expect(w.refunds.getState().checking).toBe(true);
  await until(() => !w.refunds.getState().checking);
  expect(w.refunds.getState()).toMatchObject({ refunds: [{ network: 'sepolia', address: recent, token: null, symbol: 'ETH', raw: '5' }], errors: {} });
  expect(requests.every((r) => r.length === 1)).toBe(true);
  expect(new Set(requests.flat())).toEqual(new Set([recent, unknown]));
  // One look for an unlock: the next scan starts none.
  w.scanned();
  expect(w.refunds.getState().checking).toBe(false);
  await w.refunds.check();
  expect(w.refunds.getState().refunds.map((r) => [r.address, r.raw])).toEqual([[recent, '5'], [old, '7']]);
  w.refunds.close();
  expect(w.refunds.getState()).toEqual({ refunds: [], checking: false, errors: {} });
  expect(await w.refunds.check().catch((e: Error) => e.message)).toBe('Unlock the wallet first.');
});

test('refunds: a failed read keeps what was found, and says so; a recovery that ends reads its address again', async () => {
  const address = ADDRESS(4);
  held = { [address]: 5n };
  const w = setup([{ address, time: NOW }]);
  await w.refunds.open({} as never, '');
  w.scanned();
  await until(() => !w.refunds.getState().checking);
  fail.add(address);
  await w.refunds.check();
  expect(w.refunds.getState()).toMatchObject({ refunds: [{ address, raw: '5' }], errors: { sepolia: 'The network did not answer for each one-time address.' } });
  fail.clear();
  held = {};
  const row = { id: 'r', chainId: 11155111, hash: '0x1', account: '0zk-own', kind: 'recover', to: address.toUpperCase().replace('0X', '0x'), token: null, symbol: 'ETH', decimals: 18, amount: '5', submittedAt: 1, confirmedAt: null, blockNumber: null };
  w.send.set({ phase: 'ready', error: null, transactions: [{ ...row, status: 'pending' }] });
  expect(w.refunds.getState().checking).toBe(false);
  w.send.set({ phase: 'ready', error: null, transactions: [{ ...row, status: 'confirmed', confirmedAt: 2, blockNumber: 1 }] });
  await until(() => w.refunds.getState().refunds.length === 0);
});

test('refunds: after a recovery, a failed read is tried again; when none answers, the state says so', async () => {
  const address = ADDRESS(5);
  held = { [address]: 5n };
  const w = setup([{ address, time: NOW }]);
  await w.refunds.open({} as never, '');
  w.scanned();
  await until(() => !w.refunds.getState().checking);
  const row = { chainId: 11155111, hash: '0x1', account: '0zk-own', kind: 'recover', to: address, token: null, symbol: 'ETH', decimals: 18, amount: '5', submittedAt: 1 };
  const ends = (id: string, status: 'confirmed' | 'failed') => w.send.set({ phase: 'ready', error: null, transactions: [{ ...row, id, status, confirmedAt: 2, blockNumber: status === 'failed' ? null : 1 }] });
  fail.add(address);
  ends('r', 'failed');
  await until(() => !w.refunds.getState().checking);
  expect(w.refunds.getState()).toMatchObject({ refunds: [{ address, raw: '5' }], errors: { sepolia: 'The network did not answer for each one-time address.' } });
  // It was lost, and then it arrived: its address is read again. One failed read is no end.
  held = {};
  const before = requests.length;
  ends('r', 'confirmed');
  await until(() => requests.length > before);
  fail.clear();
  await until(() => w.refunds.getState().refunds.length === 0);
  // The error is for all of the network's addresses: a whole look takes it away.
  await w.refunds.check();
  expect(w.refunds.getState().errors).toEqual({});
});

test('refunds: a recovery that ends while its address is read for the first time reads it again; one from an earlier unlock does not', async () => {
  const [address, old] = [ADDRESS(6), ADDRESS(7)];
  held = { [address]: 5n };
  const w = setup([{ address, time: NOW }]);
  const row = { chainId: 11155111, hash: '0x1', account: '0zk-own', kind: 'recover', token: null, symbol: 'ETH', decimals: 18, amount: '5', submittedAt: 1, confirmedAt: 2, blockNumber: 1 };
  const rows = (status: 'pending' | 'confirmed') => w.send.set({ phase: 'ready', error: null, transactions: [{ ...row, id: 'new', to: address, status }, { ...row, id: 'old', to: old, status: 'confirmed' }] });
  rows('pending');
  await w.refunds.open({} as never, '');
  let answer = () => {};
  waits = new Promise((ok) => (answer = ok));
  w.scanned();
  await until(() => requests.length > 0);
  held = {};
  rows('confirmed');
  answer();
  waits = null;
  await until(() => !w.refunds.getState().checking);
  expect(w.refunds.getState()).toMatchObject({ refunds: [], errors: {} });
  expect(requests.flat()).not.toContain(old);
});
