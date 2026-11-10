import { walletDbKey } from '../keys';
import type { OpenSql, Sql } from '../ports';
import { APP_MIGRATIONS } from './app-schema';
import { migrate, type Migration } from './migrate';
import { WALLET_MIGRATIONS } from './wallet-schema';

/**
 * Two files, split by lifetime (Ender's split). The wallet database needs the phrase. The app
 * database holds what is read before an unlock, with a key that the host keeps.
 */
export const WALLET_DB = 'wallet';
export const APP_DB = 'app';

/**
 * Foreign keys are off by default, for each connection, and the setting is ignored inside a
 * transaction: every REFERENCES in the schema is decoration without it, so it comes first.
 */
const prepare = async (db: Sql, migrations: readonly Migration[]): Promise<Sql> => {
  try {
    await db.exec('PRAGMA foreign_keys = ON');
    await migrate(db, migrations);
    return db;
  } catch (e) {
    await db.close().catch(() => {});
    throw e;
  }
};

/** Opens the wallet database with the key from the phrase, and brings its schema up to date. */
export const openWalletDb = async (openSql: OpenSql, mnemonic: string): Promise<Sql> =>
  prepare(await openSql(WALLET_DB, walletDbKey(mnemonic)), WALLET_MIGRATIONS);

/** Opens the app database with the host's key (32-byte hex), and brings its schema up to date. */
export const openAppDb = async (openSql: OpenSql, keyHex: string): Promise<Sql> => prepare(await openSql(APP_DB, keyHex), APP_MIGRATIONS);
