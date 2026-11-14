// `bun test` in packages/sdk: the wallet's name, in the app database.
import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';

import { createWalletName, normalizeWalletName, openAppDb, type OpenSql, type Sql } from '../src';

/** bun:sqlite as the SQL port, one database for each name and key; `fail` makes writes throw. */
const memorySql = (ctl: { fail?: RegExp; slow?: () => Promise<void> } = {}): OpenSql => {
  const files = new Map<string, Database>();
  return async (name, key) => {
    if (!files.has(`${name}:${key}`)) files.set(`${name}:${key}`, new Database(':memory:'));
    const db = files.get(`${name}:${key}`)!;
    const sql: Sql = {
      exec: async (s) => void db.exec(s),
      run: async (s, p = []) => {
        if (ctl.slow) await ctl.slow();
        if (ctl.fail?.test(s)) throw new Error('disk full');
        db.query(s).run(...(p as never[]));
      },
      all: async (s, p = []) => {
        if (ctl.slow && /settings/.test(s)) await ctl.slow();
        return db.query(s).all(...(p as never[])) as never;
      },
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

test('wallet name: a character outside the BMP is not cut in half; a name of hidden characters only is no name', () => {
  const emoji = String.fromCodePoint(0x1f600);
  const cut = normalizeWalletName(`${'a'.repeat(23)}${emoji}x`);
  expect(cut).toBe(`${'a'.repeat(23)}${emoji}`);
  expect(Array.from(cut).length).toBe(24);
  // Hidden only: U+061C (Arabic letter mark), U+200F, U+2066, U+00AD, U+3164 (a Hangul filler), U+FEFF.
  for (const code of [0x061c, 0x200f, 0x2066, 0x00ad, 0x3164, 0xfeff]) expect(normalizeWalletName(String.fromCharCode(code))).toBe('');
});

test('wallet name: a close drops an open that has not ended, and waits for the writes that it accepted', async () => {
  // Reads and writes that wait until the test lets them go.
  const waiting: Array<() => void> = [];
  /** Lets every waiting read and write go, as they come, until `p` ends. */
  const settle = async (p: Promise<unknown>) => {
    let done = false;
    void p.finally(() => (done = true)).catch(() => {});
    for (let i = 0; i < 200 && !done; i++) {
      while (waiting.length) waiting.shift()!();
      await Bun.sleep(5);
    }
    return p;
  };
  const ctl: { slow?: () => Promise<void> } = {};
  const openSql = memorySql(ctl);
  const db = await openAppDb(openSql, KEY);
  const seed = createWalletName();
  await seed.open(db);
  await seed.rename('Stored');
  ctl.slow = () => new Promise<void>((r) => waiting.push(r));
  // An open, then a close before its read ends: no name after the close.
  const name = createWalletName();
  const opening = name.open(db);
  name.close();
  await settle(opening);
  expect(name.getState().name).toBeNull();
  // Two renames, then a close while the first write waits: both are written, and the close ends after them.
  ctl.slow = undefined;
  await name.open(db);
  ctl.slow = () => new Promise<void>((r) => waiting.push(r));
  const first = name.rename('One');
  const second = name.rename('Two');
  let closed = false;
  const closing = Promise.resolve(name.close()).then(() => (closed = true));
  await Bun.sleep(10);
  expect(closed).toBe(false);
  await settle(Promise.all([first, second, closing]));
  // Not shown after the close; on disk, the last.
  expect(name.getState().name).toBeNull();
  ctl.slow = undefined;
  const after = createWalletName();
  await after.open(db);
  expect(after.getState().name).toBe('Two');
});

