// `bun test` in packages/engine. The SQL store through RAILGUN's own `Database` class (levelup and
// encoding-down on top), with bun:sqlite as the SQL port.
import { Database as SQLite } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { Database } from '@railgun-community/engine';
import type { Sql } from '@ender/sdk';

import { SqlStore, installSqlFastPaths, keyBytes, keyText } from '../src/sql-store';

installSqlFastPaths(Database as never);

const memorySql = (): Sql => {
  const db = new SQLite(':memory:');
  return {
    exec: async (s) => {
      db.exec(s);
    },
    run: async (s, p = []) => {
      db.query(s).run(...(p as never[]));
    },
    all: async (s, p = []) => db.query(s).all(...(p as never[])) as never,
    close: async () => db.close(),
  };
};

const collect = <T>(stream: NodeJS.EventEmitter): Promise<T[]> =>
  new Promise((resolve, reject) => {
    const out: T[] = [];
    stream.on('data', (d: T) => out.push(d)).on('end', () => resolve(out)).on('error', reject);
  });

const h = (n: number) => n.toString(16);

test('get, put and del with the encodings that the engine uses', async () => {
  const db = new Database(new SqlStore(memorySql()));
  await db.put(['aa', '01'], 'deadbeef');
  await db.put(['aa', '02'], { a: 1, b: 'x' }, 'json');
  await db.put(['aa', '03'], '12345', 'utf8');
  expect(await db.get(['aa', '01'])).toBe('deadbeef');
  expect(await db.get(['aa', '02'], 'json')).toEqual({ a: 1, b: 'x' });
  expect(await db.get(['aa', '03'], 'utf8')).toBe('12345');
  await db.put(['aa', '01'], 'cafe');
  expect(await db.get(['aa', '01'])).toBe('cafe');
  await db.del(['aa', '01']);
  await expect(db.get(['aa', '01'])).rejects.toThrow(/not ?found/i);
});

test('a batch applies in order, in one transaction', async () => {
  const db = new Database(new SqlStore(memorySql()));
  const key = (n: number) => Database.pathToKey(['bb', h(n)]);
  await db.batch([
    { type: 'put', key: key(1), value: '01' },
    { type: 'put', key: key(2), value: '02' },
    { type: 'del', key: key(1) },
    { type: 'put', key: key(1), value: '03' },
  ]);
  expect(await db.get(['bb', h(1)])).toBe('03');
  expect(await db.get(['bb', h(2)])).toBe('02');
});

test('a batch that fails part way leaves nothing behind', async () => {
  const sql = memorySql();
  let failDeletes = false;
  const db = new Database(
    new SqlStore({
      ...sql,
      run: async (s, p) => {
        if (failDeletes && s.startsWith('DELETE')) throw new Error('disk full');
        return sql.run(s, p);
      },
    }),
  );
  const key = (n: number) => Database.pathToKey(['bf', h(n)]);
  await db.put(['bf', h(1)], '01');
  failDeletes = true;
  // The INSERT runs, then the DELETE fails: the INSERT must roll back.
  await expect(db.batch([{ type: 'put', key: key(9), value: '09' }, { type: 'del', key: key(1) }])).rejects.toThrow();
  failDeletes = false;
  await expect(db.get(['bf', h(9)])).rejects.toThrow(/not ?found/i);
  expect(await db.get(['bf', h(1)])).toBe('01');
  // The store still takes writes after a failed batch.
  await db.put(['bf', h(2)], '02');
  expect(await db.get(['bf', h(2)])).toBe('02');
});

test('ranges, namespaces, counts and clears across many pages', async () => {
  const db = new Database(new SqlStore(memorySql()));
  const n = 4567; // more than two iterator pages
  const ops = Array.from({ length: n }, (_, i) => ({ type: 'put' as const, key: Database.pathToKey(['cc', h(i)]), value: h(i).padStart(4, '0') }));
  await db.batch([...ops, { type: 'put', key: Database.pathToKey(['cd', '01']), value: 'ff' }]);

  // The iterator: paths with keys from 0x10 to 0x1009 sort as strings, so compare with a sort.
  const want = Array.from({ length: n }, (_, i) => Database.pathToKey(['cc', h(i)])).sort();
  const lo = Database.pathToKey(['cc', h(10)]);
  const hi = want[want.indexOf(lo) + 4000 - 1]!;
  const values = await collect<string>(db.streamRange(lo.split(':'), hi.split(':')));
  expect(values).toHaveLength(4000);

  // The fast paths and the iterator agree.
  const keys = await db.getNamespaceKeys(['cc']);
  expect(keys).toEqual(want);
  const level = (db as unknown as { level: { createReadStream(o: object): NodeJS.EventEmitter } }).level;
  const prefix = Database.pathToKey(['cc']);
  const streamed = await collect<string>(level.createReadStream({ gte: prefix, lte: `${prefix}~`, keys: true, values: false }));
  expect(streamed).toEqual(want);
  expect(await db.countNamespace(['cc'])).toBe(n);

  await db.clearNamespace(['cc']);
  expect(await db.countNamespace(['cc'])).toBe(0);
  expect(await db.get(['cd', '01'])).toBe('ff');
});

