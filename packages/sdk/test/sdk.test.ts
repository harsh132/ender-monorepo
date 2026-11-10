// `bun test` in packages/sdk. The cases from the PR 1 review: the channel close, a failed write,
// an incomplete scan, and a retry with another phrase.
import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { Wallet } from 'ethers';

import { SEPOLIA, createBalances, createEngineChannel, type Engine, type EngineEvent, type OpenSql, type Sql } from '../src';

const phrase = () => Wallet.createRandom().mnemonic!.phrase;

/** bun:sqlite as the SQL port. No cipher: the tests cover the service, not the encryption. */
const memorySql = (opened: { name: string; key: string; closed: boolean; failWrites?: boolean }[]): OpenSql => {
  const files = new Map<string, Database>();
  return async (name, key) => {
    const file = `${name}:${key}`;
    if (!files.has(file)) files.set(file, new Database(':memory:'));
    const db = files.get(file)!;
    const entry = { name, key, closed: false, failWrites: false };
    opened.push(entry);
    const sql: Sql = {
      exec: async (s) => {
        db.exec(s);
      },
      run: async (s, p = []) => {
        if (entry.failWrites && /^INSERT INTO private_balances/.test(s)) throw new Error('disk full');
        db.query(s).run(...(p as never[]));
      },
      all: async (s, p = []) => db.query(s).all(...(p as never[])) as never,
      close: async () => {
        entry.closed = true;
      },
    };
    return sql;
  };
};

/** An engine that answers each command and lets the test emit events. */
const fakeEngine = (onRefresh: (emit: (e: EngineEvent) => void, walletId: string) => void) => {
  const listeners = new Set<(e: EngineEvent) => void>();
  const emit = (e: EngineEvent) => listeners.forEach((l) => l(e));
  let n = 0;
  const engine: Engine = {
    send: async <T>(c: Parameters<Engine['send']>[0]): Promise<T> => {
      if (c.type === 'createWallet') return { id: `wallet-${++n}`, railgunAddress: `0zk-${n}` } as T;
      if (c.type === 'loadWallet') return { id: c.railgunWalletID, railgunAddress: 'loaded' } as T;
      if (c.type === 'refreshBalances') onRefresh(emit, c.walletIds[0]!);
      return null as T;
    },
    onEvent: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
  return engine;
};

const balancesEvent = (walletId: string, amount: bigint): EngineEvent => ({
  event: 'balances',
  balances: {
    chain: SEPOLIA.chain,
    railgunWalletID: walletId,
    balanceBucket: 'Spendable',
    erc20Amounts: [{ tokenAddress: '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14', amount }],
  },
});

test('channel: close rejects a command that waits for ready', async () => {
  const posted: string[] = [];
  const ch = createEngineChannel((j) => posted.push(j));
  const pending = ch.engine.send({ type: 'start', walletSource: 'x', poiNodeUrls: [] });
  ch.close('gone');
  ch.receive(JSON.stringify({ event: 'ready', report: { msPerHash: 0.1, origin: '', isSecureContext: true } }));
  await expect(pending).rejects.toThrow('gone');
  expect(posted).toHaveLength(0);
});

test('channel: a command that resumes after a close is not posted', async () => {
  const posted: string[] = [];
  const ch = createEngineChannel((j) => posted.push(j));
  ch.receive(JSON.stringify({ event: 'ready', report: { msPerHash: 0.1, origin: '', isSecureContext: true } }));
  const pending = ch.engine.send({ type: 'start', walletSource: 'x', poiNodeUrls: [] });
  ch.close('gone');
  await expect(pending).rejects.toThrow();
  expect(posted).toHaveLength(0);
});

test('balances: a failed write fails the open', async () => {
  const opened: Parameters<typeof memorySql>[0] = [];
  const openSql = memorySql(opened);
  const svc = createBalances({
    openSql: async (n, k) => {
      const s = await openSql(n, k);
      opened.at(-1)!.failWrites = true;
      return s;
    },
    engine: fakeEngine((emit, id) => emit(balancesEvent(id, 5n))),
    network: SEPOLIA,
    rpcUrl: 'x',
  });
  await svc.open(phrase());
  expect(svc.getState().phase).toBe('error');
  expect(svc.getState().error).toContain('disk full');
});

test('balances: an incomplete scan fails the open, and a retry works', async () => {
  let incomplete = true;
  const svc = createBalances({
    openSql: memorySql([]),
    engine: fakeEngine((emit, id) => {
      if (incomplete) emit({ event: 'merkletreeScan', chain: SEPOLIA.chain, status: 'Incomplete', progress: 0.5 });
      emit(balancesEvent(id, 7n));
    }),
    network: SEPOLIA,
    rpcUrl: 'x',
  });
  const words = phrase();
  await svc.open(words);
  expect(svc.getState().phase).toBe('error');
  incomplete = false;
  await svc.open(words);
  expect(svc.getState().phase).toBe('ready');
  expect(svc.getState().balances.map((b) => b.raw)).toEqual(['7']);
});

test('balances: a retry with another phrase closes the first database and shows nothing of it', async () => {
  const opened: Parameters<typeof memorySql>[0] = [];
  let fail = true;
  const svc = createBalances({
    openSql: memorySql(opened),
    engine: fakeEngine((emit, id) => {
      emit(balancesEvent(id, 9n));
      if (fail) throw new Error('engine down');
    }),
    network: SEPOLIA,
    rpcUrl: 'x',
  });
  await svc.open(phrase());
  expect(svc.getState().phase).toBe('error');
  fail = false;
  await svc.open(phrase());
  expect(opened).toHaveLength(2);
  expect(opened[0]!.closed).toBe(true);
  expect(opened[0]!.key).not.toBe(opened[1]!.key);
  expect(svc.getState().phase).toBe('ready');
  expect(svc.getState().railgunAddress).toBe('0zk-2');
});

/** An SQL port whose balance inserts wait for `release`, and then fail if `fail` is set. */
const gatedSql = () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const ctl = { gated: true, fail: false, release: () => release() };
  const base = memorySql([]);
  const openSql: OpenSql = async (n, k) => {
    const s = await base(n, k);
    const gatedHere = ctl.gated;
    return {
      ...s,
      run: async (q, p) => {
        if (gatedHere && /^INSERT INTO private_balances/.test(q)) {
          await gate;
          if (ctl.fail) throw new Error('late failure');
        }
        return s.run(q, p);
      },
    };
  };
  return { openSql, ctl };
};

