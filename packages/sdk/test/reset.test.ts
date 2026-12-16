// `bun test` in packages/sdk: a wallet reset deletes the databases and the engine's store, then the vault.
import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { Wallet } from 'ethers';

import { BUILT_IN_NETWORKS, appDbKeyFromPhrase, createBalances, createSession, openWalletDb, type DeleteSql, type Engine, type EngineEvent, type OpenSql, type Sql, type VaultService, type VaultState, type WalletService } from '../src';

const phrase = () => Wallet.createRandom().mnemonic!.phrase;

/** One log for every step, so that the test can check the order. */
const harness = (failDelete?: string) => {
  const log: string[] = [];
  const files = new Map<string, Database>();
  const openSql: OpenSql = async (name, key) => {
    log.push(`open ${name}`);
    if (!files.has(`${name}:${key}`)) files.set(`${name}:${key}`, new Database(':memory:'));
    const db = files.get(`${name}:${key}`)!;
    const sql: Sql = {
      exec: async (s) => void db.exec(s),
      run: async (s, p = []) => void db.query(s).run(...(p as never[])),
      all: async (s, p = []) => db.query(s).all(...(p as never[])) as never,
      close: async () => void log.push(`close ${name}`),
    };
    return sql;
  };
  const deleteSql: DeleteSql = async (name) => {
    if (name === failDelete) throw new Error(`cannot delete ${name}`);
    log.push(`delete ${name}`);
  };
  let state = { status: 'locked' } as VaultState;
  const listeners = new Set<() => void>();
  const to = (status: VaultState['status']) => {
    state = { ...state, status };
    listeners.forEach((l) => l());
  };
  const words = phrase();
  const vault = {
    getState: () => state,
    subscribe: (l: () => void) => (listeners.add(l), () => listeners.delete(l)),
    phrase: () => words,
    takeNew: () => false,
    lock: () => {
      log.push('lock');
      if (state.status === 'unlocked') to('locked');
    },
    destroy: async () => {
      log.push('destroy');
      to('none');
    },
  } as unknown as VaultService;
  const service: WalletService = {
    open: async () => void log.push('service open'),
    close: () => void log.push('service close'),
    reset: async () => void log.push('service reset'),
  };
  return { log, openSql, deleteSql, vault, service, unlock: () => to('unlocked'), state: () => state };
};

test('reset: the services close, then the engine store, the databases and the vault go, in that order', async () => {
  const h = harness();
  const session = createSession({ vault: h.vault, openSql: h.openSql, deleteSql: h.deleteSql, services: [h.service], app: { key: appDbKeyFromPhrase, services: [] } });
  h.unlock();
  await Bun.sleep(10);
  h.log.length = 0;
  await session.reset();
  expect(h.log).toEqual(['lock', 'service close', 'close wallet', 'close app', 'service reset', 'delete wallet', 'delete app', 'destroy']);
  expect(h.state().status).toBe('none');
});

test('reset: it works while locked, and a host that opens the app database itself keeps it', async () => {
  const h = harness();
  const session = createSession({ vault: h.vault, openSql: h.openSql, deleteSql: h.deleteSql, services: [h.service] });
  await session.reset();
  expect(h.log).toEqual(['lock', 'service reset', 'delete wallet', 'destroy']);
});

test('reset: a failed delete keeps the vault, and the reset can run again', async () => {
  const h = harness('wallet');
  const session = createSession({ vault: h.vault, openSql: h.openSql, deleteSql: h.deleteSql, services: [h.service] });
  await expect(session.reset()).rejects.toThrow('cannot delete wallet');
  expect(h.log).not.toContain('destroy');
  const again = harness();
  const next = createSession({ vault: again.vault, openSql: again.openSql, deleteSql: again.deleteSql, services: [again.service] });
  await next.reset();
  expect(again.log.at(-1)).toBe('destroy');
});

test('reset: an unlock that comes during the reset opens nothing', async () => {
  const h = harness();
  const session = createSession({ vault: h.vault, openSql: h.openSql, deleteSql: h.deleteSql, services: [h.service] });
  const done = session.reset();
  h.unlock();
  await done;
  await Bun.sleep(10);
  expect(h.log).not.toContain('open wallet');
  expect(h.log).not.toContain('service open');
});