test('reverse and limited iteration through levelup', async () => {
  const db = new Database(new SqlStore(memorySql()));
  await db.batch(Array.from({ length: 5 }, (_, i) => ({ type: 'put' as const, key: Database.pathToKey(['dd', h(i)]), value: h(i) })));
  const level = (db as unknown as { level: { createReadStream(o: object): NodeJS.EventEmitter } }).level;
  const prefix = Database.pathToKey(['dd']);
  const rows = await collect<{ key: string }>(level.createReadStream({ gte: prefix, lte: `${prefix}~`, reverse: true, limit: 2 }));
  expect(rows.map((r) => r.key)).toEqual([Database.pathToKey(['dd', h(4)]), Database.pathToKey(['dd', h(3)])]);
});

test('group commit: writes reach the file at the commit, all at once', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'ender-store-'));
  const file = join(dir, 'store.db');
  const a = new SQLite(file);
  const sql: Sql = {
    exec: async (s) => {
      a.exec(s);
    },
    run: async (s, p = []) => {
      a.query(s).run(...(p as never[]));
    },
    all: async (s, p = []) => a.query(s).all(...(p as never[])) as never,
    close: async () => a.close(),
  };
  const store = new SqlStore(sql);
  const db = new Database(store);
  await db.put(['ee', '01'], 'aa');
  await db.batch([{ type: 'put', key: Database.pathToKey(['ee', '02']), value: 'bb' }]);
  // Same connection: the writes are visible at once.
  expect(await db.get(['ee', '02'])).toBe('bb');
  // Another connection: nothing until the commit.
  const b = new SQLite(file, { readonly: true });
  const count = () => (b.query('SELECT count(*) AS n FROM engine_kv2').get() as { n: number }).n;
  expect(count()).toBe(0);
  await store.commit();
  expect(count()).toBe(2);
  b.close();
  a.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A file database with a second, read-only connection: it sees only what was committed. */
