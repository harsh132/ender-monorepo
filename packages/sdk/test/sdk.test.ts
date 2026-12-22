// `bun test` in packages/sdk. The cases from the PR 1 review: the channel close, a failed write,
// an incomplete scan, and a retry with another phrase.
import { Database } from 'bun:sqlite';
import { expect, jest, test } from 'bun:test';
import { Wallet } from 'ethers';

import {
  BUILT_IN_NETWORKS,
  BUILT_IN_TOKENS,
  createBalances,
  createEngineChannel,
  createTokens,
  etaText,
  openWalletDb,
  type BalancesOptions,
  type Engine,
  type EngineEvent,
  type ListedToken,
  type NetworkInfo,
  type NetworksState,
  type OpenSql,
  type Sql,
  type Store,
  type TokensState,
} from '../src';
import type { PendingNote, TxidStatus } from '../src/engine/protocol';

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
      if (c.type === 'refreshBalances') {
        onRefresh(emit, c.walletIds[0]!);
        // RAILGUN reports `Complete` after the scan's balances.
        emit({ event: 'merkletreeScan', chain: c.chain, status: 'Complete', progress: 1 });
      }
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

const network = (key: string) => BUILT_IN_NETWORKS.find((n) => n.key === key)!;
const SEPOLIA_CHAIN = { type: 0, id: 11155111 };
/** Sepolia's WETH, a built-in token. */
const WETH = '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14';

const balancesEvent = (walletId: string, amount: bigint, chain = SEPOLIA_CHAIN, tokenAddress = WETH): EngineEvent => ({
  event: 'balances',
  balances: { chain, railgunWalletID: walletId, balanceBucket: 'Spendable', erc20Amounts: [{ tokenAddress, amount }] },
});

/** The network list as the balances read it: open, with Sepolia active unless the list has no Sepolia. */
const networksOf = (list: NetworkInfo[] = [network('sepolia')], patch: Partial<NetworksState> = {}) => {
  let state: NetworksState = { phase: 'ready', networks: list, active: list.find((n) => n.key === 'sepolia') ?? list[0]!, showTestnets: true, error: null, ...patch };
  const listeners = new Set<() => void>();
  const store: Store<NetworksState> & { patch(p: Partial<NetworksState>): void } = {
    getState: () => state,
    subscribe: (l) => (listeners.add(l), () => listeners.delete(l)),
    patch: (p) => {
      state = { ...state, ...p };
      for (const l of listeners) l();
    },
  };
  return store;
};

