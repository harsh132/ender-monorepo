// `bun test` in packages/sdk: how the public balances are read (one call for each address, the time
// limits, the retries), on scripted RPCs.
import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { Interface, Wallet } from 'ethers';

import { createAccounts, createPublicBalances, openWalletDb, type ListedToken, type NetworkInfo, type NetworksState, type OpenSql, type Sql, type Store, type TokensState, type TransportState } from '../src';

const MULTICALL = '0xca11bde05977b3631167028862be2a173976ca11';
const ABI = new Interface([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] results)',
  'function getEthBalance(address addr) view returns (uint256 balance)',
  'function balanceOf(address) view returns (uint256)',
]);
const A = `0x${'a1'.repeat(20)}`;
const B = `0x${'b2'.repeat(20)}`;
const word = (n: bigint) => `0x${n.toString(16).padStart(64, '0')}`;

type Script = {
  /** By token (`native` too). `null`: the token fails, in the multicall and alone. */
  amounts: Record<string, bigint | null>;
  /** These fail in the multicall only: the token before them used all its gas. */
  starved?: string[];
  multicall?: boolean;
  /** Changes the results of the multicall. */
  tamper?: (results: Array<{ success: boolean; returnData: string }>) => Array<{ success: boolean; returnData: string }>;
  /** Refuses each request that has this address (or never answers it: `ignores`). */
  refuses?: string;
  ignores?: string;
  /** `silent`: takes the request and never answers. */
  mood?: 'ok' | 'silent' | 'refuses' | 'limits';
};
const stops: Array<() => unknown> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

/** An RPC that has only balances. `calls`: what it was asked. */
const rpc = (script: Script) => {
  const calls: string[] = [];
  /** Each HTTP request, as it came. */
  const bodies: string[] = [];
  const held: Array<() => void> = [];
  const answer = (method: string, params: [{ to: string; data: string }]): unknown => {
    if (method === 'eth_getBalance') return calls.push('native'), word(script.amounts.native!);
    if (method !== 'eth_call') throw new Error(method);
    const { to, data } = params[0];
    const one = (target: string): string | null => {
      const amount = script.amounts[target === MULTICALL ? 'native' : target];
      return amount === null || amount === undefined ? null : word(amount);
    };
    if (to.toLowerCase() !== MULTICALL) return calls.push(to.toLowerCase()), one(to.toLowerCase()) ?? '0x';
    calls.push('multicall');
    if (script.multicall === false) return '0x';
    const inner = ABI.decodeFunctionData('aggregate3', data)[0] as Array<{ target: string }>;
    const results = inner.map(({ target }) => {
      const t = target.toLowerCase();
      const out = script.starved?.includes(t) ? null : one(t);
      return { success: out !== null, returnData: out ?? '0x' };
    });
    return ABI.encodeFunctionResult('aggregate3', [script.tamper?.(results) ?? results]);
  };
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const sent = await req.text();
      bodies.push(sent.toLowerCase());
      if (script.refuses && sent.toLowerCase().includes(script.refuses.slice(2))) return calls.push('refused'), new Response('no', { status: 403 });
      const body = JSON.parse(sent) as { id: number; method: string; params: never } | Array<{ id: number; method: string; params: never }>;
      if (script.mood === 'refuses') return calls.push('refused'), new Response('no', { status: 403 });
      // ethers takes `retry-after` for milliseconds.
      if (script.mood === 'limits') return calls.push('limited'), new Response('slow down', { status: 429, headers: { 'retry-after': '100' } });
      if (script.ignores && sent.toLowerCase().includes(script.ignores.slice(2))) calls.push('silent'), await new Promise<void>((go) => held.push(go));
      if (script.mood === 'silent') calls.push('silent'), await new Promise<void>((go) => held.push(go));
      const reply = (r: { id: number; method: string; params: never }) => ({ jsonrpc: '2.0', id: r.id, result: answer(r.method, r.params) });
      return Response.json(Array.isArray(body) ? body.map(reply) : reply(body));
    },
  });
  /** The requests that wait get their answer now. */
  const release = () => held.splice(0).forEach((go) => go());
  stops.push(() => (release(), server.stop(true)));
  return { url: `http://127.0.0.1:${server.port}`, calls, bodies, script, release };
};

