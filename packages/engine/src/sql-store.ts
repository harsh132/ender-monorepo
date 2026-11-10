/**
 * The RAILGUN engine's store on an encrypted SQLite database: an `abstract-leveldown` back end
 * over the SDK's `Sql` port, in one key-value table.
 *
 * Why: on `level-js` (IndexedDB) the engine writes the wallet's decrypted commitments as plain
 * MessagePack, and its keys name the tree positions that are the wallet's. Here the keys and the
 * values are both in the encrypted file.
 *
 * Keys and values are stored as bytes; BLOB order is memcmp order, which is LevelDB's order. The
 * engine's keys are ASCII paths (`Database.pathToKey`), and its range reads are prefix ranges.
 */
import { AbstractIterator, AbstractLevelDOWN } from 'abstract-leveldown';
import { Buffer } from 'buffer';
import type { Sql, SqlValue } from '@ender/sdk';

const TABLE = 'engine_kv';
/** Rows per read while an iterator walks a range. Each page is one message to the worker. */
const PAGE = 2000;
/** Rows per INSERT in a batch: two parameters each, well under SQLite's parameter limit. */
const INSERT_ROWS = 200;

type Callback<T = void> = (err?: Error | null, value?: T) => void;
type Range = { gt?: unknown; gte?: unknown; lt?: unknown; lte?: unknown };
type IteratorOptions = Range & {
  reverse: boolean;
  keys: boolean;
  values: boolean;
  limit: number;
  keyAsBuffer: boolean;
  valueAsBuffer: boolean;
};
type BatchOp = { type: 'put'; key: unknown; value: unknown } | { type: 'del'; key: unknown };

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const toBytes = (v: unknown): Uint8Array =>
  v instanceof Uint8Array ? v : encoder.encode(typeof v === 'string' ? v : String(v));
const fromBytes = (b: Uint8Array, asBuffer: boolean): Buffer | string =>
  asBuffer ? Buffer.from(b.buffer, b.byteOffset, b.byteLength) : decoder.decode(b);

/** SQL conditions for a level range. Nullish bounds are open. */
const rangeWhere = (o: Range, params: SqlValue[]): string[] => {
  const parts: string[] = [];
  if (o.gt != null) parts.push('k > ?'), params.push(toBytes(o.gt));
  else if (o.gte != null) parts.push('k >= ?'), params.push(toBytes(o.gte));
  if (o.lt != null) parts.push('k < ?'), params.push(toBytes(o.lt));
  else if (o.lte != null) parts.push('k <= ?'), params.push(toBytes(o.lte));
  return parts;
};
const whereClause = (parts: string[]): string => (parts.length ? `WHERE ${parts.join(' AND ')}` : '');

class SqlIterator extends AbstractIterator<unknown, unknown> {
  private rows: { k: Uint8Array; v?: Uint8Array }[] = [];
  private index = 0;
  private last: Uint8Array | null = null;
  private exhausted = false;
  private count = 0;

  constructor(
    private readonly store: SqlStore,
    private readonly o: IteratorOptions,
  ) {
    super(store);
  }

  private async page(): Promise<void> {
    const params: SqlValue[] = [];
    const parts = rangeWhere(this.o, params);
    if (this.last) parts.push(this.o.reverse ? 'k < ?' : 'k > ?'), params.push(this.last);
    const want = this.o.limit >= 0 ? Math.min(PAGE, this.o.limit - this.count) : PAGE;
    this.rows = await this.store.read(
      `SELECT k${this.o.values ? ', v' : ''} FROM ${TABLE} ${whereClause(parts)} ORDER BY k ${this.o.reverse ? 'DESC' : 'ASC'} LIMIT ${want}`,
      params,
    );
    this.index = 0;
    if (this.rows.length < want) this.exhausted = true;
  }

