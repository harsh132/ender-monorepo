import { walletDbKey } from '../keys';
import type { OpenSql, Sql } from '../ports';
import { APP_MIGRATIONS } from './app-schema';
import { migrate, transaction, type Migration } from './migrate';
import { WALLET_MIGRATIONS } from './wallet-schema';

/**
 * Two files, split by lifetime (Ender's split). The wallet database needs the phrase. The app
 * database holds what is read before an unlock, with a key that the host keeps.
 */
export const WALLET_DB = 'wallet';
export const APP_DB = 'app';

/**
 * One connection that several services use (the wallet database: balances, accounts and the
 * services to come). The extension's SQL worker keeps one connection for each file, so the services
 * cannot each open their own.
 *
 * Statements run one at a time, in order, and `transaction` runs its body alone: a statement from
 * another service cannot fall into the body, and a rollback cannot take that statement away. In
 * the body, use `tx`: a statement on the shared connection waits for the body, which waits for it.
 */
export type SharedSql = Sql & { transaction(body: (tx: Sql) => Promise<void>): Promise<void> };

const shared = (db: Sql): SharedSql => {
  let tail: Promise<unknown> = Promise.resolve();
  const next = <T>(job: () => Promise<T>): Promise<T> => {
    const done = tail.then(job);
    tail = done.catch(() => {});
    return done;
  };
  return {
    exec: (sql) => next(() => db.exec(sql)),
    run: (sql, params) => next(() => db.run(sql, params)),
    all: <T>(sql: string, params?: Parameters<Sql['all']>[1]) => next(() => db.all<T>(sql, params)),
    close: () => next(() => db.close()),
    transaction: (body) => next(() => transaction(db, () => body(db))),
  };
};

/**
 * Two settings for each connection, before anything else.
 *
 * Foreign keys are off by default, and the setting is ignored inside a transaction: every
 * REFERENCES in the schema is decoration without it.
 *
 * Temporary files in memory. The ciphers encrypt the database and its journal, not temporary files:
 * SQLite3 Multiple Ciphers cannot encrypt a savepoint or statement journal at all. A savepoint can
 * copy page 1 (the schema) into one, and the extension e2e found one in plaintext on disk. With
 * `temp_store = MEMORY`, statement and savepoint journals stay in memory too.
 */
const prepare = async (db: Sql, migrations: readonly Migration[]): Promise<SharedSql> => {
  try {
    await db.exec('PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY');
    await migrate(db, migrations);
    return shared(db);
  } catch (e) {
    await db.close().catch(() => {});
    throw e;
  }
};

/** Opens the wallet database with the key from the phrase, and brings its schema up to date. */
export const openWalletDb = async (openSql: OpenSql, mnemonic: string): Promise<SharedSql> =>
  prepare(await openSql(WALLET_DB, walletDbKey(mnemonic)), WALLET_MIGRATIONS);

/** Opens the app database with the host's key (32-byte hex), and brings its schema up to date. */
export const openAppDb = async (openSql: OpenSql, keyHex: string): Promise<SharedSql> => prepare(await openSql(APP_DB, keyHex), APP_MIGRATIONS);