const store = <T,>(state: T) => {
  const listeners = new Set<() => void>();
  return {
    getState: () => state,
    subscribe: (l: () => void) => (listeners.add(l), () => void listeners.delete(l)),
    set: (p: Partial<T>) => {
      state = { ...state, ...p };
      for (const l of listeners) l();
    },
  };
};
const network = (key: string, chainId: number, ...rpcUrls: string[]): NetworkInfo => ({
  key, chainId, name: key, shortName: key, nativeCurrency: { symbol: 'ETH', name: 'Ether', decimals: 18 }, rpcUrls, blockExplorer: '', color: '#000', isTestnet: false, builtIn: false,
});
const listed = (chainId: number, address: string, builtIn = true): ListedToken => ({ chainId, address, symbol: address.slice(2, 5), name: address, decimals: 6, builtIn });

const memorySql = (): OpenSql => {
  const db = new Database(':memory:');
  return async () => ({
    exec: async (s) => void db.exec(s),
    run: async (s, p = []) => void db.query(s).run(...(p as never[])),
    all: async (s, p = []) => db.query(s).all(...(p as never[])) as never,
    close: async () => {},
  }) satisfies Sql;
};

const setUp = async (nets: NetworkInfo[], opts: Pick<Parameters<typeof createPublicBalances>[0], 'rpc' | 'limits' | 'retryMs'> = {}, tokens = [A, B], builtIn = true) => {
  const words = Wallet.createRandom().mnemonic!.phrase;
  const db = await openWalletDb(memorySql(), words);
  const accounts = createAccounts();
  await accounts.open(db, words);
  const balances = createPublicBalances({
    networks: store<NetworksState>({ phase: 'ready', networks: nets, active: nets[0]!, showTestnets: true, error: null }),
    accounts,
    tokens: store<TokensState>({ phase: 'ready', tokens: nets.flatMap((n) => tokens.map((t) => listed(n.chainId, t, builtIn))), error: null }) as Store<TokensState>,
    ...opts,
  });
  stops.unshift(() => balances.close());
  const raws = (key: string) => balances.getState().balances.filter((b) => b.network === key).map((b) => b.raw);
  return { balances, raws, open: () => balances.open(db, words), accounts };
};
const until = async (check: () => boolean, ms = 4_000) => {
  for (const end = Date.now() + ms; !check(); await Bun.sleep(5)) if (Date.now() > end) throw new Error('timed out');
};
const FAST = { direct: { stall: 3_000, read: 150 }, mixnet: { stall: 3_000, read: 150 } };
const transport = (state: Pick<TransportState, 'mode' | 'nox'>) => store(state);

test('one request reads every token of an address, and each address has its own', async () => {
  const node = rpc({ amounts: { native: 5n, [A]: 7n, [B]: 0n } });
  const w = await setUp([network('one', 101, node.url)]);
  await w.open();
  expect(w.raws('one')).toEqual(['5', '7', '0']);
  expect(node.calls).toEqual(['multicall']);
  await w.accounts.create({ label: '' });
  await w.accounts.create({ label: 'Two' });
  await until(() => w.raws('one').length === 6 && w.balances.getState().phase === 'ready');
  node.calls.length = 0;
  await w.balances.refresh();
  expect(node.calls).toEqual(['multicall', 'multicall']);
});

test('no HTTP request has two addresses, also when each token is read alone', async () => {
  const node = rpc({ amounts: { native: 5n, [A]: 7n, [B]: 0n } });
  const w = await setUp([network('one', 101, node.url)]);
  await w.open();
  await w.accounts.create({ label: '' });
  await w.accounts.create({ label: 'Two' });
  await until(() => w.raws('one').length === 6 && w.balances.getState().phase === 'ready');
  const addresses = [...new Set(w.balances.getState().balances.map((b) => b.address.slice(2)))];
  expect(addresses).toHaveLength(2);
  for (const multicall of [true, false]) {
    node.script.multicall = multicall;
    node.bodies.length = 0;
    await w.balances.refresh();
    expect(w.raws('one')).toEqual(['5', '7', '0', '5', '7', '0']);
    for (const a of addresses) expect(node.bodies.some((b) => b.includes(a))).toBe(true);
    for (const b of node.bodies) expect(addresses.filter((a) => b.includes(a))).toHaveLength(1);
  }
});

test('a token that the user added is never in the request with the others', async () => {
  const node = rpc({ amounts: { native: 5n, [A]: 7n, [B]: 9n } });
  const w = await setUp([network('one', 101, node.url)], {}, [A, B], false);
  await w.open();
  expect(w.raws('one')).toEqual(['5', '7', '9']);
  expect(node.calls.sort()).toEqual([A, B, 'native'].sort());
});