/** First refresh: emits a balance, then fails. Later refreshes: emit and succeed. */
const flakyEngine = () => {
  const amounts = [9n, 7n];
  let calls = 0;
  return fakeEngine((emit, id) => {
    calls += 1;
    emit(balancesEvent(id, amounts[calls - 1] ?? 1n));
    if (calls === 1) throw new Error('engine down');
  });
};

test('balances: a pending write from an earlier attempt never shows during a retry', async () => {
  const { openSql, ctl } = gatedSql();
  const svc = createBalances({ openSql, engine: flakyEngine(), network: SEPOLIA, rpcUrl: 'x' });
  await svc.open(phrase());
  expect(svc.getState().phase).toBe('error');
  const seen: string[] = [];
  svc.subscribe(() => seen.push(...svc.getState().balances.map((b) => b.raw)));
  ctl.gated = false;
  const retry = svc.open(phrase());
  ctl.release();
  await retry;
  expect(svc.getState().phase).toBe('ready');
  expect(seen).not.toContain('9');
  expect(svc.getState().balances.map((b) => b.raw)).toEqual(['7']);
});

test('balances: a late failure of an earlier attempt does not fail the retry', async () => {
  const { openSql, ctl } = gatedSql();
  const svc = createBalances({ openSql, engine: flakyEngine(), network: SEPOLIA, rpcUrl: 'x' });
  await svc.open(phrase());
  ctl.gated = false;
  ctl.fail = true;
  const retry = svc.open(phrase());
  ctl.release();
  await retry;
  expect(svc.getState().phase).toBe('ready');
  expect(svc.getState().error).toBeNull();
});

test('balances: a fatal engine event puts the service in error', async () => {
  let emitFatal!: () => void;
  const svc = createBalances({
    openSql: memorySql([]),
    engine: fakeEngine((emit, id) => {
      emit(balancesEvent(id, 3n));
      emitFatal = () => emit({ event: 'fatal', message: 'The engine store failed, and it is stopped for this session.' });
    }),
    network: SEPOLIA,
    rpcUrl: 'x',
  });
  await svc.open(phrase());
  expect(svc.getState().phase).toBe('ready');
  emitFatal();
  expect(svc.getState().phase).toBe('error');
  expect(svc.getState().error).toContain('Restart the app');
});

test('balances: a fatal event during the refresh is not overwritten, and a new open fails at once', async () => {
  let sends = 0;
  const base = fakeEngine((emit, id) => {
    emit(balancesEvent(id, 4n));
    emit({ event: 'fatal', message: 'The engine store failed, and it is stopped for this session.' });
  });
  const engine: Engine = { ...base, send: (c) => (sends++, base.send(c)) };
  const svc = createBalances({ openSql: memorySql([]), engine, network: SEPOLIA, rpcUrl: 'x' });
  await svc.open(phrase());
  expect(svc.getState().phase).toBe('error');
  expect(svc.getState().error).toContain('Restart the app');
  const before = sends;
  await svc.open(phrase());
  expect(svc.getState().phase).toBe('error');
  expect(sends).toBe(before);
});
