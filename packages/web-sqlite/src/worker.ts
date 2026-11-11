/// <reference path="./modules.d.ts" />
/**
 * Encrypted SQLite in a dedicated worker: OPFS sync access handles exist only in workers.
 *
 * SQLite3 Multiple Ciphers (ChaCha20) compiled to WebAssembly by PowerSync's wa-sqlite fork,
 * over `AccessHandlePoolVFS`, the same VFS family that expo-sqlite uses on web. Used by the
 * extension's offscreen document (the SDK's database and the engine's store) and by the mobile
 * engine WebView (the engine's store). See docs/research/sdk-poc.md.
 *
 * The first request must be `init`, with the WebAssembly as a URL or as bytes: a worker made
 * from a blob URL (the mobile WebView) has no URL to find the file next to.
 */
import SQLiteESMFactory from '@journeyapps/wa-sqlite/dist/mc-wa-sqlite.mjs';
import * as SQLite from '@journeyapps/wa-sqlite';
import { AccessHandlePoolVFS } from '@journeyapps/wa-sqlite/src/examples/AccessHandlePoolVFS.js';

export type SqlParam = string | number | null | Uint8Array;

/** `open` answers a connection handle; the other requests name it. */
export type SqlRequest = { id: number } & (
  /** `pool`: the OPFS folder. Each worker needs its own: the pool VFS holds every file in its folder. */
  | { op: 'init'; wasm: string | ArrayBuffer; pool: string }
  | { op: 'open'; name: string; key: string }
  | { op: 'exec'; db: number; sql: string }
  | { op: 'all'; db: number; sql: string; params?: SqlParam[] }
  | { op: 'close'; db: number }
  /** Closes the file's connections, then deletes it and its journal. A missing file is no error. */
  | { op: 'delete'; name: string }
);
export type SqlResponse = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: string };

type Module = { cwrap(name: string, ret: string, args: string[]): (...a: unknown[]) => number };

const start = async (wasm: string | ArrayBuffer, pool: string) => {
  // With bytes, `locateFile` is still needed: without it the loader builds the file's URL against
  // `import.meta.url`, and in a worker made from a blob URL that throws "Invalid URL". With
  // `wasmBinary` set, the name it returns is never fetched.
  const module = (await SQLiteESMFactory(
    typeof wasm === 'string' ? { locateFile: () => wasm } : { wasmBinary: wasm, locateFile: (file: string) => file },
  )) as Module;
  const sqlite3 = SQLite.Factory(module);
  const vfs = await AccessHandlePoolVFS.create(pool, module);
  sqlite3.vfs_register(vfs, false);
  // SQLite3 Multiple Ciphers encrypts in a VFS layer of its own. A JS VFS registered by
  // wa-sqlite has no such layer ("Encryption is not supported by the VFS"), so wrap it: this
  // makes `multipleciphers-<pool>` and makes it the default.
  const rc = module.cwrap('sqlite3mc_vfs_create', 'number', ['string', 'number'])(pool, 1);
  if (rc !== SQLite.SQLITE_OK) throw new Error(`sqlite3mc_vfs_create failed: ${rc}`);
  // A stock SQLite accepts `PRAGMA hexkey` and ignores it: it would write plaintext and report
  // success. Only the cipher build has sqlite3mc_version(). Asked on a memory database, because
  // on a real database any statement before the key loads the schema without the key.
  const probe = await sqlite3.open_v2(':memory:');
  try {
    await sqlite3.exec(probe, 'SELECT sqlite3mc_version()');
  } finally {
    await sqlite3.close(probe);
  }
  return { sqlite3, vfs };
};

type Api = Awaited<ReturnType<typeof start>>['sqlite3'];
let ready: ReturnType<typeof start> | null = null;

/** Open connections by our own id. SQLite reuses the pointer of a closed connection, so the pointer is no handle. */
const handles = new Map<number, { name: string; db: number }>();
let nextHandle = 1;

const all = async (sqlite3: Api, db: number, sql: string, params?: SqlParam[]) => {
  const out: Record<string, unknown>[] = [];
  for await (const stmt of sqlite3.statements(db, sql)) {
    if (params?.length) sqlite3.bind_collection(stmt, params as never);
    const cols = sqlite3.column_names(stmt);
    while ((await sqlite3.step(stmt)) === SQLite.SQLITE_ROW) {
      const row = sqlite3.row(stmt);
      // A BLOB comes back as a view into WebAssembly memory: the next step overwrites it, and
      // postMessage would copy the whole memory. Keep a copy of just its bytes.
      out.push(Object.fromEntries(cols.map((c, i) => [c, row[i] instanceof Uint8Array ? (row[i] as Uint8Array).slice() : row[i]])));
    }
  }
  return out;
};

/** One connection per file: the pool VFS has no locks. */
const closeAll = async (sqlite3: Api, name: string): Promise<void> => {
  for (const [h, c] of handles) {
    if (c.name !== name) continue;
    handles.delete(h);
    await sqlite3.close(c.db);
  }
};

const open = async (sqlite3: Api, name: string, key: string): Promise<number> => {
  // PRAGMA takes no bound parameter, so the key is interpolated. It must be hex.
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('A database key must be 32 bytes of hex.');
  // A new open closes the older one.
  await closeAll(sqlite3, name);
  const db = await sqlite3.open_v2(`${name}.db`);
  try {
    // The key comes first: no statement may read the file before it.
    await sqlite3.exec(db, `PRAGMA hexkey = '${key}'`);
    // Keying reads no page. This read fails on a wrong key ("file is not a database").
    await all(sqlite3, db, 'SELECT count(*) FROM sqlite_master');
    // This build keeps temporary files on disk, and the cipher does not encrypt them (a savepoint
    // journal can hold page 1 in plaintext). Keep them in memory for every database.
    await sqlite3.exec(db, 'PRAGMA temp_store = MEMORY');
  } catch (e) {
    await sqlite3.close(db);
    throw e;
  }
  const handle = nextHandle++;
  handles.set(handle, { name, db });
  return handle;
};

/** `self` is a worker scope here; the DOM lib types it as a window. */
const reply = (msg: SqlResponse): void => (self as unknown as { postMessage(m: unknown): void }).postMessage(msg);

// One request at a time: two transactions on one connection must not interleave.
let queue = Promise.resolve();

self.onmessage = (event: MessageEvent<SqlRequest>) => {
  const req = event.data;
  queue = queue.then(async () => {
    try {
      let result: unknown = null;
      if (req.op === 'init') {
        ready ??= start(req.wasm, req.pool);
        await ready;
      } else {
        if (!ready) throw new Error('The SQL worker has no init yet.');
        const { sqlite3, vfs } = await ready;
        if (req.op === 'open') result = await open(sqlite3, req.name, req.key);
        else if (req.op === 'delete') {
          await closeAll(sqlite3, req.name);
          // The pool VFS unlinks the path and truncates the file to its header: no data stays.
          for (const file of [`${req.name}.db`, `${req.name}.db-journal`]) vfs.jDelete(file, 0);
        } else {
          const c = handles.get(req.db);
          if (!c) throw new Error('This database connection is closed.');
          if (req.op === 'close') {
            handles.delete(req.db);
            await sqlite3.close(c.db);
          } else if (req.op === 'exec') await sqlite3.exec(c.db, req.sql);
          else result = await all(sqlite3, c.db, req.sql, req.params);
        }
      }
      reply({ id: req.id, ok: true, result });
    } catch (e) {
      reply({ id: req.id, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  });
};
