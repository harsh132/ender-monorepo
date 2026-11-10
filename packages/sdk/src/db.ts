import type { Sql } from './ports';

/**
 * The wallet database schema. Each entry is one migration; `user_version` counts the ones applied.
 *
 * Proof-of-concept tables only. Ender's real schema (`src/lib/db/schema.ts` in ender-wallet)
 * moves in with the app.
 */
const MIGRATIONS = [
  `
  CREATE TABLE meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
  CREATE TABLE private_balances (
    wallet_id     TEXT    NOT NULL,
    chain_id      INTEGER NOT NULL,
    bucket        TEXT    NOT NULL,
    token_address TEXT    NOT NULL,
    raw           TEXT    NOT NULL,
    fetched_at    INTEGER NOT NULL,
    PRIMARY KEY (wallet_id, chain_id, bucket, token_address)
  );
  `,
];

/** Applies each pending migration in its own transaction, so a failure leaves the last good version. */
export const migrate = async (db: Sql): Promise<void> => {
  const [row] = await db.all<{ user_version: number }>('PRAGMA user_version');
  for (let v = row?.user_version ?? 0; v < MIGRATIONS.length; v++) {
    await transaction(db, () => db.exec(`${MIGRATIONS[v]}\nPRAGMA user_version = ${v + 1};`));
  }
};

export const transaction = async (db: Sql, body: () => Promise<void>): Promise<void> => {
  await db.exec('BEGIN');
  try {
    await body();
    await db.exec('COMMIT');
  } catch (e) {
    await db.exec('ROLLBACK').catch(() => {});
    throw e;
  }
};

export const getMeta = async (db: Sql, key: string): Promise<string | null> =>
  (await db.all<{ value: string }>('SELECT value FROM meta WHERE key = ?', [key]))[0]?.value ?? null;

export const setMeta = (db: Sql, key: string, value: string): Promise<void> =>
  db.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', [key, value]);