test('an answer of the wrong shape is no balance: each one is read alone', async () => {
  const node = rpc({ amounts: { native: 5n, [A]: 7n, [B]: 9n } });
  const w = await setUp([network('one', 101, node.url)]);
  await w.open();
  // Two words with a first word of 0; a list that is too short, too long or empty.
  const bad: Array<Script['tamper']> = [
    (x) => x.map((y) => ({ ...y, returnData: `0x${'0'.repeat(128)}` })), (x) => x.slice(1), (x) => [...x, x[0]!], () => [],
  ];
  for (const tamper of bad) {
    node.script.tamper = tamper;
    await w.balances.refresh();
    expect(w.raws('one')).toEqual(['5', '7', '9']);
    expect(w.balances.getState()).toMatchObject({ phase: 'ready', failed: [] });
  }
});

test('an RPC that is silent or refuses does not hold back the others', async () => {
  const good = rpc({ amounts: { native: 5n, [A]: 7n, [B]: 9n } });
  const other = rpc({ amounts: { native: 5n, [A]: 7n, [B]: 9n }, mood: 'silent' });
  const limits = { direct: { stall: 200, read: 5_000 } };
  // The first answers: the silent second is not asked at all.
  const first = await setUp([network('one', 101, good.url, other.url)], { limits });
  await first.open();
  expect(first.raws('one')).toEqual(['5', '7', '9']);
  expect(other.calls).toEqual([]);
  // The first is silent: the second is asked after the stall time.
  const second = await setUp([network('one', 101, other.url, good.url)], { limits });
  let from = Date.now();
  await second.open();
  expect(second.raws('one')).toEqual(['5', '7', '9']);
  expect(Date.now() - from).toBeGreaterThanOrEqual(190);
  expect(Date.now() - from).toBeLessThan(2_000);
  // The first refuses: the second is asked at once.
  other.release();
  other.script.mood = 'refuses';
  const third = await setUp([network('one', 101, other.url, good.url)], { limits: { direct: { stall: 4_000, read: 5_000 } } });
  from = Date.now();
  await third.open();
  expect(third.raws('one')).toEqual(['5', '7', '9']);
  expect(Date.now() - from).toBeLessThan(2_000);
});

test('a lock stops a read before it asks the next RPC', async () => {
  const silent = rpc({ amounts: {}, mood: 'silent' });
  const next = rpc({ amounts: { native: 5n, [A]: 7n, [B]: 9n } });
  const w = await setUp([network('one', 101, silent.url, next.url)], { limits: { direct: { stall: 150, read: 5_000 } } });
  void w.open();
  await until(() => silent.calls.length === 1);
  await w.balances.close();
  silent.release();
  await Bun.sleep(300);
  expect(next.calls).toEqual([]);
});

test('a rate limit asks the next RPC at once, and a request that it refused is not sent again', async () => {
  const limited = rpc({ amounts: {}, mood: 'limits' });
  const good = rpc({ amounts: { native: 5n, [A]: 7n, [B]: 9n } });
  const w = await setUp([network('one', 101, limited.url, good.url)], { limits: { direct: { stall: 4_000, read: 5_000 } } });
  await w.open();
  expect(w.raws('one')).toEqual(['5', '7', '9']);
  const alone = await setUp([network('one', 101, limited.url)], { retryMs: 60_000 });
  await alone.open();
  expect(alone.balances.getState().failed).toHaveLength(1);
  await alone.balances.close();
  await Bun.sleep(300);
  expect(limited.calls).toEqual(['limited', 'limited']);
});

test('a silent address does not hold back what was read, and that is saved', async () => {
  const node = rpc({ amounts: { native: 5n, [A]: 7n, [B]: 9n } });
  const w = await setUp([network('one', 101, node.url)], { limits: FAST, retryMs: 60_000 });
  await w.open();
  await w.accounts.create({ label: '' });
  await w.accounts.create({ label: 'Two' });
  await until(() => w.raws('one').length === 6 && w.balances.getState().phase === 'ready');
  const two = w.balances.getState().balances[3]!.address;
  node.script.amounts = { native: 6n, [A]: 8n, [B]: 10n };
  node.script.ignores = two;
  await w.balances.refresh();
  expect(w.raws('one')).toEqual(['6', '8', '10', '5', '7', '9']);
  expect(w.balances.getState().balances.map((b) => b.error !== null)).toEqual([false, false, false, true, true, true]);
  expect(w.balances.getState()).toMatchObject({ phase: 'ready', failed: [{ network: 'one' }] });
  // The next unlock shows what was saved, before any answer.
  await w.balances.close();
  node.script.mood = 'silent';
  void w.open();
  await until(() => w.raws('one').length === 6);
  expect(w.raws('one')).toEqual(['6', '8', '10', '5', '7', '9']);
  await w.balances.close();

  // A late answer of a user's tokens still counts.
  const token = rpc({ amounts: { native: 1n, [A]: 2n, [B]: 3n }, ignores: B });
  const v = await setUp([network('one', 101, token.url)], { limits: FAST, retryMs: 60_000 }, [A, B], false);
  // One HTTP request can have all three calls of the address: the silence of a token is then of all.
  await v.open();
  expect(v.balances.getState().failed).toHaveLength(1);
  token.release();
  await until(() => v.balances.getState().failed.length === 0);
  expect(v.raws('one')).toEqual(['1', '2', '3']);
});

