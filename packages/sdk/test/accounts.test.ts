// `bun test` in packages/sdk: the address book and the session that opens it at each unlock.
import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { Wallet } from 'ethers';

import { createAccounts, createSession, deriveAccount, openWalletDb, type OpenSql, type Sql, type VaultService, type VaultState, type WalletService } from '../src';

const phrase = () => Wallet.createRandom().mnemonic!.phrase;

/** bun:sqlite as the SQL port, one database for each name and key. `fail` makes matching statements throw. */
const memorySql = (ctl: { fail?: RegExp; hold?: Promise<void>; opens: number; closes: number } = { opens: 0, closes: 0 }): OpenSql => {
  const files = new Map<string, Database>();
  return async (name, key) => {
    ctl.opens += 1;
    if (!files.has(`${name}:${key}`)) files.set(`${name}:${key}`, new Database(':memory:'));
    const db = files.get(`${name}:${key}`)!;
    const sql: Sql = {
      exec: async (s) => void db.exec(s),
      run: async (s, p = []) => {
        if (ctl.fail?.test(s)) throw new Error('disk full');
        db.query(s).run(...(p as never[]));
      },
      all: async (s, p = []) => {
        if (/FROM wallets/.test(s)) await ctl.hold;
        return db.query(s).all(...(p as never[])) as never;
      },
      close: async () => void (ctl.closes += 1),
    };
    return sql;
  };
};

const lower = (words: string, i: number) => deriveAccount(words, i).address.toLowerCase();

test('accounts: the first address is index 0, and each new one takes the next index', async () => {
  const words = phrase();
  const accounts = createAccounts();
  await accounts.open(await openWalletDb(memorySql(), words), words);
  expect(accounts.getState()).toMatchObject({ phase: 'ready', accounts: [], next: { index: 0, address: lower(words, 0) } });

  const first = await accounts.create({ label: '  ' });
  expect(first).toMatchObject({ index: 0, address: lower(words, 0), label: 'Account 1', autoShield: false, archived: false });
  const second = await accounts.create({ label: ' Savings ', autoShield: true });
  expect(second).toMatchObject({ index: 1, address: lower(words, 1), label: 'Savings', autoShield: true });
  expect(accounts.getState().accounts.map((a) => a.index)).toEqual([1, 0]);
  expect(accounts.getState().next).toEqual({ index: 2, address: lower(words, 2) });
});

test('accounts: changes stay after a close, and an archived address keeps its index', async () => {
  const words = phrase();
  const openSql = memorySql();
  const accounts = createAccounts();
  await accounts.open(await openWalletDb(openSql, words), words);
  await accounts.create({ label: 'One' });
  await accounts.create({ label: 'Two' });
  await accounts.rename(0, ' First ');
  await accounts.setAutoShield(1, true);
  await accounts.setArchived(0, true);
  accounts.close();
  expect(accounts.getState()).toEqual({ phase: 'locked', accounts: [], next: null, error: null });

  await accounts.open(await openWalletDb(openSql, words), words);
  const [two, one] = accounts.getState().accounts;
  expect(one).toMatchObject({ index: 0, label: 'First', archived: true });
  expect(two).toMatchObject({ index: 1, label: 'Two', autoShield: true, archived: false });
  expect(accounts.getState().next?.index).toBe(2);
  await accounts.setArchived(0, false);
  expect(accounts.getState().accounts[1]!.archived).toBe(false);
});

test('accounts: two creates at once take two indexes', async () => {
  const words = phrase();
  const accounts = createAccounts();
  await accounts.open(await openWalletDb(memorySql(), words), words);
  const made = await Promise.all([accounts.create({ label: 'a' }), accounts.create({ label: 'b' })]);
  expect(made.map((a) => a.index)).toEqual([0, 1]);
});

test('accounts: a failed write changes nothing, and bad calls are refused', async () => {
  const words = phrase();
  const ctl = { opens: 0, closes: 0, fail: undefined as RegExp | undefined };
  const accounts = createAccounts();
  await expect(accounts.create({ label: 'x' })).rejects.toThrow('Unlock the wallet first.');
  await accounts.open(await openWalletDb(memorySql(ctl), words), words);
  await accounts.create({ label: 'x' });
  ctl.fail = /^(INSERT|UPDATE)/;
  const before = accounts.getState();
  await expect(accounts.create({ label: 'y' })).rejects.toThrow('disk full');
  await expect(accounts.rename(0, 'z')).rejects.toThrow('disk full');
  expect(accounts.getState()).toBe(before);
  ctl.fail = undefined;
  await expect(accounts.rename(0, ' ')).rejects.toThrow('Enter a label.');
  await expect(accounts.rename(7, 'z')).rejects.toThrow('not in the book');
  // The queue goes on after a failure.
  expect((await accounts.create({ label: 'y' })).index).toBe(1);
});

test('accounts: a close during the open shows nothing of that open', async () => {
  const words = phrase();
  const hold = Promise.withResolvers<void>();
  const ctl = { opens: 0, closes: 0, hold: hold.promise };
  const db = await openWalletDb(memorySql(ctl), words);
  const accounts = createAccounts();
  const opening = accounts.open(db, words);
  accounts.close();
  hold.resolve();
  await opening;
  expect(accounts.getState().phase).toBe('locked');
  await expect(accounts.create({ label: 'x' })).rejects.toThrow('Unlock the wallet first.');
});

