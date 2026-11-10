import type { Sql } from '../ports';

/** Small facts about this wallet that the SDK keeps, such as the RAILGUN wallet id. */
export const getMeta = async (db: Sql, key: string): Promise<string | null> =>
  (await db.all<{ value: string }>('SELECT value FROM meta WHERE key = ?', [key]))[0]?.value ?? null;

export const setMeta = (db: Sql, key: string, value: string): Promise<void> =>
  db.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', [key, value]);
