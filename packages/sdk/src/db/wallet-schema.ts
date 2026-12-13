import type { Migration } from './migrate';

/**
 * The wallet database: everything that needs the recovery phrase. It is keyed from the phrase
 * (`walletDbKey`), so nothing opens it without the user. The network list and the preferences are
 * in `./app-schema.ts`, because they are read before any unlock.
 *
 * Step 2 is Ender's schema (`src/lib/db/schema.ts` in ender-wallet, its v3 and v4), with its
 * reasons kept beside each table. Ender's carry-over from its v2 storage is not here: this product
 * has no v2 data.
 *
 * Money is TEXT. Balances exceed 2^53 at 18 decimals and SQLite has no decimal type, so amounts
 * are decimal strings, parsed to bigint above this layer. They cannot be sorted or summed in SQL
 * (`'9' > '10'`), and nothing needs that.
 */

/** The proof-of-concept tables. They shipped first, so they stay step 1. */
const POC_TABLES = `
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
`;

const ENDER_TABLES = `
-- Every address this wallet owns, public and shielded in one table: balances, transactions and
-- dApp bindings all want to name "an address I own" without caring which kind it is.
--
-- The file is encrypted on every platform, so a locked wallet discloses neither the addresses
-- nor the labels.
CREATE TABLE IF NOT EXISTS wallets (
  address          TEXT PRIMARY KEY NOT NULL,
  kind             TEXT NOT NULL CHECK (kind IN ('public', 'shielded')),
  -- HD index within m/44'/60'/0'/0. NULL for shielded, which is derived differently and is a
  -- singleton.
  derivation_index INTEGER,
  label            TEXT NOT NULL,
  auto_shield      INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL,
  -- Archiving is a state, not a second table: a separate archive would force a UNION on every
  -- read and strand the rows that point at this one.
  archived_at      INTEGER,
  metadata         TEXT NOT NULL DEFAULT '{}'
);

-- Partial, so a shielded row's NULL index does not collide with another's. Handing a live index to
-- two labels would point two names at one on-chain address.
CREATE UNIQUE INDEX IF NOT EXISTS wallets_derivation
  ON wallets (derivation_index) WHERE derivation_index IS NOT NULL;

CREATE INDEX IF NOT EXISTS wallets_live
  ON wallets (created_at DESC) WHERE archived_at IS NULL;

-- Token metadata, kept out of balances: inlined into every balance row, the same USDC would get a
-- different name for each address the moment one refresh disagreed with another.
CREATE TABLE IF NOT EXISTS tokens (
  chain_id   INTEGER NOT NULL,
  -- 'native' sentinel, not NULL: this column is half of a primary key, and SQLite does not treat
  -- NULLs as equal, so a nullable one would let the same native asset be inserted twice.
  address    TEXT NOT NULL,
  symbol     TEXT NOT NULL,
  name       TEXT NOT NULL,
  decimals   INTEGER NOT NULL,
  logo_uri   TEXT,
  metadata   TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (chain_id, address)
);

-- Public balances. Private balances, which RAILGUN splits into buckets (spendable, pending and
-- others), are in private_balances (step 1).
CREATE TABLE IF NOT EXISTS balances (
  -- Deliberately no reference to wallets. Balances are cached against the account that signs, which
  -- is derived from the phrase whether or not the address book has a row for it.
  wallet_address TEXT    NOT NULL,
  chain_id       INTEGER NOT NULL,
  token_address  TEXT    NOT NULL,
  raw            TEXT    NOT NULL,
  fetched_at     INTEGER NOT NULL,
  PRIMARY KEY (wallet_address, chain_id, token_address),
  FOREIGN KEY (chain_id, token_address) REFERENCES tokens(chain_id, address)
);

CREATE INDEX IF NOT EXISTS balances_by_wallet ON balances (wallet_address, chain_id);

-- Not a cache. Nothing else on this device records that this wallet broadcast anything (there is
-- no indexer and no explorer call), so a row lost here is history lost.
CREATE TABLE IF NOT EXISTS transactions (
  id             TEXT PRIMARY KEY NOT NULL,
  chain_id       INTEGER NOT NULL,
  hash           TEXT NOT NULL,
  -- Same reason as balances: no reference to wallets.
  wallet_address TEXT NOT NULL,
  kind           TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'failed')),
  to_address     TEXT,
  submitted_at   INTEGER NOT NULL,
  confirmed_at   INTEGER,
  block_number   INTEGER,
  source         TEXT NOT NULL DEFAULT 'local',
  metadata       TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS transactions_feed
  ON transactions (wallet_address, submitted_at DESC);
CREATE INDEX IF NOT EXISTS transactions_chain
  ON transactions (chain_id, block_number);
-- Partial: the watcher asks only for what is still in flight.
CREATE INDEX IF NOT EXISTS transactions_pending
  ON transactions (submitted_at) WHERE status = 'pending';

-- Split from transactions because a swap is one transaction and two asset legs.
CREATE TABLE IF NOT EXISTS transaction_assets (
  tx_id         TEXT    NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  leg           INTEGER NOT NULL,
  direction     TEXT    NOT NULL CHECK (direction IN ('in', 'out')),
  chain_id      INTEGER NOT NULL,
  -- 'native' sentinel, matching tokens.address. No foreign key: a transaction can move an asset
  -- that this wallet never held, and refusing to record history over a missing metadata row
  -- would lose the more important fact.
  token_address TEXT    NOT NULL,
  symbol        TEXT    NOT NULL,
  decimals      INTEGER NOT NULL,
  amount        TEXT    NOT NULL,
  PRIMARY KEY (tx_id, leg)
);

-- One address for each dApp. Many origins may resolve to one wallet (app.uniswap.org and
-- uniswap.org); one origin never resolves to two, hence origin as the key. Origins are stored in
-- the clear: inside an encrypted database, hashing them buys nothing.
--
-- This one does reference wallets: a binding to an address the book does not know is meaningless,
-- and the binding flow creates the address itself.
CREATE TABLE IF NOT EXISTS dapps (
  origin         TEXT PRIMARY KEY NOT NULL,
  wallet_address TEXT NOT NULL REFERENCES wallets(address) ON DELETE CASCADE,
  name           TEXT,
  icon_uri       TEXT,
  verification   TEXT NOT NULL,
  first_seen_at  INTEGER NOT NULL,
  last_seen_at   INTEGER NOT NULL,
  metadata       TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS dapps_by_wallet ON dapps (wallet_address);

-- The NFTs that the wallet's addresses hold: nfts.ts finds them in the chains' own logs, not with an
-- indexer, which learns the addresses. fetched_at 0: the metadata did not come yet.
CREATE TABLE IF NOT EXISTS nfts (
  chain_id       INTEGER NOT NULL,
  contract       TEXT NOT NULL,
  token_id       TEXT NOT NULL,
  wallet_address TEXT NOT NULL,
  standard       TEXT NOT NULL CHECK (standard IN ('erc721', 'erc1155')),
  name           TEXT,
  image_url      TEXT,
  collection     TEXT,
  balance        TEXT NOT NULL,
  fetched_at     INTEGER NOT NULL,
  PRIMARY KEY (chain_id, contract, token_id, wallet_address)
);

CREATE INDEX IF NOT EXISTS nfts_by_wallet ON nfts (wallet_address, chain_id);

-- The dApp browser's history and bookmarks. In the wallet database, not the app one: a list of the
-- dApps someone visits is a profile of what they hold and do, so it must need the phrase, and a
-- wallet reset must destroy it. One row for each visit, so "what did I open last Tuesday" has an
-- answer. origin is not a foreign key to dapps: visiting a site is not connecting to it.
CREATE TABLE IF NOT EXISTS browser_history (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  origin     TEXT NOT NULL,
  url        TEXT NOT NULL,
  title      TEXT,
  visited_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS browser_history_by_time ON browser_history (visited_at DESC);
CREATE INDEX IF NOT EXISTS browser_history_by_origin ON browser_history (origin, visited_at DESC);

-- Keyed by the full URL: a bookmark is a page. position is a user-chosen order, so the list does
-- not reshuffle when a title changes.
CREATE TABLE IF NOT EXISTS browser_bookmarks (
  url        TEXT PRIMARY KEY NOT NULL,
  origin     TEXT NOT NULL,
  title      TEXT,
  created_at INTEGER NOT NULL,
  position   INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS browser_bookmarks_by_position ON browser_bookmarks (position);
`;

// WalletConnect's key-value store (`createWalletConnect`): its keys, pairings and sessions, in the
// encrypted wallet database, so that none is readable while the wallet is locked. value is its own
// encoding (safe-json). walletconnect_requests: the ID of each request that a client got, so that a
// request that comes again after a lock is refused, not run two times (kept 30 days).
const WALLETCONNECT_TABLE = `
CREATE TABLE IF NOT EXISTS walletconnect (
  key   TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS walletconnect_requests (
  id      INTEGER PRIMARY KEY NOT NULL,
  seen_at INTEGER NOT NULL
);
`;

export const WALLET_MIGRATIONS: readonly Migration[] = [
  { to: 1, describe: 'proof of concept: meta and private balances', up: (db) => db.exec(POC_TABLES) },
  { to: 2, describe: 'Ender: address book, tokens, balances, transactions, dApps, NFTs, browser', up: (db) => db.exec(ENDER_TABLES) },
  { to: 3, describe: "WalletConnect's store", up: (db) => db.exec(WALLETCONNECT_TABLE) },
];
