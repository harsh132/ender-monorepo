// `bun test` in packages/sdk. The cases from the PR 1 review: the channel close, a failed write,
// an incomplete scan, and a retry with another phrase.
import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { Wallet } from 'ethers';

import { SEPOLIA, createBalances, createEngineChannel, openWalletDb, type BalancesOptions, type Engine, type EngineEvent, type OpenSql, type Sql } from '../src';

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
    restart: () => {},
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
  const ch = createEngineChannel((j) => posted.push(j), () => {});
  const pending = ch.engine.send({ type: 'start', walletSource: 'x', poiNodeUrls: [] });
  ch.close('gone');
  ch.receive(JSON.stringify({ event: 'ready', report: { msPerHash: 0.1, origin: '', isSecureContext: true } }));
  await expect(pending).rejects.toThrow('gone');
  expect(posted).toHaveLength(0);
});

test('channel: a command that resumes after a close is not posted', async () => {
  const posted: string[] = [];
  const ch = createEngineChannel((j) => posted.push(j), () => {});
  ch.receive(JSON.stringify({ event: 'ready', report: { msPerHash: 0.1, origin: '', isSecureContext: true } }));
  const pending = ch.engine.send({ type: 'start', walletSource: 'x', poiNodeUrls: [] });
  ch.close('gone');
  await expect(pending).rejects.toThrow();
  expect(posted).toHaveLength(0);
});

/** The balances service with `open(words)`: it opens the wallet database for the phrase, as the session does. */
const balancesOn = (openSql: OpenSql, options: Omit<BalancesOptions, 'network' | 'rpcUrl'>) => {
  const svc = createBalances({ network: SEPOLIA, rpcUrl: 'x', ...options });
  return Object.assign(svc, { openWith: async (words: string) => svc.open(await openWalletDb(openSql, words), words) });
};

test('balances: a failed write fails the open', async () => {
  const opened: Parameters<typeof memorySql>[0] = [];
  const openSql = memorySql(opened);
  const svc = balancesOn(
    async (n, k) => {
      const s = await openSql(n, k);
      opened.at(-1)!.failWrites = true;
      return s;
    },
    { engine: fakeEngine((emit, id) => emit(balancesEvent(id, 5n))) },
  );
  await svc.openWith(phrase());
  expect(svc.getState().phase).toBe('error');
  expect(svc.getState().error).toContain('disk full');
});

test('balances: an incomplete scan fails the open, and a retry works', async () => {
  let incomplete = true;
  const svc = balancesOn(memorySql([]), {
    engine: fakeEngine((emit, id) => {
      if (incomplete) emit({ event: 'merkletreeScan', chain: SEPOLIA.chain, status: 'Incomplete', progress: 0.5 });
      emit(balancesEvent(id, 7n));
    }),
  });
  const words = phrase();
  await svc.openWith(words);
  expect(svc.getState().phase).toBe('error');
  incomplete = false;
  await svc.openWith(words);
  expect(svc.getState().phase).toBe('ready');
  expect(svc.getState().balances.map((b) => b.raw)).toEqual(['7']);
});

test('balances: a retry with another phrase shows nothing of the first', async () => {
  let fail = true;
  const svc = balancesOn(memorySql([]), {
    engine: fakeEngine((emit, id) => {
      emit(balancesEvent(id, 9n));
      if (fail) throw new Error('engine down');
    }),
  });
  await svc.openWith(phrase());
  expect(svc.getState().phase).toBe('error');
  fail = false;
  await svc.openWith(phrase());
  expect(svc.getState().phase).toBe('ready');
  expect(svc.getState().railgunAddress).toBe('0zk-2');
});

test('balances: a close during an open shows nothing more of that open', async () => {
  let finish!: () => void;
  const svc = balancesOn(memorySql([]), {
    engine: fakeEngine((emit, id) => {
      emit(balancesEvent(id, 9n));
      finish = () => emit(balancesEvent(id, 8n));
    }),
  });
  const words = phrase();
  await svc.openWith(words);
  expect(svc.getState().phase).toBe('ready');
  svc.close();
  expect(svc.getState()).toMatchObject({ phase: 'locked', railgunAddress: null, balances: [], source: null });
  // A balance event after the close does not reach the state.
  finish();
  await Bun.sleep(5);
  expect(svc.getState().balances).toEqual([]);

  // An open that a close stops part way: it never shows `ready` or an error.
  const slow = Promise.withResolvers<void>();
  const held = balancesOn(memorySql([]), {
    engine: { ...fakeEngine((emit, id) => emit(balancesEvent(id, 1n))), send: async () => slow.promise as never },
  });
  const running = held.openWith(phrase());
  await Bun.sleep(5);
  held.close();
  slow.resolve();
  await running;
  expect(held.getState()).toMatchObject({ phase: 'locked', error: null });
});