test('balances: a reset sends the engine its reset, and a fatal error before it no longer holds', async () => {
  const sent: string[] = [];
  const listeners = new Set<(e: EngineEvent) => void>();
  const engine: Engine = {
    send: async <T>(c: Parameters<Engine['send']>[0]): Promise<T> => {
      sent.push(c.type);
      if (c.type === 'createWallet') return { id: 'w', railgunAddress: '0zk' } as T;
      if (c.type === 'refreshBalances') listeners.forEach((l) => l({ event: 'merkletreeScan', chain: c.chain, status: 'Complete', progress: 1 }));
      return null as T;
    },
    onEvent: (l) => (listeners.add(l), () => listeners.delete(l)),
    restart: () => void sent.push('restart'),
  };
  const sepolia = BUILT_IN_NETWORKS.find((n) => n.key === 'sepolia')!;
  const balances = createBalances({
    engine,
    networks: { getState: () => ({ phase: 'ready', networks: [sepolia], active: sepolia, showTestnets: true, error: null }), subscribe: () => () => {} },
    tokens: { getState: () => ({ phase: 'ready', tokens: [], error: null }), subscribe: () => () => {}, learn: () => Promise.reject(new Error('no token')) },
  });
  listeners.forEach((l) => l({ event: 'fatal', message: 'The engine store failed.' }));
  await balances.reset();
  expect(sent).toEqual(['reset', 'restart']);
  const words = phrase();
  const files = new Map<string, Database>();
  const openSql: OpenSql = async (name) => {
    files.set(name, files.get(name) ?? new Database(':memory:'));
    const db = files.get(name)!;
    return {
      exec: async (s) => void db.exec(s),
      run: async (s, p = []) => void db.query(s).run(...(p as never[])),
      all: async (s, p = []) => db.query(s).all(...(p as never[])) as never,
      close: async () => {},
    };
  };
  await balances.open(await openWalletDb(openSql, words), words);
  expect(balances.getState()).toMatchObject({ phase: 'ready', error: null });
});

test('reset: a connection whose close failed is closed again before the delete, in the same session', async () => {
  const h = harness();
  let failClose = 1;
  let open = false;
  const openSql: OpenSql = async (name, key) => {
    const sql = await h.openSql(name, key);
    if (name === 'wallet') open = true;
    return {
      ...sql,
      close: async () => {
        if (name === 'wallet' && failClose-- > 0) throw new Error('close failed');
        if (name === 'wallet') open = false;
        return sql.close();
      },
    };
  };
  // As expo-sqlite does: no delete of an open file.
  const deleteSql: DeleteSql = async (name) => {
    if (name === 'wallet' && open) throw new Error('the database is open');
    return h.deleteSql(name);
  };
  const session = createSession({ vault: h.vault, openSql, deleteSql, services: [] });
  h.unlock();
  await Bun.sleep(10);
  await session.reset();
  expect(open).toBe(false);
  expect(h.log.at(-1)).toBe('destroy');
});

test('reset: a connection from a failed open that did not close is closed again before the delete', async () => {
  const h = harness();
  let failClose = 1;
  let open = false;
  const openSql: OpenSql = async (name, key) => {
    const sql = await h.openSql(name, key);
    if (name === 'wallet') open = true;
    return {
      ...sql,
      // The migration fails, so the open fails part way.
      exec: async (s) => {
        if (name === 'wallet' && /^PRAGMA foreign_keys/.test(s)) throw new Error('disk I/O error');
        return sql.exec(s);
      },
      close: async () => {
        if (name === 'wallet' && failClose-- > 0) throw new Error('close failed');
        if (name === 'wallet') open = false;
        return sql.close();
      },
    };
  };
  const deleteSql: DeleteSql = async (name) => {
    if (name === 'wallet' && open) throw new Error('the database is open');
    return h.deleteSql(name);
  };
  const session = createSession({ vault: h.vault, openSql, deleteSql, services: [] });
  h.unlock();
  await Bun.sleep(10);
  expect(session.getState()).toMatchObject({ status: 'error', error: 'The wallet database did not open: disk I/O error' });
  expect(open).toBe(true);
  await session.reset();
  expect(open).toBe(false);
  expect(h.log.at(-1)).toBe('destroy');
});
