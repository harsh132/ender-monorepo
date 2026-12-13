// `bun test` in packages/sdk. The two schemas, the migration runner and the settings repository,
// with bun:sqlite as the SQL port (no cipher: the encryption is the hosts' and has its own tests).
import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { Wallet } from 'ethers';

import { APP_MIGRATIONS, SETTING, WALLET_MIGRATIONS, migrate, openAppDb, openWalletDb, readSetting, writeSetting, deleteSetting, type OpenSql, type Sql } from '../src';

const sqlOver = (db: Database): Sql => ({
  exec: async (s) => {
    db.exec(s);
  },
  run: async (s, p = []) => {
    db.query(s).run(...(p as never[]));
  },
  all: async (s, p = []) => db.query(s).all(...(p as never[])) as never,
  close: async () => {},
});

/** One in-memory database for each name, so that a second open sees the first one's data. */
const files = (): OpenSql => {
  const byName = new Map<string, Database>();
  return async (name) => {
    if (!byName.has(name)) byName.set(name, new Database(':memory:'));
    return sqlOver(byName.get(name)!);
  };
};

const phrase = () => Wallet.createRandom().mnemonic!.phrase;
const tables = async (db: Sql) =>
  (await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")).map((r) => r.name);
const version = async (db: Sql) => Number((await db.all<{ user_version: number }>('PRAGMA user_version'))[0]!.user_version);

test('a new wallet database gets every table, at the latest version', async () => {
  const db = await openWalletDb(files(), phrase());
  expect(await tables(db)).toEqual([
    'balances',
    'browser_bookmarks',
    'browser_history',
    'dapps',
    'meta',
    'nfts',
    'private_balances',
    'tokens',
    'transaction_assets',
    'transactions',
    'walletconnect',
    'walletconnect_requests',
    'wallets',
  ]);
  expect(await version(db)).toBe(WALLET_MIGRATIONS.at(-1)!.to);
});

test('a proof-of-concept database (version 1) moves to the latest version and keeps its rows', async () => {
  const raw = new Database(':memory:');
  const db = sqlOver(raw);
  await migrate(db, WALLET_MIGRATIONS.slice(0, 1));
  await db.run("INSERT INTO meta VALUES ('railgun_wallet_id', 'abc')");
  await db.run("INSERT INTO private_balances VALUES ('abc', 11155111, 'Spendable', '0xfff9', '5', 1)");
  expect(await version(db)).toBe(1);
  await migrate(db, WALLET_MIGRATIONS);
  expect(await version(db)).toBe(WALLET_MIGRATIONS.at(-1)!.to);
  expect(await db.all('SELECT value FROM meta')).toEqual([{ value: 'abc' }]);
  expect(await db.all('SELECT raw FROM private_balances')).toEqual([{ raw: '5' }]);
  expect(await tables(db)).toContain('transactions');
  expect(await tables(db)).toContain('walletconnect');
});

test('foreign keys are on: references hold, and deletes cascade', async () => {
  const db = await openWalletDb(files(), phrase());
  // A balance needs its token row.
  await expect(db.run("INSERT INTO balances VALUES ('0xa', 1, 'native', '1', 1)")).rejects.toThrow(/FOREIGN KEY/);
  await db.run("INSERT INTO tokens (chain_id, address, symbol, name, decimals, updated_at) VALUES (1, 'native', 'ETH', 'Ether', 18, 1)");
  await db.run("INSERT INTO balances VALUES ('0xa', 1, 'native', '1', 1)");
  // A dApp binding needs a wallet in the book.
  await expect(db.run("INSERT INTO dapps (origin, wallet_address, verification, first_seen_at, last_seen_at) VALUES ('https://x', '0xb', 'none', 1, 1)")).rejects.toThrow(/FOREIGN KEY/);
  // A transaction's legs go with it.
  await db.run("INSERT INTO transactions (id, chain_id, hash, wallet_address, kind, status, submitted_at) VALUES ('1:0xh', 1, '0xh', '0xa', 'send', 'pending', 1)");
  await db.run("INSERT INTO transaction_assets VALUES ('1:0xh', 0, 'out', 1, 'native', 'ETH', 18, '1')");
  await db.run("DELETE FROM transactions WHERE id = '1:0xh'");
  expect(await db.all('SELECT * FROM transaction_assets')).toEqual([]);
});

test('one derivation index for one public address; shielded rows have none', async () => {
  const db = await openWalletDb(files(), phrase());
  const add = (address: string, kind: string, index: number | null) =>
    db.run('INSERT INTO wallets (address, kind, derivation_index, label, created_at) VALUES (?, ?, ?, ?, 1)', [address, kind, index, address]);
  await add('0xa', 'public', 0);
  await expect(add('0xb', 'public', 0)).rejects.toThrow(/UNIQUE/);
  await add('0zk1', 'shielded', null);
  await add('0zk2', 'shielded', null);
  await expect(add('0xc', 'other', 1)).rejects.toThrow(/CHECK/);
});

test('a failed step leaves the database at the last step that applied, with nothing of the failed one', async () => {
  const db = sqlOver(new Database(':memory:'));
  await expect(
    migrate(db, [
      { to: 1, describe: 'ok', up: (d) => d.exec('CREATE TABLE a (x)') },
      { to: 2, describe: 'fails part way', up: async (d) => (await d.exec('CREATE TABLE b (x)'), await d.exec('NOT SQL')) },
    ]),
  ).rejects.toThrow();
  expect(await version(db)).toBe(1);
  expect(await tables(db)).toEqual(['a']);
});

test('a database written by a newer build is refused, and so is a list out of order', async () => {
  const db = sqlOver(new Database(':memory:'));
  await db.exec('PRAGMA user_version = 9');
  await expect(migrate(db, WALLET_MIGRATIONS)).rejects.toThrow(/newer than this build/);
  // Out of order: refused before any step runs, so nothing changes.
  const fresh = sqlOver(new Database(':memory:'));
  await expect(
    migrate(fresh, [
      { to: 2, describe: 'b', up: (d) => d.exec('CREATE TABLE b (x)') },
      { to: 1, describe: 'a', up: (d) => d.exec('CREATE TABLE a (x)') },
    ]),
  ).rejects.toThrow(/out of order/);
  expect(await version(fresh)).toBe(0);
  expect(await tables(fresh)).toEqual([]);
});

test('the app database: networks and settings', async () => {
  const open = files();
  const db = await openAppDb(open, 'aa'.repeat(32));
  expect(await tables(db)).toEqual(['networks', 'settings']);
  expect(await version(db)).toBe(APP_MIGRATIONS.at(-1)!.to);
  expect(await readSetting(db, SETTING.activeNetwork)).toBeNull();
  await writeSetting(db, SETTING.activeNetwork, 'sepolia');
  await writeSetting(db, SETTING.activeNetwork, 'arbitrum');
  expect(await readSetting(db, SETTING.activeNetwork)).toBe('arbitrum');
  await deleteSetting(db, SETTING.activeNetwork);
  expect(await readSetting(db, SETTING.activeNetwork)).toBeNull();
  // A second open of the same file runs no step again.
  const again = await openAppDb(open, 'aa'.repeat(32));
  expect(await version(again)).toBe(1);
  // One custom network for each chain id.
  const add = (key: string) =>
    again.run("INSERT INTO networks (key, chain_id, name, native_symbol, native_name, rpc_urls, color, created_at) VALUES (?, 5, 'n', 'E', 'Ether', '[]', '#000', 1)", [key]);
  await add('a');
  await expect(add('b')).rejects.toThrow(/UNIQUE/);
});

test('both databases keep temporary files in memory: the ciphers do not encrypt them', async () => {
  const open = files();
  for (const db of [await openWalletDb(open, phrase()), await openAppDb(open, 'bb'.repeat(32))]) {
    expect(Number((await db.all<{ temp_store: number }>('PRAGMA temp_store'))[0]!.temp_store)).toBe(2);
  }
});
