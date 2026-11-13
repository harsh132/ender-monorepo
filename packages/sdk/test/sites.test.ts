// `bun test` in packages/sdk: a public address for each site.
import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { Wallet } from 'ethers';

import { createAccounts, createSites, deriveAccount, openWalletDb, siteKey, type OpenSql, type Sql } from '../src';

/** bun:sqlite as the SQL port, one database for each name and key. */
const memorySql = (): OpenSql => {
  const files = new Map<string, Database>();
  return async (name, key) => {
    if (!files.has(`${name}:${key}`)) files.set(`${name}:${key}`, new Database(':memory:'));
    const db = files.get(`${name}:${key}`)!;
    const sql: Sql = {
      exec: async (s) => void db.exec(s),
      run: async (s, p = []) => void db.query(s).run(...(p as never[])),
      all: async (s, p = []) => db.query(s).all(...(p as never[])) as never,
      close: async () => {},
    };
    return sql;
  };
};

/** Anvil's phrase, and the site addresses that Canon's code gives for it (`dappKeyFor`, `appPath`, `dappPurposeId`). */
const WORDS = 'test test test test test test test test test test test junk';
const CANON = [
  { url: 'https://app.uniswap.org/swap', key: 'app.uniswap.org', address: '0x53fb473e2b64c7fd1c06d20f85047665de9696b0' },
  { url: 'http://localhost:5173', key: 'http://localhost:5173', address: '0x5880ae9651b1959ca7fa457b60079d1e4995a02a' },
  {
    url: 'https://dweb.link/ipfs/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi/x',
    key: 'dweb.link/ipfs/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
    address: '0xe937f7adeeb63a40661418aa14b4177050bb7fd6',
  },
];

const open = async (openSql = memorySql(), words = WORDS) => {
  const sites = createSites();
  const db = await openWalletDb(openSql, words);
  await sites.open(db, words);
  return { sites, db, openSql };
};

test("sites: a site's key is its full host; https, a default port and the path go", () => {
  expect(siteKey('https://App.Uniswap.org:443/swap?x=1')).toBe('app.uniswap.org');
  expect(siteKey('https://uniswap.org')).toBe('uniswap.org');
  expect(siteKey('http://localhost:80/')).toBe('http://localhost');
  expect(siteKey('https://example.com:8443')).toBe('example.com:8443');
  expect(siteKey('ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi/index.html')).toBe('ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi');
  expect(siteKey('https://dweb.link/ipfs/ab')).toBe('dweb.link');
  expect(siteKey('not a url')).toBeNull();
  expect(siteKey('')).toBeNull();
});

test("sites: each site gets Canon's address for the phrase, and the same one at its next connect", async () => {
  const { sites } = await open();
  for (const c of CANON) {
    expect(sites.preview(c.url)).toEqual({ origin: c.key, address: c.address, known: false });
    const site = await sites.connect(c.url, { name: 'A site', verification: 'BROWSER' });
    expect(site).toMatchObject({ origin: c.key, address: c.address, connected: true, verification: 'BROWSER' });
    expect(sites.signer(c.key).address.toLowerCase()).toBe(c.address);
  }
  // Two sites, two addresses; none is in the address book.
  expect(new Set(sites.getState().sites.map((s) => s.address)).size).toBe(3);

  // A disconnect keeps the address; the next connect gives it again, with the new metadata.
  await sites.disconnect('app.uniswap.org');
  expect(sites.getState().sites.find((s) => s.origin === 'app.uniswap.org')?.connected).toBe(false);
  expect(() => sites.signer('app.uniswap.org')).toThrow('That site is not connected.');
  expect(sites.preview('https://app.uniswap.org')).toEqual({ origin: 'app.uniswap.org', address: CANON[0]!.address, known: true });
  const again = await sites.connect('https://app.uniswap.org/', { name: 'Uniswap', verification: 'VALID' });
  expect(again).toMatchObject({ address: CANON[0]!.address, name: 'Uniswap', verification: 'VALID', connected: true });
  expect(sites.getState().sites[0]!.origin).toBe('app.uniswap.org');
});

test('sites: the bindings stay after a lock, and the address book does not list site addresses', async () => {
  const { sites, db, openSql } = await open();
  await sites.connect(CANON[0]!.url, { verification: 'UNKNOWN' });
  await sites.connect(CANON[1]!.url, { verification: 'BROWSER' });
  await sites.disconnect(CANON[1]!.key);
  const accounts = createAccounts();
  await accounts.open(db, WORDS);
  expect(accounts.getState().accounts).toEqual([]);
  await sites.close();
  expect(sites.getState()).toEqual({ phase: 'locked', sites: [], error: null });
  expect(() => sites.signer(CANON[0]!.key)).toThrow('Unlock the wallet first.');
  expect(sites.preview(CANON[0]!.url)).toBeNull();

  await sites.open(await openWalletDb(openSql, WORDS), WORDS);
  expect(sites.getState().sites.map((s) => [s.origin, s.address, s.connected])).toEqual([
    [CANON[1]!.key, CANON[1]!.address, false],
    [CANON[0]!.key, CANON[0]!.address, true],
  ]);
  expect(sites.signer(CANON[0]!.key).address.toLowerCase()).toBe(CANON[0]!.address);
});