test('balances: after a close, late engine events change nothing, and the close waits for accepted writes', async () => {
  let emit!: (e: EngineEvent) => void;
  let id = '';
  const { openSql, ctl } = gatedSql();
  const svc = balancesOn(openSql, {
    engine: fakeEngine((e, walletId) => {
      emit = e;
      id = walletId;
    }),
  });
  ctl.gated = true;
  const words = phrase();
  const db = await openWalletDb(openSql, words);
  await svc.open(db, words);
  expect(svc.getState().phase).toBe('ready');
  // A balance event whose insert waits: the close must wait for it.
  emit(balancesEvent(id, 5n));
  let drained = false;
  void Promise.resolve(svc.close()).then(() => (drained = true));
  await Bun.sleep(5);
  expect(drained).toBe(false);
  ctl.release();
  await Bun.sleep(5);
  expect(drained).toBe(true);
  expect(await db.all('SELECT raw FROM private_balances')).toEqual([{ raw: '5' }]);

  emit({ event: 'merkletreeScan', chain: SEPOLIA.chain, status: 'Started', progress: 0.3 });
  emit({ event: 'fatal', message: 'The engine store failed.' });
  expect(svc.getState()).toMatchObject({ phase: 'locked', scan: null, error: null });
  // The next open shows the fatal error.
  await svc.open(db, words);
  expect(svc.getState().phase).toBe('error');
  expect(svc.getState().error).toContain('Lock the wallet');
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
  const svc = balancesOn(openSql, { engine: flakyEngine() });
  await svc.openWith(phrase());
  expect(svc.getState().phase).toBe('error');
  const seen: string[] = [];
  svc.subscribe(() => seen.push(...svc.getState().balances.map((b) => b.raw)));
  ctl.gated = false;
  const words = phrase();
  const db = await openWalletDb(openSql, words);
  // The retry starts here, before the earlier write ends.
  const retry = svc.open(db, words);
  ctl.release();
  await retry;
  expect(svc.getState().phase).toBe('ready');
  expect(seen).not.toContain('9');
  expect(svc.getState().balances.map((b) => b.raw)).toEqual(['7']);
});

test('balances: a late failure of an earlier attempt does not fail the retry', async () => {
  const { openSql, ctl } = gatedSql();
  const svc = balancesOn(openSql, { engine: flakyEngine() });
  await svc.openWith(phrase());
  ctl.gated = false;
  ctl.fail = true;
  const words = phrase();
  const db = await openWalletDb(openSql, words);
  // The retry starts here, before the earlier write ends.
  const retry = svc.open(db, words);
  ctl.release();
  await retry;
  expect(svc.getState().phase).toBe('ready');
  expect(svc.getState().error).toBeNull();
});

test('balances: a fatal engine event puts the service in error', async () => {
  let emitFatal!: () => void;
  const svc = balancesOn(memorySql([]), {
    engine: fakeEngine((emit, id) => {
      emit(balancesEvent(id, 3n));
      emitFatal = () => emit({ event: 'fatal', message: 'The engine store failed, and it is stopped for this session.' });
    }),
  });
  await svc.openWith(phrase());
  expect(svc.getState().phase).toBe('ready');
  emitFatal();
  expect(svc.getState().phase).toBe('error');
  expect(svc.getState().error).toContain('Lock the wallet');
});

test('balances: a fatal event during the refresh is not overwritten, and a new open fails at once', async () => {
  let sends = 0;
  const base = fakeEngine((emit, id) => {
    emit(balancesEvent(id, 4n));
    emit({ event: 'fatal', message: 'The engine store failed, and it is stopped for this session.' });
  });
  const engine: Engine = { ...base, send: (c) => (sends++, base.send(c)) };
  const svc = balancesOn(memorySql([]), { engine });
  await svc.openWith(phrase());
  expect(svc.getState().phase).toBe('error');
  expect(svc.getState().error).toContain('Lock the wallet');
  const before = sends;
  await svc.openWith(phrase());
  expect(svc.getState().phase).toBe('error');
  expect(sends).toBe(before);
});