/** The token list: the built-ins, open. `learn` records each call and lists the token as `LRN`. */
const tokensOf = () => {
  const builtIns: ListedToken[] = Object.entries(BUILT_IN_TOKENS).flatMap(([chainId, list]) => list.map((t) => ({ ...t, chainId: Number(chainId), builtIn: true })));
  let state: TokensState = { phase: 'ready', tokens: builtIns, error: null };
  const listeners = new Set<() => void>();
  const learned: string[] = [];
  const store: Pick<BalancesOptions['tokens'], 'getState' | 'subscribe' | 'learn'> & { learned: string[] } = {
    learned,
    getState: () => state,
    subscribe: (l) => (listeners.add(l), () => listeners.delete(l)),
    learn: async (chainId, address) => {
      learned.push(`${chainId}:${address}`);
      const t: ListedToken = { chainId, address, symbol: 'LRN', name: 'Learned', decimals: 2, builtIn: false };
      state = { ...state, tokens: [...state.tokens, t] };
      for (const l of listeners) l();
      return t;
    },
  };
  return store;
};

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
const balancesOn = (openSql: OpenSql, options: Pick<BalancesOptions, 'engine'> & Partial<BalancesOptions>) => {
  const svc = createBalances({ networks: networksOf(), tokens: tokensOf(), ...options });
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

test('balances: an incomplete scan is an error of the network, and a refresh retries it', async () => {
  let incomplete = true;
  const svc = balancesOn(memorySql([]), {
    engine: fakeEngine((emit, id) => {
      if (incomplete) emit({ event: 'merkletreeScan', chain: SEPOLIA_CHAIN, status: 'Incomplete', progress: 0.5 });
      emit(balancesEvent(id, 7n));
    }),
  });
  await svc.openWith(phrase());
  expect(svc.getState()).toMatchObject({ phase: 'ready', error: null });
  expect(svc.getState().scans).toMatchObject([{ network: 'sepolia', status: 'error', checkedAt: null }]);
  expect(svc.getState().scans[0]!.error).toContain('did not finish');
  incomplete = false;
  await svc.refresh();
  expect(svc.getState().scans).toMatchObject([{ network: 'sepolia', status: 'done', progress: 1, error: null }]);
  expect(svc.getState().scans[0]!.checkedAt).toBeNumber();
  expect(svc.getState().balances).toMatchObject([{ network: 'sepolia', chainId: 11155111, symbol: 'WETH', builtIn: true, raw: '7' }]);
});

/** Under fake timers, where `Bun.sleep` does not move: the promises and the database run to their end. */
const drain = async () => {
  for (let i = 0; i < 2000; i++) await Promise.resolve();
};

/** A wallet on Sepolia whose scan fails while `fail` is true, and the count of its scans. `emit` is there after the first scan. */
const failingScans = async (networks = networksOf()) => {
  const t = { fail: true, count: 0, emit: (_: EngineEvent): void => {} };
  const openSql = memorySql([]);
  const words = phrase();
  const db = await openWalletDb(openSql, words);
  const svc = balancesOn(openSql, {
    networks,
    engine: fakeEngine((emit, id) => {
      t.emit = emit;
      t.count += 1;
      if (t.fail) emit({ event: 'merkletreeScan', chain: SEPOLIA_CHAIN, status: 'Incomplete', progress: 0.5 });
      emit(balancesEvent(id, 7n));
    }),
  });
  /** The clock moves, and what it started runs to its end. */
  const pass = async (ms: number) => {
    jest.advanceTimersByTime(ms);
    await drain();
  };
  return Object.assign(t, { svc, pass, start: () => svc.open(db, words) });
};

test('balances: a failed scan runs again by itself, after a wait that doubles to 5 minutes', async () => {
  const t = await failingScans();
  jest.useFakeTimers();
  try {
    await t.start();
    expect(t.svc.getState()).toMatchObject({ phase: 'ready', scans: [{ status: 'error', error: 'The scan did not finish.', failures: 1 }] });
    for (const [i, seconds] of [5, 10, 20, 40, 80, 160, 300, 300].entries()) {
      await t.pass(seconds * 1000 - 1);
      expect(t.count).toBe(i + 1);
      await t.pass(1);
      expect(t.count).toBe(i + 2);
      expect(t.svc.getState()).toMatchObject({ phase: 'ready', scans: [{ status: 'error', failures: i + 2 }] });
    }
    // A scan that ends: the count starts again, and no retry waits.
    t.fail = false;
    await t.pass(300_000);
    expect(t.svc.getState()).toMatchObject({ phase: 'ready', scans: [{ status: 'done', error: null, failures: 0 }] });
    await t.pass(3_600_000);
    expect(t.count).toBe(10);
  } finally {
    jest.useRealTimers();
  }
});

test('balances: a refresh scans now and starts the waits again, and a lock ends the retries', async () => {
  const t = await failingScans();
  jest.useFakeTimers();
  try {
    await t.start();
    await t.pass(5000);
    await t.pass(10_000);
    expect(t.svc.getState().scans).toMatchObject([{ status: 'error', failures: 3 }]);
    // The user's try: at once. Its failure is one more in the row, and the waits start again: 5 s, then 10 s.
    // The retry that waited (20 s) is gone.
    await t.svc.refresh();
    expect(t.count).toBe(4);
    expect(t.svc.getState().scans).toMatchObject([{ status: 'error', failures: 4 }]);
    await t.pass(4999);
    expect(t.count).toBe(4);
    await t.pass(1);
    expect(t.count).toBe(5);
    await t.pass(9999);
    expect(t.count).toBe(5);
    await t.pass(1);
    expect(t.count).toBe(6);
    await t.svc.close();
    await t.pass(3_600_000);
    expect(t.count).toBe(6);
    expect(t.svc.getState()).toMatchObject({ phase: 'locked', scans: [] });
  } finally {
    jest.useRealTimers();
  }
});

test('balances: the retry scans only the network that failed, and none after a failure of the wallet', async () => {
  // Ethereum's scan ends: the engine reports `Incomplete` for Sepolia alone.
  const nets = networksOf([network('ethereum'), network('sepolia')]);
  const t = await failingScans(nets);
  jest.useFakeTimers();
  try {
    await t.start();
    expect(statuses(t.svc)).toEqual(['ethereum:done', 'sepolia:error']);
    expect(t.count).toBe(2);
    await t.pass(5000);
    expect(t.count).toBe(3);
    expect(t.svc.getState().scans).toMatchObject([{ status: 'done', failures: 0 }, { status: 'error', failures: 2 }]);

    // A network that no longer shows gets no scan. It waits, and scans when it shows again.
    nets.patch({ showTestnets: false });
    await t.pass(10_000);
    expect(t.count).toBe(3);
    nets.patch({ showTestnets: true });
    await drain();
    expect(t.count).toBe(4);
    expect(statuses(t.svc)).toEqual(['ethereum:done', 'sepolia:error']);

    // The engine fails: the wallet's own error, which a lock repairs. The retry that waits does nothing.
    t.emit({ event: 'fatal', message: 'The engine store failed.' });
    expect(t.svc.getState().phase).toBe('error');
    await t.pass(3_600_000);
    expect(t.count).toBe(4);
  } finally {
    jest.useRealTimers();
  }
});

test('balances: a retry with another phrase shows nothing of the first', async () => {
  let fail = true;
  const base = fakeEngine((emit, id) => emit(balancesEvent(id, 7n)));
  const engine: Engine = {
    ...base,
    send: async (c) => {
      if (fail && (c.type === 'loadWallet' || c.type === 'createWallet')) throw new Error('engine down');
      return base.send(c);
    },
  };
  const openSql = memorySql([]);
  const svc = balancesOn(openSql, { engine });
  // The first wallet's cache shows, and then its open fails.
  const first = phrase();
  const db = await openWalletDb(openSql, first);
  await db.run(`INSERT INTO meta (key, value) VALUES ('railgun_wallet_id', 'old')`);
  await db.run(`INSERT INTO private_balances VALUES ('old', 11155111, 'Spendable', '${WETH.toLowerCase()}', '9', 0)`);
  await svc.open(db, first);
  expect(svc.getState()).toMatchObject({ phase: 'error', error: 'engine down' });
  expect(svc.getState().balances.map((b) => b.raw)).toEqual(['9']);
  fail = false;
  const seen: string[] = [];
  svc.subscribe(() => seen.push(...svc.getState().balances.map((b) => b.raw)));
  await svc.openWith(phrase());
  expect(svc.getState().phase).toBe('ready');
  expect(seen).not.toContain('9');
  expect(svc.getState().balances.map((b) => b.raw)).toEqual(['7']);
  expect(svc.getState().railgunAddress).toBe('0zk-1');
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
  expect(svc.getState()).toMatchObject({ phase: 'locked', railgunAddress: null, balances: [], scans: [] });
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

  emit({ event: 'merkletreeScan', chain: SEPOLIA_CHAIN, status: 'Started', progress: 0.3 });
  emit({ event: 'fatal', message: 'The engine store failed.' });
  expect(svc.getState()).toMatchObject({ phase: 'locked', scans: [], error: null });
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

/** First refresh: 9. Later refreshes: 7. */
const countingEngine = () => {
  const amounts = [9n, 7n];
  let calls = 0;
  return fakeEngine((emit, id) => emit(balancesEvent(id, amounts[calls++] ?? 1n)));
};

test('balances: a write from before a lock never shows after the next unlock', async () => {
  const { openSql, ctl } = gatedSql();
  const svc = balancesOn(openSql, { engine: countingEngine() });
  // Its write waits at the gate.
  const first = svc.openWith(phrase());
  await Bun.sleep(5);
  svc.close();
  const seen: string[] = [];
  svc.subscribe(() => seen.push(...svc.getState().balances.map((b) => b.raw)));
  ctl.gated = false;
  const words = phrase();
  const db = await openWalletDb(openSql, words);
  // The next open starts here, before the earlier write ends.
  const retry = svc.open(db, words);
  ctl.release();
  await Promise.all([first, retry]);
  expect(svc.getState().phase).toBe('ready');
  expect(seen).not.toContain('9');
  expect(svc.getState().balances.map((b) => b.raw)).toEqual(['7']);
});

test('balances: a late failure of a write from before a lock does not fail the next unlock', async () => {
  const { openSql, ctl } = gatedSql();
  const svc = balancesOn(openSql, { engine: countingEngine() });
  const first = svc.openWith(phrase());
  await Bun.sleep(5);
  svc.close();
  ctl.gated = false;
  ctl.fail = true;
  const words = phrase();
  const db = await openWalletDb(openSql, words);
  const retry = svc.open(db, words);
  ctl.release();
  await Promise.all([first, retry]);
  expect(svc.getState()).toMatchObject({ phase: 'ready', error: null });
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
      if (c.type === 'refreshBalances') {
        emit(balancesEvent('w', 3n));
        emit({ event: 'merkletreeScan', chain: c.chain, status: 'Complete', progress: 1 });
      }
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
  for (let i = 0; i < 50 && !h.log.includes('loadWallet'); i++) await Bun.sleep(1);
  svc.close();
  await h.answer('stop');
  await running;
  await Bun.sleep(5);
  expect(h.log).not.toContain('createWallet');
  expect(svc.getState().phase).toBe('locked');
});

test('balances: the engine gets the RPCs for the scan when a network has them, else its RPCs', async () => {
  const urls: Record<string, string[]> = {};
  const h = scanEngine();
  const engine: Engine = {
    ...h.engine,
    send: <T>(c: Parameters<Engine['send']>[0]): Promise<T> => {
      if (c.type !== 'loadProvider') return h.engine.send<T>(c);
      urls[c.networkName] = (c.providerConfig as { providers: { provider: string }[] }).providers.map((p) => p.provider);
      return Promise.reject(new Error('not loaded'));
    },
  };
  const svc = balancesOn(memorySql([]), { engine, networks: networksOf([network('ethereum'), network('polygon'), network('arbitrum'), network('sepolia')]) });
  void svc.openWith(phrase());
  for (let i = 0; i < 2000 && !urls.Ethereum_Sepolia; i++) await Bun.sleep(1);
  svc.close();
  expect(urls).toEqual({
    Ethereum: ['https://mainnet.gateway.tenderly.co'],
    Polygon: ['https://polygon.gateway.tenderly.co'],
    Arbitrum: ['https://arb1.arbitrum.io/rpc'],
    // No RPC for the scan alone.
    Ethereum_Sepolia: network('sepolia').rpcUrls,
  });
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
  await h.answer('createWallet', { id: 'w', railgunAddress: '0zk' });
  await h.answer('loadProvider');
  await h.answer('refreshBalances');
  h.emit({ event: 'merkletreeScan', chain: SEPOLIA_CHAIN, status: 'Complete', progress: 1 });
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

/** Waits for `f`, then checks it. */
const until = async (f: () => boolean) => {
  for (let i = 0; i < 2000 && !f(); i++) await Bun.sleep(1);
  expect(f()).toBe(true);
};

/**
 * An engine whose provider loads and scans wait for the test, with a log of each command and its
 * network. `most`: the most scans that ran at one time.
 */
const scanEngine = (reply?: (c: Parameters<Engine['send']>[0]) => unknown) => {
  const log: string[] = [];
  const waiting = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const listeners = new Set<(e: EngineEvent) => void>();
  let scanning = 0;
  let most = 0;
  const held = (key: string) => {
    log.push(key);
    return new Promise((resolve, reject) => waiting.set(key, { resolve, reject }));
  };
  const engine: Engine = {
    send: async <T>(c: Parameters<Engine['send']>[0]): Promise<T> => {
      if (c.type === 'loadProvider') return (await held(`load ${c.networkName}`)) as T;
      if (c.type === 'refreshBalances') {
        most = Math.max(most, ++scanning);
        try {
          return (await held(`scan ${c.chain.id}`)) as T;
        } finally {
          scanning -= 1;
        }
      }
      log.push(c.type);
      const answer = reply?.(c);
      if (answer !== undefined) return answer as T;
      if (c.type === 'loadWallet') return { id: c.railgunWalletID, railgunAddress: '0zk' } as T;
      return (c.type === 'createWallet' ? { id: 'w', railgunAddress: '0zk' } : null) as T;
    },
    onEvent: (l) => (listeners.add(l), () => listeners.delete(l)),
    // As the channel: a new document fails the commands in flight.
    restart: () => {
      for (const w of waiting.values()) w.reject(new Error('The engine restarts.'));
      waiting.clear();
    },
  };
  const emit = (e: EngineEvent) => listeners.forEach((l) => l(e));
  /** Waits for the command, then answers it: null, or the error. A scan that ends also reports `Complete`, unless `complete` is false. */
  const answer = async (key: string, error?: string, complete = true) => {
    for (let i = 0; i < 2000 && !waiting.has(key); i++) await Bun.sleep(1);
    const w = waiting.get(key);
    if (!w) throw new Error(`no ${key} waits; the log: ${log.join(', ')}`);
    waiting.delete(key);
    if (error) w.reject(new Error(error));
    else w.resolve(null);
    await Bun.sleep(1);
    if (!error && complete && key.startsWith('scan ')) emit({ event: 'merkletreeScan', chain: { type: 0, id: Number(key.slice(5)) }, status: 'Complete', progress: 1 });
  };
  return { engine, log, answer, emit, most: () => most };
};

const statuses = (svc: { getState(): { scans: { network: string; status: string }[] } }) => svc.getState().scans.map((s) => `${s.network}:${s.status}`);

test('balances: replacing the RPC mid-scan reloads the existing wallet once with the latest provider', async () => {
  const e = scanEngine();
  const networks = networksOf();
  const words = phrase();
  const send = e.engine.send;
  const providers: unknown[] = [];
  e.engine.send = (command) => {
    if (command.type === 'loadProvider') providers.push(command.providerConfig);
    return send(command);
  };
  let finish!: () => void;
  const busy = new Promise<void>((done) => { finish = done; });
  const svc = balancesOn(memorySql([]), { engine: e.engine, networks, unlockPhrase: () => words, beforeRestart: () => busy });
  const opening = svc.openWith(words);
  await e.answer('load Ethereum_Sepolia');
  await until(() => e.log.includes('scan 11155111'));
  const change = (url: string) => networks.patch({ networks: [{ ...network('sepolia'), rpcUrls: [url] }] });
  change('https://first.example');
  change('https://second.example');
  expect(e.log).not.toContain('stop');
  finish();
  await opening;
  await e.answer('load Ethereum_Sepolia');
  await e.answer('scan 11155111');
  await until(() => svc.getState().phase === 'ready');
  expect(e.log.filter((s) => s === 'stop')).toHaveLength(1);
  expect(e.log.filter((s) => s === 'loadWallet')).toHaveLength(1);
  expect(providers[1]).toMatchObject({ providers: [{ provider: 'https://second.example' }] });
  expect(e.most()).toBe(1);
  change('https://second.example');
  await Bun.sleep(5);
  expect(e.log.filter((s) => s === 'stop')).toHaveLength(1);
  networks.patch({ networks: [], active: null });
  await until(() => e.log.filter((s) => s === 'stop').length === 2 && svc.getState().phase === 'ready');
  expect(svc.getState().scans).toEqual([]);
  await svc.close();
});

test('balances: a slow RPC restart retains the private address and amount until refreshed or locked', async () => {
  let release!: () => void;
  const stopping = new Promise<void>((resolve) => { release = resolve; });
  const e = scanEngine((command) => command.type === 'stop' ? stopping : undefined);
  const networks = networksOf();
  const words = phrase();
  const svc = balancesOn(memorySql([]), { engine: e.engine, networks, unlockPhrase: () => words });
  const opening = svc.openWith(words);
  await e.answer('load Ethereum_Sepolia');
  e.emit(balancesEvent('w', 5n));
  await e.answer('scan 11155111');
  await opening;
  await until(() => svc.getState().balances.length > 0);
  const before = svc.getState();
  const snapshots: typeof before[] = [];
  const unsubscribe = svc.subscribe(() => snapshots.push(svc.getState()));
  networks.patch({ networks: [{ ...network('sepolia'), rpcUrls: ['https://fresh.example'] }] });
  await until(() => e.log.includes('stop'));
  expect(svc.getState().phase).toBe('opening');
  expect(statuses(svc)).toEqual(['sepolia:waiting']);
  release();
  await e.answer('load Ethereum_Sepolia', 'RPC unavailable');
  await until(() => svc.getState().phase === 'ready');
  unsubscribe();
  for (const snapshot of snapshots) {
    expect(snapshot.railgunAddress).toBe('0zk');
    expect(snapshot.balances).toEqual(before.balances);
    expect(snapshot.phase).not.toBe('locked');
  }
  await svc.close();
  expect(svc.getState()).toMatchObject({ phase: 'locked', railgunAddress: null, balances: [] });
});

test('balances: a lock while publishing the restart state wins and clears the address', async () => {
  const networks = networksOf();
  const unlockPhrase = jest.fn(phrase);
  const svc = balancesOn(memorySql([]), { engine: fakeEngine(() => {}), networks, unlockPhrase });
  await svc.openWith(phrase());
  const off = svc.subscribe(() => {
    if (svc.getState().phase === 'opening') void svc.close();
  });
  networks.patch({ networks: [] });
  await until(() => svc.getState().phase === 'locked');
  await Bun.sleep(5);
  expect(unlockPhrase).not.toHaveBeenCalled();
  expect(svc.getState()).toMatchObject({ phase: 'locked', balances: [], railgunAddress: null });
  off();
});

test('balances: a lock cancels a pending provider restart', async () => {
  const networks = networksOf();
  const unlockPhrase = jest.fn(phrase);
  const svc = balancesOn(memorySql([]), { engine: fakeEngine(() => {}), networks, unlockPhrase });
  await svc.openWith(phrase());
  networks.patch({ networks: [] });
  await svc.close();
  await Bun.sleep(5);
  expect(unlockPhrase).not.toHaveBeenCalled();
  expect(svc.getState().phase).toBe('locked');
});

test('tokens: a decimal edit survives reopening and stays scoped to one contract and chain', async () => {
  const words = phrase();
  const db = await openWalletDb(memorySql([]), words);
  const svc = createTokens({ networks: networksOf() });
  await svc.open(db, words);
  const token = BUILT_IN_TOKENS[11155111]!.find((t) => t.symbol === 'USDC')!;
  await expect(svc.setDecimals(11155111, token.address, 37)).rejects.toThrow('0 to 36');
  await svc.setDecimals(11155111, token.address, 8);
  await svc.close();
  await svc.open(db, words);
  expect(svc.getState().tokens.find((t) => t.address === token.address)?.decimals).toBe(8);
  expect(token.decimals).toBe(6);
  expect(svc.getState().tokens.find((t) => t.chainId === 1 && t.symbol === 'USDC')?.decimals).toBe(6);
  await svc.close();
});

test('balances: the networks scan one at a time, the active one first, and each shows its own result', async () => {
  const e = scanEngine();
  // A network that the user added has no RAILGUN: no scan.
  const anvil: NetworkInfo = { ...network('sepolia'), key: 'custom-31337', chainId: 31337, builtIn: false };
  const svc = balancesOn(memorySql([]), { engine: e.engine, networks: networksOf([network('ethereum'), network('polygon'), network('sepolia'), anvil]) });
  const opening = svc.openWith(phrase());
  await e.answer('load Ethereum_Sepolia');
  expect(statuses(svc)).toEqual(['ethereum:waiting', 'polygon:waiting', 'sepolia:scanning']);
  expect(svc.getState().scans[0]!.checkedAt).toBeNull();
  e.emit(balancesEvent('w', 5n));
  await e.answer('scan 11155111');
  await e.answer('load Ethereum', 'RPC down');
  await e.answer('load Polygon');
  e.emit(balancesEvent('w', 6n, { type: 0, id: 137 }, '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359'));
  await e.answer('scan 137');
  await opening;
  expect(e.most()).toBe(1);
  expect(e.log).toEqual(['start', 'createWallet', 'load Ethereum_Sepolia', 'scan 11155111', 'load Ethereum', 'load Polygon', 'scan 137']);
  expect(svc.getState()).toMatchObject({
    phase: 'ready',
    error: null,
    scans: [
      { network: 'ethereum', status: 'error', error: 'RPC down', checkedAt: null },
      { network: 'polygon', status: 'done', error: null },
      { network: 'sepolia', status: 'done', error: null },
    ],
  });
  // In the order of the list.
  expect(svc.getState().balances.map((b) => `${b.network} ${b.symbol} ${b.amount}`)).toEqual(['polygon USDC 0.000006', 'sepolia WETH 0.000000000000000005']);

  // A refresh: the networks with balances before the others. A provider loads only where none did.
  e.log.length = 0;
  const again = svc.refresh();
  expect(svc.getState().phase).toBe('syncing');
  await e.answer('scan 11155111');
  await e.answer('scan 137');
  await e.answer('load Ethereum');
  await e.answer('scan 1');
  await again;
  expect(e.log).toEqual(['scan 11155111', 'scan 137', 'load Ethereum', 'scan 1']);
  expect(statuses(svc)).toEqual(['ethereum:done', 'polygon:done', 'sepolia:done']);
  expect(svc.getState().phase).toBe('ready');
});

test('balances: each network says when its pending notes can clear, and whether its TXID queue stopped', async () => {
  const shieldAt = Math.floor(Date.now() / 1000) - 60;
  let notes: PendingNote[] = [{ shield: true, at: shieldAt }];
  let txid: TxidStatus = { local: 4177, validated: 9000 };
  const e = scanEngine((c) => (c.type === 'pendingNotes' ? notes : c.type === 'txidStatus' ? txid : undefined));
  const svc = balancesOn(memorySql([]), { engine: e.engine, networks: networksOf() });
  const pending = (amount: bigint): EngineEvent => ({
    event: 'balances',
    balances: { chain: SEPOLIA_CHAIN, railgunWalletID: 'w', balanceBucket: 'ShieldPending', erc20Amounts: [{ tokenAddress: WETH, amount }] },
  });
  const sepolia = () => svc.getState().scans[0]!;

  // A new shield on Sepolia: its block time and Sepolia's 12 minutes. The engine stops its TXID
  // queue during the scan, and the tree is behind the node's: paused.
  const opening = svc.openWith(phrase());
  await e.answer('load Ethereum_Sepolia');
  await until(() => e.log.includes('scan 11155111'));
  e.emit(pending(5n));
  e.emit({ event: 'txidStall' });
  await e.answer('scan 11155111');
  await opening;
  await until(() => sepolia().readyAt !== null && sepolia().txidPaused);
  expect(sepolia().readyAt).toBe(shieldAt * 1000 + 12 * 60_000);
  expect(etaText(sepolia().readyAt, Date.now())).toBe('Spendable in about 11 min');

  // A note of a spend waits on proof of innocence alone: no time to give. The tree caught up: a
  // paused network is checked at its next scan, with no stall.
  notes = [{ shield: false, at: 0 }];
  txid = { local: 9000, validated: 9000 };
  const again = svc.refresh();
  await until(() => e.log.filter((x) => x === 'scan 11155111').length === 2);
  e.emit(pending(6n));
  await e.answer('scan 11155111');
  await again;
  await until(() => sepolia().readyAt === 0 && !sepolia().txidPaused);
  expect(etaText(sepolia().readyAt, Date.now())).toBe('Clearing proof of innocence');

  // No pending note: no time, and no read of the notes.
  const reads = e.log.filter((x) => x === 'pendingNotes').length;
  e.emit(pending(0n));
  await until(() => sepolia().readyAt === null);
  expect(e.log.filter((x) => x === 'pendingNotes').length).toBe(reads);
  expect(etaText(null, Date.now())).toBeNull();

  // A stall with no scan changes nothing; a lock clears it all.
  e.emit({ event: 'txidStall' });
  await svc.close();
  expect(svc.getState().scans).toEqual([]);
});

/** A promise and its resolver: an engine answer that the test gives later. */
const deferred = <T>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

const pendingOn = (chain: { type: number; id: number }, amount: bigint, token = WETH): EngineEvent => ({
  event: 'balances',
  balances: { chain, railgunWalletID: 'w', balanceBucket: 'ShieldPending', erc20Amounts: [{ tokenAddress: token, amount }] },
});

test('balances: a balance change during a read of the pending notes reads them again, and the newest wins', async () => {
  const reads: ReturnType<typeof deferred<PendingNote[]>>[] = [];
  const e = scanEngine((c) => {
    if (c.type !== 'pendingNotes') return undefined;
    const d = deferred<PendingNote[]>();
    reads.push(d);
    return d.promise;
  });
  const svc = balancesOn(memorySql([]), { engine: e.engine, networks: networksOf() });
  const opening = svc.openWith(phrase());
  await e.answer('load Ethereum_Sepolia');
  e.emit(pendingOn(SEPOLIA_CHAIN, 5n));
  await until(() => reads.length === 1);
  // A second change while the first read waits: no second read beside it.
  e.emit(pendingOn(SEPOLIA_CHAIN, 6n));
  await Bun.sleep(5);
  expect(reads).toHaveLength(1);
  reads[0]!.resolve([{ shield: false, at: 0 }]);
  await until(() => reads.length === 2);
  const at = Math.floor(Date.now() / 1000);
  reads[1]!.resolve([{ shield: true, at }]);
  await until(() => svc.getState().scans[0]!.readyAt === at * 1000 + 12 * 60_000);
  await e.answer('scan 11155111');
  await opening;
});

test("balances: a TXID stop during another network's scan, or with none, checks each network whose TXID sync ended", async () => {
  const status: Record<string, TxidStatus> = { Ethereum_Sepolia: { local: 4177, validated: 9000 }, Ethereum: { local: 500, validated: 500 } };
  const asked: string[] = [];
  const e = scanEngine((c) => (c.type === 'txidStatus' ? (asked.push(c.networkName), status[c.networkName]) : undefined));
  const svc = balancesOn(memorySql([]), { engine: e.engine, networks: networksOf([network('ethereum'), network('sepolia')]) });
  const scan = (key: string) => svc.getState().scans.find((x) => x.network === key)!;
  const opening = svc.openWith(phrase());
  await e.answer('load Ethereum_Sepolia');
  await e.answer('scan 11155111');
  await e.answer('load Ethereum');
  await until(() => e.log.includes('scan 1'));
  // Sepolia's poller stops while Ethereum scans: Sepolia's sync ended, so it is checked now; Ethereum at the end of its scan.
  e.emit({ event: 'txidStall' });
  await until(() => scan('sepolia').txidPaused);
  expect(asked).toEqual(['Ethereum_Sepolia']);
  await e.answer('scan 1');
  await opening;
  await until(() => asked.length === 2);
  expect(asked).toEqual(['Ethereum_Sepolia', 'Ethereum']);
  expect(scan('ethereum').txidPaused).toBe(false);
  expect(scan('sepolia').txidPaused).toBe(true);
  await svc.close();

  // A stop with no scan, in a new unlock: each network whose sync ended is checked.
  asked.length = 0;
  const again = svc.openWith(phrase());
  await e.answer('load Ethereum_Sepolia');
  await e.answer('scan 11155111');
  await e.answer('load Ethereum');
  await e.answer('scan 1');
  await again;
  expect(scan('sepolia').txidPaused).toBe(false);
  e.emit({ event: 'txidStall' });
  await until(() => scan('sepolia').txidPaused);
  expect(asked.sort()).toEqual(['Ethereum', 'Ethereum_Sepolia']);
  await svc.close();
});

test('balances: a stop after a network was checked, within the throttle, checks it again at the next sweep', async () => {
  const status: Record<string, TxidStatus> = { Ethereum_Sepolia: { local: 9000, validated: 9000 }, Ethereum: { local: 500, validated: 500 } };
  const asked: string[] = [];
  const e = scanEngine((c) => (c.type === 'txidStatus' ? (asked.push(c.networkName), status[c.networkName]) : undefined));
  const svc = balancesOn(memorySql([]), { engine: e.engine, networks: networksOf([network('ethereum'), network('sepolia')]), sweepMs: 100 });
  const scan = (key: string) => svc.getState().scans.find((x) => x.network === key)!;
  const opening = svc.openWith(phrase());
  await e.answer('load Ethereum_Sepolia');
  await e.answer('scan 11155111');
  await e.answer('load Ethereum');
  await until(() => e.log.includes('scan 1'));
  // A stop while Ethereum scans: the sweep checks Sepolia, and Ethereum's scan checks Ethereum at its end.
  e.emit({ event: 'txidStall' });
  await until(() => asked.length === 1);
  await e.answer('scan 1');
  await opening;
  await until(() => asked.length === 2);
  expect(asked).toEqual(['Ethereum_Sepolia', 'Ethereum']);
  // Ethereum's poller stops now, twice, inside the throttle: one sweep checks both networks again.
  status.Ethereum = { local: 500, validated: 900 };
  e.emit({ event: 'txidStall' });
  e.emit({ event: 'txidStall' });
  await until(() => scan('ethereum').txidPaused);
  expect(asked.slice(2).sort()).toEqual(['Ethereum', 'Ethereum_Sepolia']);
  expect(scan('sepolia').txidPaused).toBe(false);
  await svc.close();
});

test('balances: a scan that starts after a stop, while the sweep waits, checks its network at its end', async () => {
  const status: Record<string, TxidStatus> = { Ethereum_Sepolia: { local: 9000, validated: 9000 }, Ethereum: { local: 500, validated: 500 } };
  const asked: string[] = [];
  const e = scanEngine((c) => (c.type === 'txidStatus' ? (asked.push(c.networkName), status[c.networkName]) : undefined));
  const svc = balancesOn(memorySql([]), { engine: e.engine, networks: networksOf([network('ethereum'), network('sepolia')]), sweepMs: 100 });
  const scan = (key: string) => svc.getState().scans.find((x) => x.network === key)!;
  const opening = svc.openWith(phrase());
  await e.answer('load Ethereum_Sepolia');
  await e.answer('scan 11155111');
  await e.answer('load Ethereum');
  await e.answer('scan 1');
  await opening;
  // A stop with no scan: the first sweep runs at once and checks both.
  e.emit({ event: 'txidStall' });
  await until(() => asked.length === 2);
  // Another stop: its sweep waits for the throttle. A refresh starts Sepolia's scan before it fires.
  status.Ethereum_Sepolia = { local: 4177, validated: 9000 };
  e.emit({ event: 'txidStall' });
  const again = svc.refresh();
  await until(() => e.log.filter((x) => x === 'scan 11155111').length === 2);
  // The sweep checks Ethereum and leaves Sepolia, which scans, to its scan.
  await until(() => asked.length === 3);
  expect(asked[2]).toBe('Ethereum');
  await e.answer('scan 11155111');
  await until(() => scan('sepolia').txidPaused);
  expect(asked[3]).toBe('Ethereum_Sepolia');
  await e.answer('scan 1');
  await again;
  await svc.close();
});

test('balances: an older TXID answer that comes after a newer one is dropped', async () => {
  const answers: ReturnType<typeof deferred<TxidStatus>>[] = [];
  const e = scanEngine((c) => {
    if (c.type !== 'txidStatus') return undefined;
    const d = deferred<TxidStatus>();
    answers.push(d);
    return d.promise;
  });
  const svc = balancesOn(memorySql([]), { engine: e.engine, networks: networksOf() });
  const opening = svc.openWith(phrase());
  await e.answer('load Ethereum_Sepolia');
  await until(() => e.log.includes('scan 11155111'));
  e.emit({ event: 'txidStall' });
  await e.answer('scan 11155111');
  await opening;
  await until(() => answers.length === 1);
  answers[0]!.resolve({ local: 4177, validated: 9000 });
  await until(() => svc.getState().scans[0]!.txidPaused);

  // Two scans of the paused network: two checks. The newer one says caught up, then the older one says behind.
  void svc.refresh();
  await e.answer('scan 11155111');
  await until(() => answers.length === 2);
  void svc.refresh();
  await e.answer('scan 11155111');
  await until(() => answers.length === 3);
  answers[2]!.resolve({ local: 9000, validated: 9000 });
  await until(() => !svc.getState().scans[0]!.txidPaused);
  answers[1]!.resolve({ local: 4177, validated: 9000 });
  await Bun.sleep(10);
  expect(svc.getState().scans[0]!.txidPaused).toBe(false);
  await svc.close();
});

test('balances: a testnet that shows later joins the queue, and its rows hide with it', async () => {
  const e = scanEngine();
  const nets = networksOf([network('ethereum'), network('sepolia')], { showTestnets: false });
  const svc = balancesOn(memorySql([]), { engine: e.engine, networks: nets });
  const opening = svc.openWith(phrase());
  await e.answer('load Ethereum');
  await e.answer('scan 1');
  await opening;
  expect(statuses(svc)).toEqual(['ethereum:done']);

  nets.patch({ showTestnets: true });
  expect(svc.getState().phase).toBe('syncing');
  expect(statuses(svc)).toEqual(['ethereum:done', 'sepolia:waiting']);
  await e.answer('load Ethereum_Sepolia');
  e.emit(balancesEvent('w', 5n));
  await e.answer('scan 11155111');
  await until(() => svc.getState().phase === 'ready');
  expect(svc.getState().balances.map((b) => b.network)).toEqual(['sepolia']);

  // Hidden: its rows and its scan go, and the engine gets nothing.
  e.log.length = 0;
  nets.patch({ showTestnets: false });
  expect(svc.getState()).toMatchObject({ phase: 'ready', balances: [] });
  expect(statuses(svc)).toEqual(['ethereum:done']);
  // Shown again: its rows, and no new scan.
  nets.patch({ showTestnets: true });
  await Bun.sleep(5);
  expect(svc.getState().balances.map((b) => b.network)).toEqual(['sepolia']);
  expect(statuses(svc)).toEqual(['ethereum:done', 'sepolia:done']);
  expect(e.log).toEqual([]);
});

test('balances: the scans start when the network list opens', async () => {
  const e = scanEngine();
  const nets = networksOf([network('sepolia')], { phase: 'opening' });
  const svc = balancesOn(memorySql([]), { engine: e.engine, networks: nets });
  await svc.openWith(phrase());
  expect(svc.getState()).toMatchObject({ phase: 'syncing', scans: [] });
  expect(e.log).toEqual(['start', 'createWallet']);
  nets.patch({ phase: 'ready' });
  await e.answer('load Ethereum_Sepolia');
  await e.answer('scan 11155111');
  await until(() => svc.getState().phase === 'ready');
  expect(statuses(svc)).toEqual(['sepolia:done']);
});

test('balances: a token that the list does not have shows its address, is learned once, and then shows its symbol', async () => {
  const unknown = '0x00000000000000000000000000000000000000aa';
  const tokens = tokensOf();
  const svc = balancesOn(memorySql([]), {
    engine: fakeEngine((emit, id) => {
      emit(balancesEvent(id, 150n, SEPOLIA_CHAIN, unknown));
      emit(balancesEvent(id, 250n, SEPOLIA_CHAIN, unknown));
    }),
    tokens,
  });
  const seen: string[] = [];
  svc.subscribe(() => seen.push(...svc.getState().balances.map((b) => b.symbol)));
  await svc.openWith(phrase());
  await svc.refresh();
  expect(seen).toContain('0x0000…');
  expect(tokens.learned).toEqual([`11155111:${unknown}`]);
  expect(svc.getState().balances).toMatchObject([{ symbol: 'LRN', builtIn: false, raw: '250', amount: '2.5' }]);
});

test('balances: when the active network has no RAILGUN, the networks with cached balances scan first', async () => {
  const e = scanEngine();
  const anvil: NetworkInfo = { ...network('sepolia'), key: 'custom-31337', chainId: 31337, builtIn: false };
  const openSql = memorySql([]);
  const svc = balancesOn(openSql, { engine: e.engine, networks: networksOf([network('ethereum'), network('polygon'), anvil], { active: anvil }) });
  const words = phrase();
  const db = await openWalletDb(openSql, words);
  await db.run(`INSERT INTO meta (key, value) VALUES ('railgun_wallet_id', 'w')`);
  await db.run(`INSERT INTO private_balances VALUES ('w', 137, 'Spendable', '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359', '4', 0)`);
  const opening = svc.open(db, words);
  await e.answer('load Polygon');
  await e.answer('scan 137');
  await e.answer('load Ethereum');
  await e.answer('scan 1');
  await opening;
  expect(e.log).toEqual(['start', 'loadWallet', 'load Polygon', 'scan 137', 'load Ethereum', 'scan 1']);
  expect(statuses(svc)).toEqual(['ethereum:done', 'polygon:done']);
});

test('balances: a network is done only at the Complete of RAILGUN, with the balances that come after the command', async () => {
  const e = scanEngine();
  const svc = balancesOn(memorySql([]), { engine: e.engine });
  const atDone: string[][] = [];
  svc.subscribe(() => {
    const s = svc.getState();
    if (s.scans[0]?.status === 'done' && !atDone.length) atDone.push(s.balances.map((b) => b.raw));
  });
  const opening = svc.openWith(phrase());
  await e.answer('load Ethereum_Sepolia');
  // The command ends first; the balances and `Complete` come after it, as in RAILGUN.
  await e.answer('scan 11155111', undefined, false);
  await Bun.sleep(5);
  expect(statuses(svc)).toEqual(['sepolia:scanning']);
  e.emit(balancesEvent('w', 5n));
  e.emit({ event: 'merkletreeScan', chain: SEPOLIA_CHAIN, status: 'Complete', progress: 1 });
  await opening;
  expect(atDone).toEqual([['5']]);
  expect(svc.getState().phase).toBe('ready');
});

test('balances: a retry after an error waits for the scan that still runs, so that two never run at once', async () => {
  const e = scanEngine();
  let failing = true;
  const base = memorySql([]);
  const openSql: OpenSql = async (n, k) => {
    const s = await base(n, k);
    return {
      ...s,
      run: async (q, p) => {
        if (failing && /^INSERT INTO private_balances/.test(q)) throw new Error('disk full');
        return s.run(q, p);
      },
    };
  };
  const svc = balancesOn(openSql, { engine: e.engine });
  const words = phrase();
  const db = await openWalletDb(openSql, words);
  const first = svc.open(db, words);
  await e.answer('load Ethereum_Sepolia');
  await until(() => e.log.includes('scan 11155111'));
  // A failed write puts the wallet in error while its scan still runs.
  e.emit(balancesEvent('w', 5n));
  await until(() => svc.getState().phase === 'error');
  const retry = svc.open(db, words);
  await Bun.sleep(20);
  // A second failed write while the retry waits, and a second retry.
  e.emit(balancesEvent('w', 6n));
  await until(() => svc.getState().phase === 'error');
  failing = false;
  const again = svc.open(db, words);
  await Bun.sleep(20);
  expect(e.log.filter((l) => l === 'start')).toHaveLength(1);
  await e.answer('scan 11155111');
  // The second retry goes on only now. The provider is loaded in this engine document already.
  await e.answer('scan 11155111');
  await Promise.all([first, retry, again]);
  expect(e.most()).toBe(1);
  expect(e.log).toEqual(['start', 'createWallet', 'load Ethereum_Sepolia', 'scan 11155111', 'start', 'loadWallet', 'scan 11155111']);
  expect(svc.getState()).toMatchObject({ phase: 'ready', error: null });
});

test('balances: a network list that fails to open puts the private balances in error', async () => {
  const e = scanEngine();
  const nets = networksOf([network('sepolia')], { phase: 'opening' });
  const svc = balancesOn(memorySql([]), { engine: e.engine, networks: nets });
  await svc.openWith(phrase());
  expect(svc.getState().phase).toBe('syncing');
  nets.patch({ phase: 'error', error: 'The network list did not open: disk I/O error' });
  expect(svc.getState()).toMatchObject({ phase: 'error', error: 'The network list did not open: disk I/O error' });

  // A list that failed before the unlock: the same.
  const failed = networksOf([network('sepolia')], { phase: 'error', error: 'The network list did not open: x' });
  const other = balancesOn(memorySql([]), { engine: scanEngine().engine, networks: failed });
  await other.openWith(phrase());
  expect(other.getState()).toMatchObject({ phase: 'error', error: 'The network list did not open: x' });
});

test('balances: a scan longer than the wait for Complete is done at Complete, and a Complete that never comes is the network\'s error', async () => {
  // No Bun.sleep here: it does not move under fake timers. Only promises and the database.
  const listeners = new Set<(e: EngineEvent) => void>();
  const emit = (e: EngineEvent) => listeners.forEach((l) => l(e));
  let release: (() => void) | null = null;
  const engine: Engine = {
    send: async <T>(c: Parameters<Engine['send']>[0]): Promise<T> => {
      if (c.type === 'createWallet') return { id: 'w', railgunAddress: '0zk' } as T;
      if (c.type === 'refreshBalances') await new Promise<void>((r) => (release = r));
      return null as T;
    },
    onEvent: (l) => (listeners.add(l), () => listeners.delete(l)),
    restart: () => {},
  };
  const flush = async () => {
    for (let i = 0; i < 200; i++) await Promise.resolve();
  };
  /** Waits for the scan's command, then answers it. */
  const answerScan = async () => {
    for (let i = 0; i < 50 && !release; i++) await flush();
    expect(release).not.toBeNull();
    release!();
    release = null;
    await flush();
  };
  const openSql = memorySql([]);
  const words = phrase();
  const db = await openWalletDb(openSql, words);
  const svc = balancesOn(openSql, { engine });
  jest.useFakeTimers();
  try {
    const opening = svc.open(db, words);
    for (let i = 0; i < 50 && !release; i++) await flush();
    // The first scan runs for 10 minutes; `Complete` comes just after its command.
    jest.advanceTimersByTime(10 * 60_000);
    await answerScan();
    emit({ event: 'merkletreeScan', chain: SEPOLIA_CHAIN, status: 'Complete', progress: 1 });
    await opening;
    expect(statuses(svc)).toEqual(['sepolia:done']);

    // A `Complete` that never comes: the error of the network, 60 s after the command.
    const again = svc.refresh();
    await answerScan();
    jest.advanceTimersByTime(61_000);
    await again;
    expect(svc.getState().scans).toMatchObject([{ status: 'error', error: 'The scan ended, but its balances did not come.' }]);
    expect(svc.getState().phase).toBe('ready');
  } finally {
    jest.useRealTimers();
  }
});

test('balances: a network is checked at Complete while its command still runs, and the next scan waits for the command', async () => {
  const e = scanEngine();
  const svc = balancesOn(memorySql([]), { engine: e.engine, networks: networksOf([network('ethereum'), network('sepolia')]) });
  const opening = svc.openWith(phrase());
  await e.answer('load Ethereum_Sepolia');
  await until(() => e.log.includes('scan 11155111'));
  // RAILGUN gives the balances and `Complete`, then syncs its transaction IDs before the command ends.
  e.emit({ event: 'merkletreeScan', chain: SEPOLIA_CHAIN, status: 'Updated', progress: 0.97 });
  e.emit(balancesEvent('w', 5n));
  e.emit({ event: 'merkletreeScan', chain: SEPOLIA_CHAIN, status: 'Complete', progress: 0 });
  await until(() => svc.getState().scans[1]?.status === 'done');
  expect(svc.getState().scans[1]).toMatchObject({ network: 'sepolia', progress: 1 });
  const { checkedAt } = svc.getState().scans[1]!;
  expect(svc.getState().balances.map((b) => b.raw)).toEqual(['5']);
  await Bun.sleep(5);
  expect(e.log).not.toContain('load Ethereum');
  await e.answer('scan 11155111', undefined, false);
  await e.answer('load Ethereum');
  await e.answer('scan 1');
  await opening;
  expect(statuses(svc)).toEqual(['ethereum:done', 'sepolia:done']);
  expect(e.most()).toBe(1);
  // The end of the command is no newer read of the balances.
  expect(svc.getState().scans[1]!.checkedAt).toBe(checkedAt);
});

test('balances: the late Complete of a failed scan does not mark the next scan of the network done', async () => {
  const e = scanEngine();
  const { openSql, ctl } = gatedSql();
  const svc = balancesOn(openSql, { engine: e.engine });
  const opening = svc.openWith(phrase());
  await e.answer('load Ethereum_Sepolia');
  await until(() => e.log.includes('scan 11155111'));
  // A balance whose write waits at the gate, then `Complete`, then the command fails.
  e.emit(balancesEvent('w', 5n));
  e.emit({ event: 'merkletreeScan', chain: SEPOLIA_CHAIN, status: 'Complete', progress: 0 });
  await e.answer('scan 11155111', 'RPC down');
  await opening;
  expect(svc.getState().scans).toMatchObject([{ status: 'error', error: 'RPC down' }]);
  // A refresh scans again before the write ends.
  const again = svc.refresh();
  await until(() => svc.getState().scans[0]?.status === 'scanning');
  ctl.release();
  await Bun.sleep(10);
  expect(statuses(svc)).toEqual(['sepolia:scanning']);
  await e.answer('scan 11155111');
  await again;
  expect(statuses(svc)).toEqual(['sepolia:done']);
});

test('balances: loadNetwork loads a provider once in the engine document, shared with the scan, and again after a failure', async () => {
  const e = scanEngine();
  const svc = balancesOn(memorySql([]), { engine: e.engine, networks: networksOf([network('ethereum'), network('sepolia')]) });
  await expect(svc.loadNetwork('sepolia')).rejects.toThrow('The private balance is not open yet.');
  const opening = svc.openWith(phrase());
  await e.answer('load Ethereum_Sepolia');
  await until(() => e.log.includes('scan 11155111'));
  await expect(svc.loadNetwork('arbitrum')).rejects.toThrow('RAILGUN does not run on that network, or it does not show.');
  // A failed load, then a load that works: the queue's scan of Ethereum does not load it again.
  // Not `expect(...).rejects`: it waits for the promise at once, before the answer below.
  const failed = svc.loadNetwork('ethereum').then(() => 'loaded', (err: Error) => err.message);
  await e.answer('load Ethereum', 'RPC down');
  expect(await failed).toBe('RPC down');
  const loading = svc.loadNetwork('ethereum');
  await e.answer('load Ethereum');
  await loading;
  await e.answer('scan 11155111');
  await e.answer('scan 1');
  await opening;
  expect(e.log).toEqual(['start', 'createWallet', 'load Ethereum_Sepolia', 'scan 11155111', 'load Ethereum', 'load Ethereum', 'scan 1']);
  expect(statuses(svc)).toEqual(['ethereum:done', 'sepolia:done']);
});

test('balances: a load that the scan and loadNetwork ask for at once is one command; a lock during a load gives the next document its own load', async () => {
  const e = scanEngine();
  const svc = balancesOn(memorySql([]), { engine: e.engine, networks: networksOf([network('ethereum'), network('sepolia')]) });
  const words = phrase();
  const opening = svc.openWith(words);
  // The queue's load of Sepolia waits; a shield asks for the same network.
  await until(() => e.log.includes('load Ethereum_Sepolia'));
  const shared = svc.loadNetwork('sepolia');
  await Bun.sleep(5);
  expect(e.log.filter((l) => l === 'load Ethereum_Sepolia')).toHaveLength(1);
  await e.answer('load Ethereum_Sepolia');
  await shared;
  await e.answer('scan 11155111');

  // A load of Ethereum waits when the wallet locks: the next unlock loads it again in the new document.
  await until(() => e.log.includes('load Ethereum'));
  const before = svc.loadNetwork('ethereum').then(() => 'loaded', (err: Error) => err.message);
  svc.close();
  await opening;
  expect(await before).toBe('The engine restarts.');
  const again = svc.openWith(words);
  await until(() => e.log.filter((l) => l === 'load Ethereum_Sepolia').length === 2);
  await e.answer('load Ethereum_Sepolia');
  await e.answer('scan 11155111');
  await until(() => e.log.filter((l) => l === 'load Ethereum').length === 2);
  await e.answer('load Ethereum');
  await e.answer('scan 1');
  await again;
  expect(statuses(svc)).toEqual(['ethereum:done', 'sepolia:done']);
});
