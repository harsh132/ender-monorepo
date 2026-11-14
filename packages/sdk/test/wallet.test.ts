// `bun test` in packages/sdk: createWallet wires every service, and its session opens and closes them.
import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { Wallet } from 'ethers';

import { createWallet, type Engine, type EngineEvent, type OpenSql, type SecretStore, type Sql } from '../src';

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
const memorySecrets = (): SecretStore => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k) ?? null, set: async (k, v) => void map.set(k, v), delete: async (k) => void map.delete(k) };
};
/** An engine that answers each command with nothing (a wallet for `createWallet`). */
const quietEngine = (): Engine => {
  const listeners = new Set<(e: EngineEvent) => void>();
  return {
    send: async <T>(c: Parameters<Engine['send']>[0]): Promise<T> => (c.type === 'createWallet' || c.type === 'loadWallet' ? ({ id: 'w', railgunAddress: '0zk' } as T) : (null as T)),
    onEvent: (l) => (listeners.add(l), () => listeners.delete(l)),
    restart: () => {},
  };
};
const until = async (check: () => boolean) => {
  for (let i = 0; i < 400 && !check(); i++) await Bun.sleep(10);
  expect(check()).toBe(true);
};

test("wallet: createWallet wires every service; its session opens the wallet's services at the unlock and closes them at the lock", async () => {
  const w = createWallet({ engine: quietEngine(), secrets: memorySecrets(), openSql: memorySql(), deleteSql: async () => {} });
  const wallet = [w.accounts, w.sites, w.tokens, w.balances, w.publicBalances, w.tokenDiscovery, w.send, w.siteRequests, w.spend, w.browser];
  const phases = () => wallet.map((s) => s.getState().phase);
  expect(phases().every((p) => p === 'locked')).toBe(true);
  // No WalletConnect without its options; the app database's services, for a host that opens it itself.
  expect(w.walletConnect).toBeNull();
  expect(w.app).toEqual([w.networks, w.transport, w.walletName]);
  expect(typeof w.batch.preview).toBe('function');
  expect(typeof w.publicSwap.preview).toBe('function');
  await w.vault.load();
  await w.vault.create(Wallet.createRandom().mnemonic!.phrase, 'correct Horse 9');
  await until(() => w.session.getState().status === 'open');
  // Each one opened with the wallet database. With no `appKey`, the network list stays closed: the host opens it.
  expect([w.accounts, w.sites, w.tokens, w.send, w.siteRequests, w.spend, w.browser].map((s) => s.getState().phase)).toEqual(Array(7).fill('ready'));
  expect(phases().includes('locked')).toBe(false);
  expect(w.networks.getState().phase).toBe('closed');
  w.vault.lock();
  await until(() => w.session.getState().status === 'locked' && phases().every((p) => p === 'locked'));
}, 60_000);

test('wallet: WalletConnect only with its options', () => {
  const w = createWallet({ engine: quietEngine(), secrets: memorySecrets(), openSql: memorySql(), deleteSql: async () => {}, walletConnect: { projectId: 'x', metadata: { name: 'n', description: 'd', url: 'https://example.org', icons: [] } } });
  expect(w.walletConnect?.getState().phase).toBe('off');
});