/** An engine that records each command and restart. `stopHangs`: the stop never answers. */
const recordingEngine = (opts: { stopHangs?: boolean } = {}) => {
  const log: string[] = [];
  const listeners = new Set<(e: EngineEvent) => void>();
  const emit = (e: EngineEvent) => listeners.forEach((l) => l(e));
  const engine: Engine = {
    send: async <T>(c: Parameters<Engine['send']>[0]): Promise<T> => {
      log.push(c.type);
      if (c.type === 'stop' && opts.stopHangs) return new Promise<T>(() => {});
      if (c.type === 'createWallet') return { id: 'w', railgunAddress: '0zk' } as T;
      if (c.type === 'refreshBalances') emit(balancesEvent('w', 3n));
      return null as T;
    },
    onEvent: (l) => (listeners.add(l), () => listeners.delete(l)),
    restart: () => void log.push('restart'),
  };
  return { engine, log, emit };
};

test('balances: a lock stops the engine and restarts it, and the next open waits for the restart', async () => {
  const { engine, log } = recordingEngine();
  const svc = balancesOn(memorySql([]), { engine });
  const words = phrase();
  await svc.openWith(words);
  expect(svc.getState().phase).toBe('ready');
  log.length = 0;
  svc.close();
  await svc.openWith(words);
  expect(log.slice(0, 3)).toEqual(['stop', 'restart', 'start']);
  expect(svc.getState().phase).toBe('ready');
});

test('balances: a lock before any engine command restarts nothing, and a stop that hangs still restarts', async () => {
  const quiet = recordingEngine();
  const idle = balancesOn(memorySql([]), { engine: quiet.engine });
  idle.close();
  await Bun.sleep(5);
  expect(quiet.log).toEqual([]);

  const hung = recordingEngine({ stopHangs: true });
  const svc = balancesOn(memorySql([]), { engine: hung.engine });
  await svc.openWith(phrase());
  hung.log.length = 0;
  svc.close();
  await Bun.sleep(5300);
  expect(hung.log).toEqual(['stop', 'restart']);
}, 10_000);

test('balances: a fatal engine error holds until the restart at a lock', async () => {
  const { engine, emit } = recordingEngine();
  const svc = balancesOn(memorySql([]), { engine });
  const words = phrase();
  await svc.openWith(words);
  emit({ event: 'fatal', message: 'The engine store failed.' });
  expect(svc.getState().error).toContain('Lock the wallet');
  svc.close();
  await svc.openWith(words);
  expect(svc.getState()).toMatchObject({ phase: 'ready', error: null });
});

test('channel: a restart fails the commands in flight, reloads, and the next ready starts again', async () => {
  const posted: string[] = [];
  let reloads = 0;
  const ch = createEngineChannel((j) => posted.push(j), () => void (reloads += 1));
  ch.receive(JSON.stringify({ event: 'ready', report: { msPerHash: 0.1, origin: '', isSecureContext: true } }));
  const inFlight = ch.engine.send({ type: 'stop' });
  ch.engine.restart();
  await expect(inFlight).rejects.toThrow(/The engine (restarts|stopped before the command was sent)/);
  expect(reloads).toBe(1);
  const next = ch.engine.send({ type: 'reset' });
  await Bun.sleep(1);
  // It waits for the new document's ready.
  expect(posted).toHaveLength(0);
  ch.receive(JSON.stringify({ event: 'ready', report: { msPerHash: 0.1, origin: '', isSecureContext: true } }));
  await Bun.sleep(1);
  expect(posted).toHaveLength(1);
  ch.receive(JSON.stringify({ id: JSON.parse(posted[0]!).id, ok: true, result: null }));
  await expect(next).resolves.toBeNull();
});

/** An engine whose commands wait for `answer`, and whose restart fails the ones in flight, as the channel does. */
const heldEngine = () => {
  const log: string[] = [];
  const waiting: { type: string; resolve: (v: unknown) => void; reject: (e: Error) => void }[] = [];
  const listeners = new Set<(e: EngineEvent) => void>();
  const engine: Engine = {
    send: <T>(c: Parameters<Engine['send']>[0]): Promise<T> => {
      log.push(c.type);
      return new Promise<T>((resolve, reject) => waiting.push({ type: c.type, resolve: resolve as (v: unknown) => void, reject }));
    },
    onEvent: (l) => (listeners.add(l), () => listeners.delete(l)),
    restart: () => {
      log.push('restart');
      for (const w of waiting.splice(0)) w.reject(new Error('The engine restarts.'));
    },
  };
  /** Answers the oldest waiting command of that type. */
  const answer = async (type: string, value: unknown = null) => {
    for (let i = 0; i < 2000 && !waiting.some((w) => w.type === type); i++) await Bun.sleep(1);
    const at = waiting.findIndex((w) => w.type === type);
    if (at < 0) throw new Error(`no ${type} waits`);
    waiting.splice(at, 1)[0]!.resolve(value);
  };
  const emit = (e: EngineEvent) => listeners.forEach((l) => l(e));
  return { engine, log, answer, emit };
};

