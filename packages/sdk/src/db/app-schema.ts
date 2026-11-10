import type { Migration } from './migrate';

/**
 * The app database: what must be readable before the wallet is unlocked (the network list and
 * the preferences). Ender's `src/lib/db/app-schema.ts`. Its key does not come from the phrase:
 * the host gives it (on mobile, a random key in the Keychain or Keystore). Nothing secret belongs
 * here on that basis.
 */
const APP_TABLES = `
-- User-added networks, merged into the built-in registry at boot. Built-ins are not stored: they
-- are compiled in, and a copy on disk would be a second source of truth.
CREATE TABLE IF NOT EXISTS networks (
  key             TEXT PRIMARY KEY NOT NULL,
  chain_id        INTEGER NOT NULL UNIQUE,
  name            TEXT NOT NULL,
  short_name      TEXT,
  native_symbol   TEXT NOT NULL,
  native_name     TEXT NOT NULL,
  native_decimals INTEGER NOT NULL DEFAULT 18,
  -- JSON array, in failover order. Nothing queries one URL on its own.
  rpc_urls        TEXT NOT NULL,
  -- '' means "no explorer", so that stays one case.
  block_explorer  TEXT NOT NULL DEFAULT '',
  color           TEXT NOT NULL,
  is_testnet      INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL
);

-- Preferences. Key and value rather than columns: they have nothing in common but their lifetime,
-- and a column for each would be a migration for each.
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
);
`;

export const APP_MIGRATIONS: readonly Migration[] = [{ to: 1, describe: 'networks and settings', up: (db) => db.exec(APP_TABLES) }];
