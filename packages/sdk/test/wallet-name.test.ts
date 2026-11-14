// `bun test` in packages/sdk: the wallet's name, in the app database.
import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';

import { createWalletName, normalizeWalletName, openAppDb, type OpenSql, type Sql } from '../src';

/** bun:sqlite as the SQL port, one database for each name and key; `fail` makes writes throw. */
const memorySql = (ctl: { fail?: RegExp } = {}): OpenSql => {
  const files = new Map<string, Database>();
  return async (name, key) => {
    if (!files.has(`${name}:${key}`)) files.set(`${name}:${key}`, new Database(':memory:'));
    const db = files.get(`${name}:${key}`)!;
    const sql: Sql = {
      exec: async (s) => void db.exec(s),
      run: async (s, p = []) => {
        if (ctl.fail?.test(s)) throw new Error('disk full');
        db.query(s).run(...(p as never[]));
      },
      all: async (s, p = []) => db.query(s).all(...(p as never[])) as never,
      close: async () => {},
    };
    return sql;
  };
};

const KEY = 'aa'.repeat(32);

test('wallet name: one clean line of at most 24 characters', () => {
  const hidden = String.fromCharCode(0x202e) + String.fromCharCode(0x200b);
  expect(normalizeWalletName(`  Cold\n\tstorage${hidden}   2024  `)).toBe('Cold storage 2024');
  expect(normalizeWalletName('x'.repeat(30))).toBe('x'.repeat(24));
  expect(normalizeWalletName(` ${hidden} `)).toBe('');
});

test('wallet name: kept in the app database; empty removes it; a lock forgets it until the next open; a reset clears it', async () => {
  const ctl: { fail?: RegExp } = {};
  const openSql = memorySql(ctl);
  const name = createWalletName();
  expect(name.getState().name).toBeNull();
  await expect(name.rename('Main')).rejects.toThrow('not open');
  const db = await openAppDb(openSql, KEY);
  await name.open(db);
  expect(name.getState().name).toBeNull();
  await name.rename('  Daily   spending ');
  expect(name.getState().name).toBe('Daily spending');
  // Another service on the same database reads it after a close.
  name.close();
  expect(name.getState().name).toBeNull();
  const again = createWalletName();
  await again.open(await openAppDb(openSql, KEY));
  expect(again.getState().name).toBe('Daily spending');
  // Two renames: the last one wins, in the state and on disk.
  await Promise.all([again.rename('First'), again.rename('Second')]);
  expect(again.getState().name).toBe('Second');
  // A failed write keeps the name.
  ctl.fail = /settings/;
  await expect(again.rename('Third')).rejects.toThrow('disk full');
  expect(again.getState().name).toBe('Second');
  ctl.fail = undefined;
  // Nothing in it: no name.
  await again.rename('   ');
  expect(again.getState().name).toBeNull();
  await again.rename('Back');
  await again.clear();
  const third = createWalletName();
  await third.open(await openAppDb(openSql, KEY));
  expect(third.getState().name).toBeNull();
});