const fileStore = async (fail: { commit?: boolean; deletes?: boolean; rollback?: boolean; slowInserts?: boolean }) => {
  const { mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const file = join(mkdtempSync(join(tmpdir(), 'ender-store-')), 'store.db');
  const a = new SQLite(file);
  const sql: Sql = {
    exec: async (s) => {
      if (fail.commit && s === 'COMMIT') throw new Error('disk I/O error');
      if (fail.rollback && s.startsWith('ROLLBACK TO')) throw new Error('rollback failed');
      a.exec(s);
    },
    run: async (s, p = []) => {
      if (fail.deletes && s.startsWith('DELETE')) throw new Error('disk full');
      if (fail.slowInserts && s.startsWith('INSERT')) await new Promise((r) => setTimeout(r, 20));
      a.query(s).run(...(p as never[]));
    },
    all: async (s, p = []) => a.query(s).all(...(p as never[])) as never,
    close: async () => a.close(),
  };
  const failures: Error[] = [];
  const store = new SqlStore(sql, { onFailure: (e) => failures.push(e) });
  const db = new Database(store);
  await db.put(['ff', '00'], '00'); // opens the store and creates the table
  await store.commit();
  const b = new SQLite(file, { readonly: true });
  const committed = () => (b.query('SELECT count(*) AS n FROM engine_kv2').get() as { n: number }).n;
  return { store, db, committed, failures };
};

test('a failed COMMIT stops the store: later calls fail, and nothing more is committed', async () => {
  const fail = { commit: false };
  const { store, db, committed, failures } = await fileStore(fail);
  await db.put(['ff', '01'], '01');
  fail.commit = true;
  await expect(store.commit()).rejects.toThrow(/stopped/);
  fail.commit = false;
  await expect(db.put(['ff', '02'], '02')).rejects.toThrow();
  await expect(db.get(['ff', '00'])).rejects.toThrow(/stopped/);
  await expect(store.commit()).rejects.toThrow(/stopped/);
  expect(committed()).toBe(1);
  expect(failures).toHaveLength(1);
});

test('a failed savepoint rollback stops the store, and the rejected batch never commits', async () => {
  const fail = { deletes: false, rollback: false };
  const { store, db, committed } = await fileStore(fail);
  fail.deletes = true;
  fail.rollback = true;
  const key = (n: number) => Database.pathToKey(['ff', h(n)]);
  await expect(db.batch([{ type: 'put', key: key(9), value: '09' }, { type: 'del', key: key(0) }])).rejects.toThrow();
  fail.deletes = false;
  fail.rollback = false;
  await expect(db.put(['ff', '03'], '03')).rejects.toThrow();
  await expect(store.commit()).rejects.toThrow(/stopped/);
  expect(committed()).toBe(1);
});

test('a read during a large batch sees all of it or none of it', async () => {
  const { db } = await fileStore({ slowInserts: true });
  const key = (n: number) => Database.pathToKey(['fg', h(n).padStart(4, '0')]);
  // 250 puts: two INSERT statements, with time between them.
  const batch = db.batch(Array.from({ length: 250 }, (_, i) => ({ type: 'put' as const, key: key(i), value: 'aa' })));
  // Between the two INSERTs: each takes 20 ms.
  await new Promise((r) => setTimeout(r, 30));
  const found = (n: number) => db.get(['fg', h(n).padStart(4, '0')]).then(() => true, () => false);
  const [first, last] = await Promise.all([found(0), found(249)]);
  await batch;
  expect(first).toBe(last);
});

test('a write that SQLite rolls back on its own (SQLITE_FULL) stops the store', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const file = join(mkdtempSync(join(tmpdir(), 'ender-store-')), 'store.db');
  const a = new SQLite(file);
  const sql: Sql = {
    exec: async (s) => {
      a.exec(s);
    },
    run: async (s, p = []) => {
      a.query(s).run(...(p as never[]));
    },
    all: async (s, p = []) => a.query(s).all(...(p as never[])) as never,
    close: async () => a.close(),
  };
  const failures: Error[] = [];
  const store = new SqlStore(sql, { onFailure: (e) => failures.push(e) });
  const db = new Database(store);
  await db.put(['ff', '00'], '00');
  await store.commit();
  // Room for a few more pages only: a large value fills the file, and SQLite rolls back the
  // whole open transaction by itself.
  const pages = (a.query('PRAGMA page_count').get() as { page_count: number }).page_count;
  a.exec(`PRAGMA max_page_count = ${pages + 2}`);
  await db.put(['ff', '01'], '01');
  await expect(db.put(['ff', '02'], 'ab'.repeat(100_000))).rejects.toThrow();
  // Before the fix, this put succeeded and committed alone, and '01' was gone without an error.
  // RAILGUN's Database wraps the error as "Failed to put value in database"; the store's is the cause.
  const third = await db.put(['ff', '03'], '03').then(() => null, (e: Error) => e);
  expect(String((third?.cause as Error | undefined)?.message)).toMatch(/stopped/);
  expect(failures).toHaveLength(1);
  const b = new SQLite(file, { readonly: true });
  expect((b.query('SELECT count(*) AS n FROM engine_kv2').get() as { n: number }).n).toBe(1);
});

test('a failed read stops the store too', async () => {
  const sql = memorySql();
  let failReads = false;
  const failures: Error[] = [];
  const store = new SqlStore(
    {
      ...sql,
      all: async (s, p) => {
        if (failReads) throw new Error('disk I/O error');
        return sql.all(s, p);
      },
    },
    { onFailure: (e) => failures.push(e) },
  );
  const db = new Database(store);
  await db.put(['fh', '01'], '01');
  failReads = true;
  await expect(db.get(['fh', '01'])).rejects.toThrow();
  failReads = false;
  // SQLite may have rolled the open transaction back on its own: no write may follow.
  const next = await db.put(['fh', '02'], '02').then(() => null, (e: Error) => e);
  expect(String((next?.cause as Error | undefined)?.message)).toMatch(/stopped/);
  expect(failures).toHaveLength(1);
});

test('the store keeps temporary files in memory: the cipher does not encrypt them', async () => {
  const sql = memorySql();
  const db = new Database(new SqlStore(sql));
  await db.put(['fi', '01'], '01');
  expect(Number((await sql.all<{ temp_store: number }>('PRAGMA temp_store'))[0]!.temp_store)).toBe(2);
});

test('short keys keep the text of a path, its order and its prefix ranges', () => {
  const parts = ['0', '1', 'ff', '100', 'abcdef', 'f'.repeat(64)];
  const paths = parts.flatMap((a) => [Database.pathToKey([a]), ...parts.map((b) => Database.pathToKey([a, b]))]);
  for (const p of [...paths, 'not a path']) expect(keyText(keyBytes(p))).toBe(p);
  const compare = (a: string, b: string) => Buffer.compare(keyBytes(a), keyBytes(b));
  expect([...paths].sort(compare)).toEqual([...paths].sort());
  // `path` to `path~` is the path and all below it, and nothing else.
  for (const p of paths) {
    const inside = paths.filter((q) => compare(q, p) >= 0 && compare(q, `${p}~`) <= 0);
    expect(inside.sort()).toEqual(paths.filter((q) => q === p || q.startsWith(`${p}:`)).sort());
  }
});
