import type { DeleteSql, OpenSql, Sql } from '@ender/sdk';

import type { SqlRequest, SqlResponse } from './worker';

type Body = SqlRequest extends infer R ? (R extends SqlRequest ? Omit<R, 'id'> : never) : never;

/**
 * The SDK's `OpenSql` and `DeleteSql` ports over `./worker.ts`. `wasm` is the cipher build's
 * WebAssembly: a URL, or the bytes when the worker has no URL to load it from. `pool` is the OPFS
 * folder: two workers in one origin need two pools.
 */
export const createWebSqlite = (worker: Worker, wasm: string | ArrayBuffer, pool = 'ender'): { openSql: OpenSql; deleteSql: DeleteSql } => {
  const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let nextId = 0;

  worker.onmessage = (e: MessageEvent<SqlResponse>) => {
    const w = waiting.get(e.data.id);
    if (!w) return;
    waiting.delete(e.data.id);
    if (e.data.ok) w.resolve(e.data.result);
    else w.reject(new Error(e.data.error));
  };

  const call = <T>(body: Body): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const id = nextId++;
      waiting.set(id, { resolve: resolve as (v: unknown) => void, reject });
      worker.postMessage({ ...body, id });
    });

  // Queued first: the worker answers requests in order.
  const init = call({ op: 'init', wasm, pool });

  const openSql: OpenSql = async (name, key) => {
    await init;
    const db = await call<number>({ op: 'open', name, key });
    const sql: Sql = {
      exec: (text) => call({ op: 'exec', db, sql: text }),
      run: async (text, params) => {
        await call({ op: 'all', db, sql: text, params });
      },
      all: (text, params) => call({ op: 'all', db, sql: text, params }),
      close: () => call({ op: 'close', db }),
    };
    return sql;
  };
  const deleteSql: DeleteSql = async (name) => {
    await init;
    await call({ op: 'delete', name });
  };
  return { openSql, deleteSql };
};