test('an address that was not read is not hidden by one that was', async () => {
  const node = rpc({ amounts: { native: 5n, [A]: 7n, [B]: 9n } });
  const w = await setUp([network('one', 101, node.url)], { retryMs: 150 });
  await w.open();
  await w.accounts.create({ label: '' });
  await w.accounts.create({ label: 'Two' });
  await until(() => w.raws('one').length === 6 && w.balances.getState().phase === 'ready');
  const two = w.balances.getState().balances[3]!.address;
  node.script.amounts = { native: 6n, [A]: 8n, [B]: 10n };
  node.script.refuses = two;
  await w.balances.refresh();
  // The new amounts of the first; the last ones of the second, marked as old. The network is named.
  expect(w.raws('one')).toEqual(['6', '8', '10', '5', '7', '9']);
  expect(w.balances.getState().balances.map((b) => b.error !== null)).toEqual([false, false, false, true, true, true]);
  expect(w.balances.getState()).toMatchObject({ phase: 'ready', failed: [{ network: 'one' }] });
  // It is read again by itself.
  node.script.refuses = undefined;
  await until(() => w.balances.getState().failed.length === 0);
  expect(w.raws('one')).toEqual(['6', '8', '10', '6', '8', '10']);
});

test('a token that takes the gas of the call hides no other, and its own failure is never a 0', async () => {
  const node = rpc({ amounts: { native: 5n, [A]: null, [B]: 9n }, starved: [B] });
  const w = await setUp([network('one', 101, node.url)]);
  await w.open();
  expect(w.raws('one')).toEqual(['5', null, '9']);
  expect(w.balances.getState().balances[1]!.error).toBeString();
  // One token is not the network.
  expect(w.balances.getState().failed).toEqual([]);
  expect(node.calls.sort()).toEqual([A, B, 'multicall'].sort());
});

test('a network with no Multicall3 is read token by token', async () => {
  const node = rpc({ amounts: { native: 5n, [A]: 7n, [B]: 9n }, multicall: false });
  const w = await setUp([network('one', 101, node.url)]);
  await w.open();
  expect(w.raws('one')).toEqual(['5', '7', '9']);
  expect(node.calls.sort()).toEqual([A, B, 'multicall', 'native'].sort());
});

test('a refusal is not taken for a missing Multicall3: no request for each token follows', async () => {
  const node = rpc({ amounts: {}, mood: 'refuses' });
  const w = await setUp([network('one', 101, node.url)], { retryMs: 60_000 });
  await w.open();
  expect(w.balances.getState()).toMatchObject({ phase: 'ready', failed: [{ network: 'one', mixnet: false }] });
  expect(w.raws('one')).toEqual([null, null, null]);
  expect(node.calls).toEqual(['refused']);
});

test('a silent network ends at its limit, holds back no other, and its late answer still counts', async () => {
  const good = rpc({ amounts: { native: 1n, [A]: 2n, [B]: 3n } });
  const silent = rpc({ amounts: { native: 4n, [A]: 5n, [B]: 6n }, mood: 'silent' });
  const w = await setUp([network('good', 101, good.url), network('silent', 102, silent.url)], { limits: FAST, retryMs: 60_000 });
  const opened = w.open();
  await until(() => w.raws('good')[0] === '1');
  expect(w.balances.getState()).toMatchObject({ phase: 'loading', failed: [] });
  await opened;
  expect(w.balances.getState()).toMatchObject({ phase: 'ready', failed: [{ network: 'silent', mixnet: false }] });
  expect(w.raws('silent')).toEqual([null, null, null]);

  silent.release();
  await until(() => w.balances.getState().failed.length === 0);
  expect(w.raws('silent')).toEqual(['4', '5', '6']);
  expect(w.balances.getState().balances.every((b) => b.error === null)).toBe(true);
});