  _next(callback: (err?: Error | null, key?: unknown, value?: unknown) => void): void {
    const step = async () => {
      if (this.o.limit >= 0 && this.count >= this.o.limit) return null;
      if (this.index >= this.rows.length) {
        if (this.exhausted) return null;
        await this.page();
        if (this.rows.length === 0) return null;
      }
      const row = this.rows[this.index++]!;
      this.last = row.k;
      this.count += 1;
      return row;
    };
    step().then(
      (row) => {
        if (!row) return callback();
        callback(
          null,
          this.o.keys ? fromBytes(row.k, this.o.keyAsBuffer) : undefined,
          this.o.values && row.v ? fromBytes(row.v, this.o.valueAsBuffer) : undefined,
        );
      },
      (err: Error) => callback(err),
    );
  }

  _end(callback: Callback): void {
    this.rows = [];
    callback();
  }
}

/**
 * Group commit: writes join one open transaction, which commits at most this long after its
 * first write. The engine writes thousands of small batches during a scan; one transaction for
 * each of them journals, encrypts and writes the same tree pages again and again (measured: a
 * first open of 96 s against 39 to 46 s on IndexedDB).
 *
 * The cost: a crash loses at most this much of the engine's latest writes. The file stays at a
 * batch boundary, and the engine keeps its scan position in the same file, so it scans that part
 * again. Nothing that exists only here is lost: this store holds what the chain can give again.
 */
const COMMIT_MS = 1000;

export class SqlStore extends AbstractLevelDOWN<unknown, unknown> {
  // Every statement goes through one queue, reads too. A batch is several messages to the worker:
  // another write in between would join its savepoint, and a read in between would see half of
  // it (one connection, so a savepoint hides nothing from reads).
  private tail: Promise<unknown> = Promise.resolve();
  private inTransaction = false;
  private commitTimer: ReturnType<typeof setTimeout> | null = null;
  /** Set when a COMMIT or a rollback fails: the open transaction is then in an unknown state. */
  private failure: Error | null = null;

  constructor(
    private readonly sql: Sql,
    private readonly options: { onFailure?: (err: Error) => void } = {},
  ) {
    // abstract-leveldown 7 takes a manifest; @types/abstract-leveldown still types the old location string.
    super({ bufferKeys: true, snapshots: false, permanence: true, clear: true, status: true } as unknown as string);
  }

  private serial<T>(body: () => Promise<T>): Promise<T> {
    const run = this.tail.then(() => {
      if (this.failure) throw this.failure;
      return body();
    });
    this.tail = run.catch(() => {});
    return run;
  }

  /**
   * Stops the store. Nothing of the open transaction may reach the file, and nothing later may
   * join it, so every later call fails with this error. The file keeps its last commit; the next
   * session opens it from there, and the engine scans again from its last committed position.
   */
  private stop(cause: unknown): Error {
    if (this.commitTimer) clearTimeout(this.commitTimer);
    this.commitTimer = null;
    if (!this.failure) {
      this.failure = new Error('The engine store failed, and it is stopped for this session.', { cause });
      this.options.onFailure?.(this.failure);
    }
    return this.failure;
  }

  /** A read, in order with the writes. */
  read<T>(sql: string, params: SqlValue[]): Promise<T[]> {
    return this.serial(async () => {
      try {
        return await this.sql.all<T>(sql, params);
      } catch (e) {
        // A read that fails with an I/O error can also make SQLite roll back the open transaction
        // by itself (vdbeaux.c, sqlite3VdbeHalt). A missing key is no error here: it is no row.
        throw this.stop(e);
      }
    });
  }

  /** Runs a write inside the open transaction, and opens one if there is none. */
  private write(body: () => Promise<void>, callback: Callback): void {
    this.serial(async () => {
      if (!this.inTransaction) {
        await this.sql.exec('BEGIN');
        this.inTransaction = true;
        // A failed commit stops the store, and the next call reports it.
        this.commitTimer = setTimeout(() => void this.commit().catch(() => {}), COMMIT_MS);
      }
      await body();
    }).then(() => callback(), (err: Error) => callback(err));
  }

