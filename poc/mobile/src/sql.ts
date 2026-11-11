import { deleteDatabaseAsync, openDatabaseAsync } from 'expo-sqlite';
import { withUnclosed, type DeleteSql, type OpenSql } from '@ender/sdk';

/**
 * SQLCipher through expo-sqlite (`useSQLCipher` in app.json). From Ender's `src/lib/db/driver.ts`.
 *
 * A stock SQLite accepts `PRAGMA key` and ignores it, so the build is checked first:
 * `cipher_version` exists only in SQLCipher. The `SELECT` afterwards fails on a wrong key.
 */
export const openSql: OpenSql = async (name, keyHex) => {
  // PRAGMA takes no bound parameter, so the key is interpolated. It must be hex.
  if (!/^[0-9a-f]{64}$/.test(keyHex)) throw new Error('A database key must be 32 bytes of hex.');
  // A new connection each time. expo-sqlite otherwise returns its cached connection for the
  // path, which is keyed already, and SQLCipher ignores a second key on it: a different phrase
  // would read the previous wallet's database.
  const db = await openDatabaseAsync(`${name}.db`, { useNewConnection: true });
  try {
    const cipher = await db.getFirstAsync<{ cipher_version: string }>('PRAGMA cipher_version');
    if (!cipher?.cipher_version) throw new Error('This build has no SQLCipher. Set useSQLCipher on the expo-sqlite plugin.');
    // The raw-key form skips SQLCipher's PBKDF2: the key is already 32 random-looking bytes.
    await db.execAsync(`PRAGMA key = "x'${keyHex}'"`);
    await db.getFirstAsync('SELECT count(*) FROM sqlite_master');
  } catch (e) {
    // A connection that stays open blocks its file's delete at a reset: the error carries it.
    let closed = true;
    await db.closeAsync().catch(() => (closed = false));
    throw closed ? e : withUnclosed(e, { close: () => db.closeAsync() });
  }
  return {
    exec: (sql) => db.execAsync(sql),
    run: async (sql, params = []) => {
      await db.runAsync(sql, params);
    },
    all: (sql, params = []) => db.getAllAsync(sql, params),
    close: () => db.closeAsync(),
  };
};

/**
 * expo-sqlite deletes one file by name, and throws for a file that is not there ("not found",
 * matched on the message: it gives no code). A journal that a crash left would roll the old
 * wallet's pages into the next one, so it goes too.
 */
export const deleteSql: DeleteSql = async (name) => {
  for (const file of [`${name}.db`, `${name}.db-journal`, `${name}.db-wal`, `${name}.db-shm`]) {
    try {
      await deleteDatabaseAsync(file);
    } catch (e) {
      if (!/not found/i.test(e instanceof Error ? e.message : String(e))) throw e;
    }
  }
};