test("sites: an address that a row has already is never given again; a site's words are cut", async () => {
  const { sites, db } = await open();
  // As if a site with this key had been bound and its binding deleted: its address row stays.
  await db.run(`INSERT INTO wallets (address, kind, derivation_index, label, auto_shield, created_at, archived_at, metadata) VALUES (?, 'public', NULL, 'old', 0, 1, NULL, '{}')`, [CANON[0]!.address]);
  await sites.close();
  await sites.open(db, WORDS);
  const next = sites.preview(CANON[0]!.url)!;
  expect(next.address).not.toBe(CANON[0]!.address);
  const site = await sites.connect(CANON[0]!.url, { name: 'x'.repeat(500), iconUri: 'data:'.padEnd(5000, 'a'), verification: 'UNKNOWN' });
  expect(site.address).toBe(next.address);
  expect(site.name).toHaveLength(100);
  expect(site.iconUri).toHaveLength(2048);
});

test('sites: refusals, and two first contacts at once take two addresses', async () => {
  const { sites } = await open(memorySql(), Wallet.createRandom().mnemonic!.phrase);
  await expect(sites.connect('nope', { verification: 'BROWSER' })).rejects.toThrow('That is not a site.');
  await expect(sites.connect('https://a.example', { verification: 'TRUSTED' as never })).rejects.toThrow('That is not a verification.');
  await expect(sites.disconnect('b.example')).rejects.toThrow('That site is not connected.');
  const [a, b] = await Promise.all([sites.connect('https://a.example', { verification: 'BROWSER' }), sites.connect('https://b.example', { verification: 'BROWSER' })]);
  expect(a.address).not.toBe(b.address);
  // The same site twice at once: one binding, one address.
  const [c, d] = await Promise.all([sites.connect('https://c.example', { verification: 'BROWSER' }), sites.connect('https://c.example/x', { verification: 'BROWSER' })]);
  expect(c.address).toBe(d.address);
  expect(sites.getState().sites).toHaveLength(3);
  await sites.close();
  await expect(sites.connect('https://a.example', { verification: 'BROWSER' })).rejects.toThrow('Unlock the wallet first.');
});

test('sites: a binding that an earlier build made to an address-book row keeps that address', async () => {
  const { sites, db } = await open();
  const index0 = deriveAccount(WORDS, 0).address.toLowerCase();
  const stranger = Wallet.createRandom().address.toLowerCase();
  await db.run(`INSERT INTO wallets (address, kind, derivation_index, label, auto_shield, created_at, archived_at, metadata) VALUES (?, 'public', 0, 'Main', 0, 1, NULL, '{}')`, [index0]);
  await db.run(`INSERT INTO wallets (address, kind, derivation_index, label, auto_shield, created_at, archived_at, metadata) VALUES (?, 'public', NULL, 'x', 0, 1, NULL, '{}')`, [stranger]);
  for (const [origin, address] of [['legacy.example', index0], ['nokey.example', stranger]]) {
    await db.run(`INSERT INTO dapps (origin, wallet_address, name, icon_uri, verification, first_seen_at, last_seen_at, metadata) VALUES (?, ?, NULL, NULL, 'VALID', 1, 2, '{}')`, [origin, address]);
  }
  await sites.close();
  await sites.open(db, WORDS);
  expect(sites.preview('https://legacy.example')).toEqual({ origin: 'legacy.example', address: index0, known: true });
  const again = await sites.connect('https://legacy.example', { verification: 'BROWSER' });
  expect(again.address).toBe(index0);
  expect(sites.signer('legacy.example').address.toLowerCase()).toBe(index0);
  // An address with no known path keeps its binding too; it has no signer.
  expect((await sites.connect('https://nokey.example', { verification: 'BROWSER' })).address).toBe(stranger);
  expect(() => sites.signer('nokey.example')).toThrow("This wallet has no key for that site's address.");
  expect(await db.all('SELECT origin, wallet_address FROM dapps ORDER BY origin')).toEqual([
    { origin: 'legacy.example', wallet_address: index0 },
    { origin: 'nokey.example', wallet_address: stranger },
  ]);
});
