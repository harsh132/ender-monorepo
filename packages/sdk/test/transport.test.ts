// `bun test` in packages/sdk: the transport, with a fake engine document on a local anvil chain.
// Without anvil (Foundry) on the PATH, these tests are skipped.
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { FetchRequest, JsonRpcProvider } from 'ethers';

import { createTransport, openAppDb, type Engine, type EngineCommand, type EngineEvent, type OpenSql, type Sql } from '../src';
import type { NoxStatus } from '../src/engine/protocol';

const ANVIL = Bun.which('anvil');
const PORT = 22_545 + Math.floor(Math.random() * 1000);
const RPC = `http://127.0.0.1:${PORT}`;
let anvil: ReturnType<typeof Bun.spawn> | null = null;

beforeAll(async () => {
  if (!ANVIL) return;
  anvil = Bun.spawn([ANVIL, '--port', String(PORT), '--silent'], { stdout: 'ignore', stderr: 'ignore' });
  for (let i = 0; ; i++) {
    try {
      await fetch(RPC, { method: 'POST', body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' });
      break;
    } catch (e) {
      if (i > 100) throw e;
      await Bun.sleep(100);
    }
  }
});

afterAll(() => {
  // The hook is global to this process's ethers: the default again for the other test files.
  FetchRequest.registerGetUrl(FetchRequest.createGetUrlFunc());
  anvil?.kill();
});

const memorySql = (): OpenSql => {
  const files = new Map<string, Database>();
  return async (name, key) => {
    if (!files.has(`${name}:${key}`)) files.set(`${name}:${key}`, new Database(':memory:'));
    const db = files.get(`${name}:${key}`)!;
    const sql: Sql = {
      exec: async (s) => void db.exec(s),
      run: async (s, p = []) => void db.query(s).run(...(p as never[])),
      all: async (s, p = []) => db.query(s).all(...(p as never[])) as never,
      close: async () => {},
    };
    return sql;
  };
};

/** An RPC that is not on this device; the fake engine sends its requests to anvil. */
const REMOTE = 'https://rpc.example/';

/** A fake engine document: `rpcFetch` sends the request to anvil itself (as the worker would), unless `down`. */
const fakeEngine = (opts: { down?: boolean } = {}) => {
  const commands: EngineCommand[] = [];
  const listeners = new Set<(e: EngineEvent) => void>();
  let mode: NoxStatus['mode'] = 'nox';
  const status = (): NoxStatus => ({ mode, state: opts.down ? 'error' : 'ready', error: opts.down ? 'No exit offers TLS tunnels' : null, bootMs: 5, mixed: 0, clear: 0 });
  const engine: Engine = {
    send: async <T>(c: EngineCommand): Promise<T> => {
      commands.push(c);
      if (c.type === 'transport') {
        mode = c.mode;
        return status() as T;
      }
      if (c.type === 'rpcFetch') {
        if (opts.down) throw new Error('No exit offers TLS tunnels');
        const res = await fetch(c.url === REMOTE ? RPC : c.url, { method: c.method, headers: c.headers, body: c.body ?? undefined });
        return { status: res.status, statusText: res.statusText, headers: Object.fromEntries(res.headers.entries()), body: await res.text() } as T;
      }
      throw new Error(`unexpected ${c.type}`);
    },
    onEvent: (l) => (listeners.add(l), () => listeners.delete(l)),
    restart: () => {},
  };
  return { engine, commands, emit: (e: EngineEvent) => listeners.forEach((l) => l(e)) };
};

const it = ANVIL ? test : test.skip;

/**
 * The engine commands of these tests' own requests. The ethers hook is global to the test process: the
 * timers that other test files leave (the send service's watchers on anvil) make requests through it
 * too, so the counts can only be checked as increases.
 */
const remote = (commands: EngineCommand[]) => commands.filter((c) => c.type === 'rpcFetch' && c.url === REMOTE);

it('transport: in nox mode every ethers request goes to the engine; direct mode is saved and goes straight', async () => {
  const e = fakeEngine();
  const transport = createTransport({ engine: e.engine });
  const db = await openAppDb(memorySql(), 'k');
  await transport.open(db);
  expect(transport.getState()).toMatchObject({ mode: 'nox', nox: 'ready' });
  expect(e.commands[0]).toEqual({ type: 'transport', mode: 'nox' });

  const provider = new JsonRpcProvider(REMOTE, 31337, { staticNetwork: true, cacheTimeout: -1 });
  expect(await provider.getBlockNumber()).toBe(0);
  const fetched = remote(e.commands);
  expect(fetched).toHaveLength(1);
  expect(fetched[0]).toMatchObject({ url: REMOTE, method: 'POST' });
  expect(JSON.parse((fetched[0] as { body: string }).body)).toMatchObject({ method: 'eth_blockNumber' });
  expect(transport.getState().mixed).toBeGreaterThanOrEqual(1);

  // A chain on this device goes direct, also in nox mode.
  const clearBefore = transport.getState().clear;
  const local = new JsonRpcProvider(RPC, 31337, { staticNetwork: true, cacheTimeout: -1 });
  expect(await local.getBlockNumber()).toBe(0);
  expect(remote(e.commands)).toHaveLength(1);
  expect(e.commands.some((c) => c.type === 'rpcFetch' && c.url === RPC)).toBe(false);
  expect(transport.getState().clear).toBeGreaterThan(clearBefore);
  local.destroy();

  // Direct: the request goes straight (to an RPC that does not exist here), not to the engine.
  await transport.setMode('direct');
  expect(e.commands.at(-1)).toEqual({ type: 'transport', mode: 'direct' });
  const straight = await provider.getBlockNumber().then(() => 'answered', () => 'failed');
  expect(straight).toBe('failed');
  expect(remote(e.commands)).toHaveLength(1);
  expect(transport.getState().mode).toBe('direct');
  expect(transport.getState().clear).toBeGreaterThan(clearBefore + 1);

  // A new engine document starts in nox mode: it hears the saved choice at its `ready`.
  e.emit({ event: 'ready', report: { msPerHash: 0.1, origin: 'x', isSecureContext: true } });
  await Bun.sleep(5);
  expect(e.commands.at(-1)).toEqual({ type: 'transport', mode: 'direct' });

  // The choice stays in the app database.
  const e2 = fakeEngine();
  const again = createTransport({ engine: e2.engine });
  await again.open(db);
  expect(again.getState().mode).toBe('direct');

  // Nym: the SDK's requests go to the engine, as in nox mode, and the choice stays too. (The ethers
  // hook is the last transport's: `again`'s.)
  await again.setMode('nym');
  expect(e2.commands.at(-1)).toEqual({ type: 'transport', mode: 'nym' });
  expect(await provider.getBlockNumber()).toBe(0);
  expect(remote(e2.commands)).toHaveLength(1);
  const third = createTransport({ engine: fakeEngine().engine });
  await third.open(db);
  expect(third.getState().mode).toBe('nym');
  await third.setMode('nox');
  provider.destroy();
});

it('transport: fails closed when the worker cannot start: no request goes direct', async () => {
  const e = fakeEngine({ down: true });
  const transport = createTransport({ engine: e.engine });
  const provider = new JsonRpcProvider(REMOTE, 31337, { staticNetwork: true, cacheTimeout: -1 });
  // Before the app database opens, the mode is nox.
  const failed = await provider.getBlockNumber().then(
    () => null,
    (err: Error) => err.message,
  );
  expect(failed).toContain('No exit offers TLS tunnels');
  expect(transport.getState().mode).toBe('nox');
  expect(remote(e.commands).length).toBeGreaterThanOrEqual(1);
  provider.destroy();
});

it('transport: a change of mode reaches the engine before the save; a failed save rejects; a late read does not undo it', async () => {
  const e = fakeEngine();
  const transport = createTransport({ engine: e.engine });
  const base = await openAppDb(memorySql(), 'k');
  let hold: Promise<void> = Promise.resolve();
  let failWrite = false;
  // The app database, with its writes held or failed, and its reads held.
  const db = {
    ...base,
    run: async (sql: string, params?: unknown[]) => {
      if (/INSERT INTO settings/.test(sql)) {
        await hold;
        if (failWrite) throw new Error('disk full');
      }
      return base.run(sql, params as never);
    },
    all: async <T>(sql: string, params?: unknown[]) => {
      await hold;
      return base.all<T>(sql, params as never);
    },
  } as typeof base;
  await transport.open(db);
  await transport.setMode('direct');

  // Back to nox while the save waits: the engine hears it first, and the SDK's requests go to it.
  let release = () => {};
  hold = new Promise<void>((r) => (release = r));
  const switching = transport.setMode('nox');
  await Bun.sleep(5);
  expect(e.commands.at(-1)).toEqual({ type: 'transport', mode: 'nox' });
  const provider = new JsonRpcProvider(REMOTE, 31337, { staticNetwork: true, cacheTimeout: -1 });
  expect(await provider.getBlockNumber()).toBe(0);
  expect(e.commands.at(-1)).toMatchObject({ type: 'rpcFetch', url: REMOTE });
  release();
  await switching;

  // A failed save rejects; the mode holds for this session.
  failWrite = true;
  expect(await transport.setMode('direct').then(() => 'saved', (err: Error) => err.message)).toBe('disk full');
  expect(transport.getState().mode).toBe('direct');
  failWrite = false;

  // An open whose read is slow, then a change: the change wins.
  hold = new Promise<void>((r) => (release = r));
  const reopening = transport.open(db);
  const change = transport.setMode('nox');
  release();
  await Promise.all([reopening, change]);
  expect(transport.getState().mode).toBe('nox');
  expect(e.commands.at(-1)).toEqual({ type: 'transport', mode: 'nox' });
  provider.destroy();
});

it('transport: a lock while the engine answers a change of mode does not drop its save', async () => {
  const e = fakeEngine();
  let answer = () => {};
  let held = false;
  // The engine answers a change of mode only on `answer()` while `held`.
  const engine: Engine = {
    ...e.engine,
    send: async <T>(c: EngineCommand): Promise<T> => {
      if (c.type === 'transport' && held) await new Promise<void>((r) => (answer = r));
      return e.engine.send<T>(c);
    },
  };
  const transport = createTransport({ engine });
  const db = await openAppDb(memorySql(), 'k');
  await transport.open(db);
  await transport.setMode('direct');

  // Nox, then a lock before the engine answers.
  held = true;
  const switching = transport.setMode('nox');
  await Bun.sleep(5);
  transport.close();
  answer();
  await switching;
  held = false;

  // The next unlock reads Nox, not Direct.
  const again = createTransport({ engine: fakeEngine().engine });
  await again.open(db);
  expect(again.getState().mode).toBe('nox');
});

it('transport: a change that waits behind another one is saved before a lock closes the database; an open and a change in one turn save in the new database', async () => {
  const e = fakeEngine();
  let answer = () => {};
  let held = false;
  const engine: Engine = {
    ...e.engine,
    send: async <T>(c: EngineCommand): Promise<T> => {
      if (c.type === 'transport' && held) await new Promise<void>((r) => (answer = r));
      return e.engine.send<T>(c);
    },
  };
  const transport = createTransport({ engine });
  const base = await openAppDb(memorySql(), 'k');
  // The database refuses all after it is closed, as a real one does.
  let closed = false;
  const db = {
    ...base,
    run: async (sql: string, params?: unknown[]) => {
      if (closed) throw new Error('This database connection is closed.');
      return base.run(sql, params as never);
    },
    all: async <T>(sql: string, params?: unknown[]) => {
      if (closed) throw new Error('This database connection is closed.');
      return base.all<T>(sql, params as never);
    },
  } as typeof base;
  await transport.open(db);

  // Direct waits for the engine; Nox waits behind it. Then a lock: the session closes the database after `close()`.
  held = true;
  const direct = transport.setMode('direct');
  const nox = transport.setMode('nox');
  await transport.close();
  closed = true;
  answer();
  await Bun.sleep(5);
  answer();
  held = false;
  await Promise.all([direct, nox]);
  closed = false;
  const after = createTransport({ engine: fakeEngine().engine });
  await after.open(db);
  expect(after.getState().mode).toBe('nox');

  // An open, and a change in the same turn: the change is in the database of that open.
  const other = await openAppDb(memorySql(), 'other');
  const opening = after.open(other);
  const change = after.setMode('direct');
  await Promise.all([opening, change]);
  const reader = createTransport({ engine: fakeEngine().engine });
  await reader.open(other);
  expect(reader.getState().mode).toBe('direct');
});

it('transport: an open reads the mode after the saves of the changes before it', async () => {
  const transport = createTransport({ engine: fakeEngine().engine });
  const base = await openAppDb(memorySql(), 'k');
  let hold: Promise<void> = Promise.resolve();
  const db = {
    ...base,
    run: async (sql: string, params?: unknown[]) => {
      if (/INSERT INTO settings/.test(sql)) await hold;
      return base.run(sql, params as never);
    },
  } as typeof base;
  await transport.open(db);
  // Two changes and an open in one turn. The second save waits: a read that does not wait for it reads Direct.
  let release = () => {};
  let writes = 0;
  hold = Promise.resolve();
  const second = new Promise<void>((r) => (release = r));
  const run = db.run;
  db.run = async (sql: string, params?: unknown[]) => {
    if (/INSERT INTO settings/.test(sql) && ++writes === 2) await second;
    return run(sql, params);
  };
  const calls = [transport.setMode('direct'), transport.setMode('nox'), transport.open(db)];
  await Bun.sleep(20);
  release();
  await Promise.all(calls);
  expect(transport.getState().mode).toBe('nox');
  const reader = createTransport({ engine: fakeEngine().engine });
  await reader.open(db);
  expect(reader.getState().mode).toBe('nox');
});

it("transport: the SDK's own HTTP requests (the sponsor's) go through Nox too, and straight in direct mode", async () => {
  const e = fakeEngine();
  const transport = createTransport({ engine: e.engine });
  const body = '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}';
  const res = await transport.fetch(REMOTE, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  expect(res.status).toBe(200);
  expect(((await res.json()) as { result: string }).result).toBe('0x7a69');
  expect(remote(e.commands)).toEqual([{ type: 'rpcFetch', url: REMOTE, method: 'POST', headers: { 'content-type': 'application/json' }, body }]);
  const clearBefore = transport.getState().clear;
  // A server on this device, and direct mode: straight.
  const local = await transport.fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  expect(local.status).toBe(200);
  await transport.setMode('direct');
  expect(await transport.fetch(REMOTE, { method: 'POST', headers: {}, body }).then(() => 'answered', () => 'failed')).toBe('failed');
  expect(remote(e.commands)).toHaveLength(1);
  expect(e.commands.some((c) => c.type === 'rpcFetch' && c.url === RPC)).toBe(false);
  expect(transport.getState().clear).toBeGreaterThanOrEqual(clearBefore + 2);
});

it('transport: an answer with no body (204) through Nox is a Response, not an error', async () => {
  const e = fakeEngine();
  const transport = createTransport({ engine: e.engine });
  e.engine.send = (async () => ({ status: 204, statusText: 'No Content', headers: {}, body: '' })) as typeof e.engine.send;
  const res = await transport.fetch(REMOTE, { method: 'POST', headers: {}, body: '{}' });
  expect(res.status).toBe(204);
  expect(await res.text()).toBe('');
});

test('automatic ENS lookup is opt-in per wallet and persists independently of the RPC mode', async () => {
  const transport = createTransport({ engine: fakeEngine().engine });
  const db = await openAppDb(memorySql(), 'first');
  await transport.open(db);
  expect(transport.getState().autoEns).toBe(false);
  await transport.setAutoEns(true);
  await transport.setMode('direct');
  await transport.close();
  expect(transport.getState().autoEns).toBe(false);
  await transport.open(await openAppDb(memorySql(), 'second'));
  expect(transport.getState().autoEns).toBe(false);
  await transport.close();
  await transport.open(db);
  expect(transport.getState()).toMatchObject({ autoEns: true, mode: 'direct' });
  await transport.setAutoEns(false);
  await transport.close();
  await transport.open(db);
  expect(transport.getState().autoEns).toBe(false);
  await transport.close();
});