test('balances: a lock during the wallet load sends no wallet, and no phrase, to the new engine', async () => {
  const h = heldEngine();
  const openSql = memorySql([]);
  const svc = balancesOn(openSql, { engine: h.engine });
  const words = phrase();
  const db = await openWalletDb(openSql, words);
  // A wallet the database knows, so that the open tries a load.
  await db.run(`INSERT INTO meta (key, value) VALUES ('railgun_wallet_id', 'w')`);
  const running = svc.open(db, words);
  await h.answer('start');
  await h.answer('loadProvider');
  for (let i = 0; i < 50 && !h.log.includes('loadWallet'); i++) await Bun.sleep(1);
  svc.close();
  await h.answer('stop');
  await running;
  await Bun.sleep(5);
  expect(h.log).not.toContain('createWallet');
  expect(svc.getState().phase).toBe('locked');
});

test('balances: an unlock during the stop that follows a fatal error opens once the restart is done', async () => {
  const h = heldEngine();
  const openSql = memorySql([]);
  const svc = balancesOn(openSql, { engine: h.engine });
  const words = phrase();
  const first = svc.openWith(words);
  for (let i = 0; i < 2000 && !h.log.includes('start'); i++) await Bun.sleep(1);
  // The fatal error comes while the start waits.
  h.emit({ event: 'fatal', message: 'The engine store failed.' });
  await h.answer('start');
  await first;
  expect(svc.getState().phase).toBe('error');
  svc.close();
  const second = svc.openWith(words);
  await Bun.sleep(5);
  await h.answer('stop');
  await h.answer('start');
  await h.answer('loadProvider');
  await h.answer('createWallet', { id: 'w', railgunAddress: '0zk' });
  await h.answer('refreshBalances');
  await second;
  expect(svc.getState()).toMatchObject({ phase: 'ready', error: null });
});

test('channel: after a restart, a message from the earlier document is dropped', async () => {
  const posted: string[] = [];
  const docs: number[] = [];
  const ch = createEngineChannel((j) => posted.push(j), (doc) => docs.push(doc));
  const ready = JSON.stringify({ event: 'ready', report: { msPerHash: 0.1, origin: '', isSecureContext: true } });
  ch.receive(ready, 0);
  ch.engine.restart();
  expect(docs).toEqual([1]);
  const seen: string[] = [];
  ch.engine.onEvent((e) => seen.push(e.event));
  // The old document's late ready and fatal: dropped. The command waits for the new document.
  ch.receive(ready, 0);
  ch.receive(JSON.stringify({ event: 'fatal', message: 'old' }), 0);
  const next = ch.engine.send({ type: 'stop' });
  await Bun.sleep(1);
  expect(posted).toHaveLength(0);
  expect(seen).toEqual([]);
  ch.receive(ready, 1);
  await Bun.sleep(1);
  expect(posted).toHaveLength(1);
  ch.receive(JSON.stringify({ id: JSON.parse(posted[0]!).id, ok: true, result: null }), 1);
  await expect(next).resolves.toBeNull();
});

test('channel: the death of an earlier document does not close the channel for the new one', async () => {
  const posted: string[] = [];
  const ch = createEngineChannel((j) => posted.push(j), () => {});
  const ready = JSON.stringify({ event: 'ready', report: { msPerHash: 0.1, origin: '', isSecureContext: true } });
  ch.receive(ready, 0);
  ch.engine.restart();
  const next = ch.engine.send({ type: 'stop' });
  // The old renderer dies late: no effect on the command that waits for document 1.
  ch.close('engine renderer process gone', 0);
  ch.receive(ready, 1);
  await Bun.sleep(1);
  expect(posted).toHaveLength(1);
  ch.receive(JSON.stringify({ id: JSON.parse(posted[0]!).id, ok: true, result: null }), 1);
  await expect(next).resolves.toBeNull();
  // The current document's death closes it.
  const last = ch.engine.send({ type: 'stop' });
  await Bun.sleep(1);
  ch.close('engine renderer process gone', 1);
  await expect(last).rejects.toThrow('engine renderer process gone');
});
