/**
 * The encrypted SQLite database, in a dedicated worker: OPFS sync access handles exist only
 * in workers.
 *
 * SQLite3 Multiple Ciphers (ChaCha20) compiled to WebAssembly by PowerSync's wa-sqlite fork,
 * over `AccessHandlePoolVFS`, the same VFS family that expo-sqlite uses on web.
 */
import SQLiteESMFactory from '@journeyapps/wa-sqlite/dist/mc-wa-sqlite.mjs';
import * as SQLite from '@journeyapps/wa-sqlite';
import { AccessHandlePoolVFS } from '@journeyapps/wa-sqlite/src/examples/AccessHandlePoolVFS.js';

export type SqlRequest = { id: number; name: string } & (
  | { op: 'open'; key: string }
  | { op: 'exec'; sql: string }
  | { op: 'all'; sql: string; params?: (string | number | null)[] }
);
export type SqlResponse = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: string };

const ready = (async () => {
  const module = (await SQLiteESMFactory({ locateFile: (file: string) => new URL(file, self.location.href).href })) as {
    cwrap(name: string, ret: string, args: string[]): (...a: unknown[]) => number;
  };
  const sqlite3 = SQLite.Factory(module);
  sqlite3.vfs_register(await AccessHandlePoolVFS.create('ender', module), false);
  // SQLite3 Multiple Ciphers encrypts in a VFS layer of its own. A JS VFS registered by
  // wa-sqlite has no such layer ("Encryption is not supported by the VFS"), so wrap it: this
  // makes `multipleciphers-ender` and makes it the default.
  const rc = module.cwrap('sqlite3mc_vfs_create', 'number', ['string', 'number'])('ender', 1);
  if (rc !== SQLite.SQLITE_OK) throw new Error(`sqlite3mc_vfs_create failed: ${rc}`);
  // A stock SQLite accepts `PRAGMA hexkey` and ignores it: it would write plaintext and report
  // success. Only the cipher build has sqlite3mc_version(). Asked on a memory database, because
  // on a wallet database any statement before the key loads the schema without the key.
  const probe = await sqlite3.open_v2(':memory:');
  try {
    await sqlite3.exec(probe, 'SELECT sqlite3mc_version()');
  } finally {
    await sqlite3.close(probe);
  }
  return sqlite3;
})();

type Api = Awaited<typeof ready>;
const dbs = new Map<string, number>();

const all = async (sqlite3: Api, db: number, sql: string, params?: (string | number | null)[]) => {
  const out: Record<string, unknown>[] = [];
  for await (const stmt of sqlite3.statements(db, sql)) {
    if (params?.length) sqlite3.bind_collection(stmt, params);
    const cols = sqlite3.column_names(stmt);
    while ((await sqlite3.step(stmt)) === SQLite.SQLITE_ROW) {
      const row = sqlite3.row(stmt);
      out.push(Object.fromEntries(cols.map((c, i) => [c, row[i]])));
    }
  }
  return out;
};

const open = async (sqlite3: Api, name: string, key: string): Promise<void> => {
  // PRAGMA takes no bound parameter, so the key is interpolated. It must be hex.
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('A database key must be 32 bytes of hex.');
  const previous = dbs.get(name);
  if (previous != null) {
    dbs.delete(name);
    await sqlite3.close(previous);
  }
  const db = await sqlite3.open_v2(`${name}.db`);
  try {
    // The key comes first: no statement may read the file before it.
    await sqlite3.exec(db, `PRAGMA hexkey = '${key}'`);
    // Keying reads no page. This read fails on a wrong key ("file is not a database").
    await all(sqlite3, db, 'SELECT count(*) FROM sqlite_master');
  } catch (e) {
    await sqlite3.close(db);
    throw e;
  }
  dbs.set(name, db);
};

/** `self` is a worker scope here; the DOM lib types it as a window. */
const reply = (msg: SqlResponse): void => (self as unknown as { postMessage(m: unknown): void }).postMessage(msg);

// One request at a time: two transactions on one connection must not interleave.
let queue = Promise.resolve();

self.onmessage = (event: MessageEvent<SqlRequest>) => {
  const req = event.data;
  queue = queue.then(async () => {
    try {
      const sqlite3 = await ready;
      let result: unknown = null;
      if (req.op === 'open') await open(sqlite3, req.name, req.key);
      else {
        const db = dbs.get(req.name);
        if (db == null) throw new Error(`database ${req.name} is not open`);
        if (req.op === 'exec') await sqlite3.exec(db, req.sql);
        else result = await all(sqlite3, db, req.sql, req.params);
      }
      reply({ id: req.id, ok: true, result });
    } catch (e) {
      reply({ id: req.id, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  });
};