test('a network that failed is read again by itself, with no "loading" in between; a lock ends it', async () => {
  const node = rpc({ amounts: { native: 1n, [A]: 2n, [B]: 3n }, mood: 'silent' });
  const w = await setUp([network('one', 101, node.url)], { limits: FAST, retryMs: 30 });
  await w.open();
  const phases = new Set<string>();
  w.balances.subscribe(() => phases.add(w.balances.getState().phase));
  await until(() => node.calls.length >= 2);
  expect(w.balances.getState().failed).toHaveLength(1);
  node.script.mood = 'ok';
  await until(() => w.raws('one')[0] === '1');
  expect(w.balances.getState().failed).toEqual([]);
  expect([...phases]).toEqual(['ready']);

  node.script.mood = 'refuses';
  await w.balances.refresh();
  // The amounts stay, and say that they can be old.
  expect(w.raws('one')).toEqual(['1', '2', '3']);
  expect(w.balances.getState().balances.every((b) => b.error !== null)).toBe(true);
  await w.balances.close();
  const asked = node.calls.length;
  await Bun.sleep(200);
  expect(node.calls.length).toBe(asked);
  expect(w.balances.getState()).toEqual({ phase: 'locked', balances: [], failed: [] });
});

test('a change to direct RPC reads again at once only what did not answer', async () => {
  const good = rpc({ amounts: { native: 1n, [A]: 2n, [B]: 3n } });
  const stuck = rpc({ amounts: { native: 4n, [A]: 5n, [B]: 6n }, mood: 'silent' });
  const mode = transport({ mode: 'nox', nox: 'ready' });
  const w = await setUp([network('good', 101, good.url), network('stuck', 102, stuck.url)], { rpc: mode, limits: { ...FAST, mixnet: { stall: 3_000, read: 60_000 } } });
  void w.open();
  await until(() => w.raws('good')[0] === '1' && stuck.calls.length === 1);
  stuck.script.mood = 'ok';
  mode.set({ mode: 'direct', nox: 'ready' });
  await until(() => w.balances.getState().phase === 'ready');
  expect(w.raws('stuck')).toEqual(['4', '5', '6']);
  expect(good.calls).toEqual(['multicall']);
});

test('the time that a mixnet takes to connect is not the time of the network', async () => {
  const node = rpc({ amounts: { native: 1n, [A]: 2n, [B]: 3n }, mood: 'silent' });
  const mode = transport({ mode: 'nox', nox: 'booting' });
  const w = await setUp([network('one', 101, node.url)], { rpc: mode, limits: FAST, retryMs: 60_000 });
  void w.open();
  await Bun.sleep(500);
  expect(w.balances.getState()).toMatchObject({ phase: 'loading', failed: [] });
  mode.set({ nox: 'ready' });
  await until(() => w.balances.getState().phase === 'ready');
  expect(w.balances.getState().failed).toMatchObject([{ network: 'one', mixnet: false }]);
});

test('a mixnet that did not start is the cause, and its networks are read again when it connects', async () => {
  const node = rpc({ amounts: { native: 1n, [A]: 2n, [B]: 3n }, mood: 'refuses' });
  const mode = transport({ mode: 'nox', nox: 'error' });
  const w = await setUp([network('one', 101, node.url)], { rpc: mode, limits: FAST, retryMs: 60_000 });
  await w.open();
  expect(w.balances.getState().failed).toMatchObject([{ network: 'one', mixnet: true }]);
  node.script.mood = 'ok';
  mode.set({ nox: 'ready' });
  await until(() => w.balances.getState().failed.length === 0);
  expect(w.raws('one')).toEqual(['1', '2', '3']);
});

test('a listener that locks or refreshes when the saved balances show leaves one read at most', async () => {
  const node = rpc({ amounts: { native: 1n, [A]: 2n, [B]: 3n } });
  for (const [act, asked] of [['refresh', 1], ['close', 0]] as const) {
    node.calls.length = 0;
    const w = await setUp([network('one', 101, node.url)], { limits: FAST, retryMs: 20 });
    let acted = false;
    w.balances.subscribe(() => {
      if (acted || !w.balances.getState().balances.length) return;
      acted = true;
      void w.balances[act]();
    });
    await w.open();
    await Bun.sleep(300);
    expect(acted).toBe(true);
    expect(node.calls).toHaveLength(asked);
  }
});
