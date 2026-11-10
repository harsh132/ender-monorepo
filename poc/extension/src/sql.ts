import type { OpenSql, Sql } from '@ender/sdk';

import type { SqlRequest, SqlResponse } from './sql-worker';

/** The SDK's `OpenSql` port in the extension: a client for `./sql-worker.ts`. */
const worker = new Worker(chrome.runtime.getURL('sql-worker.js'), { type: 'module' });
const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
let nextId = 0;

worker.onmessage = (e: MessageEvent<SqlResponse>) => {
  const w = waiting.get(e.data.id);
  if (!w) return;
  waiting.delete(e.data.id);
  if (e.data.ok) w.resolve(e.data.result);
  else w.reject(new Error(e.data.error));
};

type Body = SqlRequest extends infer R ? (R extends SqlRequest ? Omit<R, 'id'> : never) : never;

const call = <T>(body: Body): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const id = nextId++;
    waiting.set(id, { resolve: resolve as (v: unknown) => void, reject });
    worker.postMessage({ ...body, id });
  });

export const openSql: OpenSql = async (name, key) => {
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