  /** Commits the open transaction, if any. Reads see its writes before that: one connection. */
  commit(): Promise<void> {
    return this.serial(async () => {
      if (this.commitTimer) clearTimeout(this.commitTimer);
      this.commitTimer = null;
      if (!this.inTransaction) return;
      try {
        await this.sql.exec('COMMIT');
      } catch (e) {
        throw this.stop(e);
      }
      this.inTransaction = false;
    });
  }

  _open(_options: unknown, callback: Callback): void {
    // A 32 MB page cache: the tree's upper pages change in every batch. Temporary files in memory:
    // the cipher does not encrypt them, and each batch's savepoint journal is one (see
    // packages/sdk/src/db/open.ts).
    this.sql
      .exec(`PRAGMA cache_size = -32768; PRAGMA temp_store = MEMORY; CREATE TABLE IF NOT EXISTS ${TABLE} (k BLOB PRIMARY KEY NOT NULL, v BLOB NOT NULL) WITHOUT ROWID`)
      .then(() => callback(), (err: Error) => callback(err));
  }

  /** Commits what is open. The connection belongs to the caller, which closes it. */
  _close(callback: Callback): void {
    this.commit().then(() => callback(), (err: Error) => callback(err));
  }

  _serializeKey(key: unknown): unknown {
    return typeof key === 'string' || key instanceof Uint8Array ? key : String(key);
  }

  _serializeValue(value: unknown): unknown {
    return typeof value === 'string' || value instanceof Uint8Array ? value : String(value);
  }

  _get(key: unknown, options: { asBuffer: boolean }, callback: Callback<unknown>): void {
    this.read<{ v: Uint8Array }>(`SELECT v FROM ${TABLE} WHERE k = ?`, [toBytes(key)]).then(
      ([row]) => (row ? callback(null, fromBytes(row.v, options.asBuffer)) : callback(new Error('NotFound'))),
      (err: Error) => callback(err),
    );
  }

  /**
   * One write statement outside a savepoint. If it fails, SQLite may have rolled back the whole
   * open transaction on its own (SQLITE_FULL, SQLITE_IOERR): the writes before it, already
   * confirmed to the engine, would be gone, and later writes would commit one by one. So a failed
   * statement here stops the store.
   */
  private async statement(sql: string, params: SqlValue[]): Promise<void> {
    try {
      await this.sql.run(sql, params);
    } catch (e) {
      throw this.stop(e);
    }
  }

  _put(key: unknown, value: unknown, _options: unknown, callback: Callback): void {
    this.write(() => this.statement(`INSERT OR REPLACE INTO ${TABLE} (k, v) VALUES (?, ?)`, [toBytes(key), toBytes(value)]), callback);
  }

  _del(key: unknown, _options: unknown, callback: Callback): void {
    this.write(() => this.statement(`DELETE FROM ${TABLE} WHERE k = ?`, [toBytes(key)]), callback);
  }

  /**
   * In order, all or nothing: a savepoint inside the open transaction. Runs of puts go as
   * multi-row INSERTs, runs of deletes as one DELETE.
   */
  _batch(ops: BatchOp[], _options: unknown, callback: Callback): void {
    this.write(async () => {
      await this.sql.exec('SAVEPOINT batch');
      try {
        for (let i = 0; i < ops.length; ) {
          const type = ops[i]!.type;
          let j = i;
          while (j < ops.length && ops[j]!.type === type && j - i < INSERT_ROWS) j++;
          const run = ops.slice(i, j);
          if (type === 'put') {
            await this.sql.run(
              `INSERT OR REPLACE INTO ${TABLE} (k, v) VALUES ${run.map(() => '(?, ?)').join(', ')}`,
              run.flatMap((op) => [toBytes(op.key), toBytes((op as { value: unknown }).value)]),
            );
          } else {
            await this.sql.run(`DELETE FROM ${TABLE} WHERE k IN (${run.map(() => '?').join(', ')})`, run.map((op) => toBytes(op.key)));
          }
          i = j;
        }
        await this.sql.exec('RELEASE batch');
      } catch (e) {
        try {
          await this.sql.exec('ROLLBACK TO batch; RELEASE batch');
        } catch (rollbackError) {
          // Part of the batch may still be in the open transaction: it must never commit. This is
          // also the path when SQLite has rolled back the whole transaction on its own: the
          // savepoint is then gone.
          throw this.stop(rollbackError);
        }
        throw e;
      }
    }, callback);
  }