/** A vault that the test unlocks and locks. The session needs only its state and phrase. */
const fakeVault = (words: string) => {
  let state = { status: 'locked' } as VaultState;
  const listeners = new Set<() => void>();
  const to = (status: VaultState['status']) => {
    state = { ...state, status };
    listeners.forEach((l) => l());
  };
  const vault = {
    getState: () => state,
    subscribe: (l: () => void) => (listeners.add(l), () => listeners.delete(l)),
    phrase: () => words,
    takeNew: () => false,
  } as unknown as VaultService;
  return { vault, unlock: () => to('unlocked'), lock: () => to('locked') };
};

/** A service that records its calls. */
const spy = () => {
  const calls: string[] = [];
  const dbs: unknown[] = [];
  const service: WalletService = {
    open: async (db, words) => {
      dbs.push(db);
      calls.push(`open ${words.split(' ').length}`);
    },
    close: () => void calls.push('close'),
  };
  return { service, calls, dbs };
};

test('session: one database for every service at an unlock, and a close for each at a lock', async () => {
  const ctl = { opens: 0, closes: 0 };
  const { vault, unlock, lock } = fakeVault(phrase());
  const a = spy();
  const b = spy();
  const session = createSession({ vault, deleteSql: async () => {}, openSql: memorySql(ctl), services: [a.service, b.service] });
  expect(session.getState().status).toBe('locked');
  unlock();
  await Bun.sleep(5);
  expect(session.getState().status).toBe('open');
  expect(ctl.opens).toBe(1);
  expect(a.dbs[0]).toBe(b.dbs[0]);
  expect(a.calls).toEqual(['open 12']);
  lock();
  expect(a.calls).toEqual(['open 12', 'close']);
  expect(b.calls).toEqual(['open 12', 'close']);
  await Bun.sleep(5);
  expect(ctl.closes).toBe(1);
  expect(session.getState().status).toBe('locked');
});

test('session: a lock during the open closes what it opened, and only the last unlock opens the services', async () => {
  const ctl = { opens: 0, closes: 0 };
  const { vault, unlock, lock } = fakeVault(phrase());
  const a = spy();
  createSession({ vault, deleteSql: async () => {}, openSql: memorySql(ctl), services: [a.service] });
  unlock();
  lock();
  unlock();
  await Bun.sleep(10);
  // The first open did not start: the lock came before its turn.
  expect(ctl.opens).toBe(1);
  expect(ctl.closes).toBe(0);
  expect(a.calls).toEqual(['close', 'open 12']);
});

test('session: a vault that is unlocked already opens at once, and a failed open shows no key', async () => {
  const { vault, unlock } = fakeVault(phrase());
  unlock();
  const failing: OpenSql = async (_, key) => {
    throw new Error(`cannot open with ${key}`);
  };
  const session = createSession({ vault, deleteSql: async () => {}, openSql: failing, services: [] });
  await Bun.sleep(5);
  expect(session.getState().status).toBe('error');
  expect(session.getState().error).toBe('The wallet database did not open: cannot open with …');
});

test('session: a lock from a listener when the session opens keeps every service closed', async () => {
  const words = phrase();
  const { vault, unlock, lock } = fakeVault(words);
  const accounts = createAccounts();
  const a = spy();
  const session = createSession({ vault, deleteSql: async () => {}, openSql: memorySql(), services: [accounts, a.service] });
  session.subscribe(() => {
    if (session.getState().status === 'open') lock();
  });
  unlock();
  await Bun.sleep(10);
  expect(session.getState().status).toBe('locked');
  expect(accounts.getState()).toMatchObject({ phase: 'locked', next: null });
  expect(a.calls).toEqual(['close']);
});

test('session: the database closes after the writes that a service accepted before the lock', async () => {
  const ctl = { opens: 0, closes: 0 };
  const { vault, unlock, lock } = fakeVault(phrase());
  const drain = Promise.withResolvers<void>();
  const service: WalletService = { open: async () => {}, close: () => drain.promise };
  createSession({ vault, deleteSql: async () => {}, openSql: memorySql(ctl), services: [service] });
  unlock();
  await Bun.sleep(5);
  lock();
  unlock();
  await Bun.sleep(5);
  // The close waits for the writes, and the next open waits for the close.
  expect(ctl.closes).toBe(0);
  expect(ctl.opens).toBe(1);
  drain.resolve();
  await Bun.sleep(5);
  expect(ctl.closes).toBe(1);
  expect(ctl.opens).toBe(2);
});

test('session: a service whose close fails does not cut short the writes of another', async () => {
  const ctl = { opens: 0, closes: 0 };
  const { vault, unlock, lock } = fakeVault(phrase());
  const drain = Promise.withResolvers<void>();
  const broken: WalletService = {
    open: async () => {},
    close: () => {
      throw new Error('broken');
    },
  };
  const rejecting: WalletService = { open: async () => {}, close: () => Promise.reject(new Error('rejected')) };
  const writer: WalletService = { open: async () => {}, close: () => drain.promise };
  const a = spy();
  createSession({ vault, deleteSql: async () => {}, openSql: memorySql(ctl), services: [broken, rejecting, writer, a.service] });
  unlock();
  await Bun.sleep(5);
  lock();
  // The last service closed too.
  expect(a.calls).toEqual(['open 12', 'close']);
  await Bun.sleep(5);
  expect(ctl.closes).toBe(0);
  drain.resolve();
  await Bun.sleep(5);
  expect(ctl.closes).toBe(1);
});
