import type { Sql } from '../ports';

/** One step of a schema, in Ender's shape (`src/lib/db/schema.ts` in ender-wallet). */
export type Migration = {
  /** `user_version` after this step. */
  readonly to: number;
  readonly describe: string;
  readonly up: (db: Sql) => Promise<void>;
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

/**
 * Applies the pending steps. Each runs in its own transaction and commits its own `user_version`,
 * so a failure part way through a series leaves the database at the last step that fully applied.
 *
 * A database at a higher version than the list knows was written by a newer build: this build
 * must not read or write it.
 */
export const migrate = async (db: Sql, migrations: readonly Migration[]): Promise<void> => {
  const [row] = await db.all<{ user_version: number }>('PRAGMA user_version');
  const current = Number(row?.user_version ?? 0);
  const latest = migrations.at(-1)?.to ?? 0;
  if (current > latest) throw new Error(`This database is at version ${current}, newer than this build knows (${latest}).`);
  let previous = 0;
  for (const m of migrations) {
    if (m.to <= previous) throw new Error(`Migrations are out of order at ${m.to}.`);
    previous = m.to;
    if (m.to <= current) continue;
    await transaction(db, async () => {
      await m.up(db);
      // PRAGMA takes no bound parameter. The value is a literal from a schema file.
      await db.exec(`PRAGMA user_version = ${m.to}`);
    });
  }
};