  _clear(options: Range & { limit: number; reverse: boolean }, callback: Callback): void {
    // A limited clear needs the order: leave it to the iterator-based default.
    if (options.limit !== -1) return super._clear(options as never, callback as never);
    const params: SqlValue[] = [];
    const parts = rangeWhere(options, params);
    this.write(() => this.statement(`DELETE FROM ${TABLE} ${whereClause(parts)}`, params), callback);
  }

  _iterator(options: IteratorOptions): SqlIterator {
    return new SqlIterator(this, options);
  }

  /** The number of keys in an inclusive range, in one query. */
  async count(gte: string, lte: string): Promise<number> {
    const [row] = await this.read<{ n: number }>(`SELECT count(*) AS n FROM ${TABLE} WHERE k >= ? AND k <= ?`, [toBytes(gte), toBytes(lte)]);
    return Number(row?.n ?? 0);
  }

  /** The keys in an inclusive range, in order, in one query. */
  async keys(gte: string, lte: string): Promise<string[]> {
    const rows = await this.read<{ k: Uint8Array }>(`SELECT k FROM ${TABLE} WHERE k >= ? AND k <= ? ORDER BY k`, [toBytes(gte), toBytes(lte)]);
    return rows.map((r) => decoder.decode(r.k));
  }
}

type EngineDatabase = {
  pathToKey(path: string[]): string;
  prototype: Record<string, unknown>;
};

/**
 * Gives RAILGUN's `Database` one-query paths for `countNamespace` and `getNamespaceKeys` when its
 * store is a `SqlStore`.
 *
 * On `level-js` these use IndexedDB's native `count()` and `getAllKeys()`. Elsewhere they stream
 * every key in the namespace, and `getTreeLengthFromDBCount` counts a whole tree level (about 62k
 * keys on Sepolia): measured at 109 s for a first open against 39 to 46 s on IndexedDB. The
 * methods are checked by name, so an engine update that moves them fails at start, not silently.
 */
export const installSqlFastPaths = (Database: EngineDatabase): void => {
  const proto = Database.prototype;
  const original = {
    countNamespace: proto.countNamespace as (this: unknown, ns: string[]) => Promise<number>,
    getNamespaceKeys: proto.getNamespaceKeys as (this: unknown, ns: string[]) => Promise<string[]>,
  };
  for (const [name, fn] of Object.entries(original)) {
    if (typeof fn !== 'function') throw new Error(`RAILGUN Database.${name} is gone; update sql-store.ts`);
  }
  // levelup (`level`) over encoding-down (`.db`) over the store (`.db.db`), as in Database's constructor.
  const storeOf = (db: unknown): SqlStore | null => {
    const store = (db as { level?: { db?: { db?: unknown } } }).level?.db?.db;
    return store instanceof SqlStore ? store : null;
  };
  proto.countNamespace = function (this: unknown, namespace: string[]) {
    const store = storeOf(this);
    if (!store) return original.countNamespace.call(this, namespace);
    const key = Database.pathToKey(namespace);
    return store.count(key, `${key}~`);
  };
  proto.getNamespaceKeys = function (this: unknown, namespace: string[]) {
    const store = storeOf(this);
    if (!store) return original.getNamespaceKeys.call(this, namespace);
    const key = Database.pathToKey(namespace);
    return store.keys(key, `${key}~`);
  };
};
