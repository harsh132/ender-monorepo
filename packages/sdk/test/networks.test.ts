// `bun test` in packages/sdk: the network list, the app database's key, and the session's app database.
import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { Wallet } from 'ethers';

import {
  APP_DB_KEY,
  BUILT_IN_NETWORKS,
  nativeAsset,
  nativeUnitPrice,
  SETTING,
  appDbKeyFrom,
  appDbKeyFromPhrase,
  colorForChainId,
  createNetworks,
  createSession,
  openAppDb,
  shownNetworks,
  writeSetting,
  type AppService,
  type NetworkDraft,
  type OpenSql,
  type SecretStore,
  type Sql,
  type VaultService,
  type VaultState,
  mergeChainDirectory,
  probeRpc,
  supportsScanRpc,
  searchChainDirectory,
  verifyRpcs,
} from '../src';

/** bun:sqlite as the SQL port, one database for each name and key. */
const memorySql = (ctl: { fail?: RegExp; opened: string[]; closes: number } = { opened: [], closes: 0 }): OpenSql => {
  const files = new Map<string, Database>();
  return async (name, key) => {
    ctl.opened.push(`${name}:${key}`);
    if (!files.has(`${name}:${key}`)) files.set(`${name}:${key}`, new Database(':memory:'));
    const db = files.get(`${name}:${key}`)!;
    const sql: Sql = {
      exec: async (s) => void db.exec(s),
      run: async (s, p = []) => {
        if (ctl.fail?.test(s)) throw new Error('disk full');
        db.query(s).run(...(p as never[]));
      },
      all: async (s, p = []) => db.query(s).all(...(p as never[])) as never,
      close: async () => void (ctl.closes += 1),
    };
    return sql;
  };
};

const KEY = 'aa'.repeat(32);
/** The RPC check, for networks whose RPCs are made up: it passes (the real one has its own test). */
const ok = async () => {};

const draft = (over: Partial<NetworkDraft> = {}): NetworkDraft => ({
  chainId: 84532,
  name: 'Base Sepolia',
  nativeCurrency: { symbol: 'ETH', name: 'Ether', decimals: 18 },
  rpcUrls: ['https://sepolia.base.org'],
  blockExplorer: 'https://sepolia.basescan.org/',
  isTestnet: true,
  ...over,
});

test('networks: the built-ins before the open, Sepolia active, and no change until the open', async () => {
  const networks = createNetworks({ showTestnets: true, probe: ok });
  expect(networks.getState().phase).toBe('closed');
  expect(networks.getState().networks.map((n) => n.key)).toEqual(['ethereum', 'arbitrum', 'polygon', 'bsc', 'sepolia']);
  expect(networks.getState().active?.key).toBe('sepolia');
  await expect(networks.select('arbitrum')).rejects.toThrow('not open');
});

test('networks: the choice and the added networks stay after a close; a removed active network gives Sepolia', async () => {
  const openSql = memorySql();
  const networks = createNetworks({ showTestnets: true, probe: ok });
  await networks.open(await openAppDb(openSql, KEY));
  expect(networks.getState()).toMatchObject({ phase: 'ready', error: null });
  await networks.select('arbitrum');
  const added = await networks.add(draft());
  expect(added).toMatchObject({ key: 'custom-84532', shortName: 'Base Sepolia', blockExplorer: 'https://sepolia.basescan.org', builtIn: false });
  expect(added.color).toMatch(/^hsl\(/);
  expect(networks.getState().active?.key).toBe('arbitrum');
  await networks.close();
  expect(networks.getState()).toMatchObject({ phase: 'closed', active: { key: 'sepolia' } });
  expect(networks.getState().networks).toHaveLength(5);

  await networks.open(await openAppDb(openSql, KEY));
  expect(networks.getState().active?.key).toBe('arbitrum');
  expect(networks.getState().networks.at(-1)).toEqual(added);
  await networks.select('custom-84532');
  await networks.remove('custom-84532');
  expect(networks.getState().active?.key).toBe('sepolia');
  await networks.close();
  await networks.open(await openAppDb(openSql, KEY));
  expect(networks.getState().active?.key).toBe('sepolia');
  expect(networks.getState().networks).toHaveLength(5);
});

test('networks: the testnet setting starts at the host default, and the choice of the user stays after a close', async () => {
  const openSql = memorySql();
  expect(createNetworks({ probe: ok }).getState().showTestnets).toBe(false);
  const networks = createNetworks({ showTestnets: true, probe: ok });
  await expect(networks.setShowTestnets(false)).rejects.toThrow('not open');
  await networks.open(await openAppDb(openSql, KEY));
  expect(networks.getState().showTestnets).toBe(true);
  expect(shownNetworks(networks.getState()).map((n) => n.key)).toEqual(['ethereum', 'arbitrum', 'polygon', 'bsc', 'sepolia']);
  await networks.add(draft());
  await networks.setShowTestnets(false);
  // Sepolia and the added Base Sepolia are testnets.
  expect(shownNetworks(networks.getState()).map((n) => n.key)).toEqual(['ethereum', 'arbitrum', 'polygon', 'bsc']);
  await networks.close();
  expect(networks.getState().showTestnets).toBe(true);

  // The stored choice wins over the host default.
  await networks.open(await openAppDb(openSql, KEY));
  expect(networks.getState().showTestnets).toBe(false);
});

test('a pre-added network keeps its identity and host settings until an RPC replacement is checked', async () => {
  const openSql = memorySql();
  const db = await openAppDb(openSql, KEY);
  const asked: string[] = [];
  const networks = createNetworks({
    rpcOverrides: { ethereum: ['https://host.example/host-key'] },
    probe: async (url, id) => {
      asked.push(url);
      if (id !== 1 || url.includes('wrong')) throw new Error('wrong chain');
    },
  });
  await networks.open(db);
  const original = networks.getState().active!;
  const rename = { ...original, name: 'Mine', rpcUrls: [] };
  const renamed = await networks.update('ethereum', rename);
  expect(renamed).toMatchObject({ name: 'Mine', key: 'ethereum', builtIn: true, rpcUrls: original.rpcUrls });
  expect(asked).toEqual([]);
  expect(JSON.stringify(await db.all('SELECT * FROM networks'))).not.toContain('host-key');
  await networks.close();
  await networks.open(db);
  expect(networks.getState().active).toEqual(renamed);
  await expect(networks.update('ethereum', { ...rename, rpcUrls: ['https://wrong.example'] })).rejects.toThrow('wrong chain');
  expect(networks.getState().active).toEqual(renamed);
  const edited = await networks.update('ethereum', { ...rename, rpcUrls: ['https://user.example/rpc'] });
  expect(asked).toEqual(['https://wrong.example', 'https://user.example/rpc']);
  expect(edited.scanRpcUrls).toBeUndefined();
  await networks.close();
  await networks.open(db);
  expect(networks.getState().active).toEqual(edited);
  await networks.restore('ethereum');
  expect(networks.getState().active).toEqual(original);
});

test('removing every network, restoring defaults and re-adding by ID survive reopen', async () => {
  const networks = createNetworks({ probe: ok });
  const db = await openAppDb(memorySql(), KEY);
  await networks.open(db);
  const originals = networks.getState().networks;
  for (const n of originals) await networks.remove(n.key);
  expect(networks.getState().active).toBeNull();
  await networks.close();
  await networks.open(db);
  expect(networks.getState().networks).toEqual([]);
  await networks.restore('sepolia');
  expect(networks.getState().active).toBeNull();
  const eth = await networks.add({ ...originals[0]!, name: 'My Ethereum' });
  expect(eth).toMatchObject({ key: 'ethereum', builtIn: true });
  await networks.close();
  await networks.open(db);
  expect(networks.getState().active).toEqual(eth);
  expect(shownNetworks(networks.getState())).toHaveLength(1);
});

test('changing a chain ID needs a new RPC, never transfers capabilities and never partially saves', async () => {
  const ctl = { opened: [] as string[], closes: 0, fail: undefined as RegExp | undefined };
  const networks = createNetworks({ probe: ok });
  const db = await openAppDb(memorySql(ctl), KEY);
  await networks.open(db);
  await networks.select('polygon');
  await expect(networks.update('polygon', draft({ rpcUrls: [] }))).rejects.toThrow('at least one RPC');
  await expect(networks.update('polygon', draft({ chainId: 1 }))).rejects.toThrow('already in the list');
  const custom = await networks.update('polygon', draft({ isTestnet: false }));
  expect(custom).toMatchObject({ key: 'custom-84532', builtIn: false });
  expect(networks.getState().active).toEqual(custom);
  ctl.fail = /^INSERT INTO networks/;
  await expect(networks.update(custom.key, { ...custom, name: 'Failed' })).rejects.toThrow('disk full');
  ctl.fail = undefined;
  await networks.close();
  await networks.open(db);
  expect(networks.getState().active).toEqual(custom);
  expect(networks.getState().networks.some((n) => n.key === 'polygon')).toBe(false);
  await networks.restore('polygon');
  expect(networks.getState().networks.find((n) => n.key === 'polygon')?.scanRpcUrls?.length).toBeGreaterThan(0);
});

test('networks: a new network is checked', async () => {
  const networks = createNetworks({ probe: ok });
  await networks.open(await openAppDb(memorySql(), KEY));
  const refused = async (over: Partial<NetworkDraft>, message: string) => expect(networks.add(draft(over))).rejects.toThrow(message);
  await refused({ chainId: 1 }, 'already in the list: Ethereum Mainnet');
  await refused({ chainId: 0 }, 'whole number above 0');
  await refused({ chainId: 1.5 }, 'whole number above 0');
  await refused({ name: '  ' }, '1 to 64 characters');
  await refused({ nativeCurrency: { symbol: '', name: 'x', decimals: 18 } }, 'symbol');
  await refused({ nativeCurrency: { symbol: 'X', name: 'x', decimals: 99 } }, 'decimals');
  await refused({ rpcUrls: [] }, 'at least one RPC URL');
  await refused({ rpcUrls: ['http://rpc.example.com'] }, 'Not an HTTPS URL');
  await refused({ rpcUrls: ['https://user:pass@rpc.example.com'] }, 'Not an HTTPS URL');
  await refused({ rpcUrls: ['javascript:alert(1)'] }, 'Not an HTTPS URL');
  await refused({ blockExplorer: 'http://scan.example.com' }, 'Not an HTTPS URL');
  // A node on this machine may use plain HTTP.
  expect((await networks.add(draft({ chainId: 31337, rpcUrls: ['http://127.0.0.1:8545'], blockExplorer: '' }))).key).toBe('custom-31337');
  await networks.remove('sepolia');
  expect(networks.getState().networks.some((n) => n.key === 'sepolia')).toBe(false);
  await expect(networks.remove('custom-1')).rejects.toThrow('not in the list');
  await expect(networks.select('nowhere')).rejects.toThrow('not in the list');
});

test('networks: a chain ID that the list has is refused before its RPC is asked', async () => {
  const asked: string[] = [];
  const networks = createNetworks({ probe: async (url) => void asked.push(url) });
  await networks.open(await openAppDb(memorySql(), KEY));
  await expect(networks.add(draft({ chainId: 1, rpcUrls: ['https://rpc.example.com/a-key'] }))).rejects.toThrow('Chain ID 1 is already in the list: Ethereum Mainnet.');
  expect(asked).toEqual([]);
});

test('networks: a failed write changes nothing', async () => {
  const ctl = { opened: [] as string[], closes: 0, fail: undefined as RegExp | undefined };
  const networks = createNetworks({ showTestnets: true, probe: ok });
  await networks.open(await openAppDb(memorySql(ctl), KEY));
  await networks.add(draft());
  await networks.select('custom-84532');
  ctl.fail = /^(INSERT|DELETE)/;
  const before = networks.getState();
  await expect(networks.select('polygon')).rejects.toThrow('disk full');
  await expect(networks.add(draft({ chainId: 10 }))).rejects.toThrow('disk full');
  await expect(networks.remove('custom-84532')).rejects.toThrow('disk full');
  expect(networks.getState()).toBe(before);
});

test('networks: host RPCs replace a built-in\'s, and an unknown stored key or a damaged row is left out', async () => {
  const openSql = memorySql();
  const db = await openAppDb(openSql, KEY);
  await writeSetting(db, SETTING.activeNetwork, 'base');
  await db.run(
    `INSERT INTO networks (key, chain_id, name, native_symbol, native_name, rpc_urls, color, created_at)
     VALUES ('custom-5', 5, 'Broken', 'ETH', 'Ether', 'not json', '#000', 1)`,
  );
  const networks = createNetworks({ showTestnets: true, probe: ok, rpcOverrides: { sepolia: ['https://rpc.ankr.com/eth_sepolia/k'] } });
  await networks.open(db);
  expect(networks.getState().active).toMatchObject({ key: 'sepolia', rpcUrls: ['https://rpc.ankr.com/eth_sepolia/k'] });
  expect(networks.getState().networks.map((n) => n.key)).toEqual(['ethereum', 'arbitrum', 'polygon', 'bsc', 'sepolia']);
  // Ethereum has RPCs for the scan alone: a host's RPC replaces them too, or the scan would not use it.
  const ethereum = (n: typeof networks) => n.getState().networks.find((x) => x.key === 'ethereum')!;
  expect(ethereum(networks).scanRpcUrls).toEqual(['https://mainnet.gateway.tenderly.co']);
  // One RPC for each scan of a mainnet: an RPC that refuses it can fail it.
  for (const n of networks.getState().networks.filter((x) => !x.isTestnet)) expect([n.key, n.scanRpcUrls?.length]).toEqual([n.key, 1]);
  const keyed = ethereum(createNetworks({ rpcOverrides: { ethereum: ['https://rpc.example/k'] } }));
  expect(keyed.rpcUrls).toEqual(['https://rpc.example/k']);
  expect(keyed.scanRpcUrls).toBeUndefined();
});

test('networks: one that the user added before it was built in becomes the user\'s edit of the built-in one', async () => {
  const openSql = memorySql();
  const db = await openAppDb(openSql, KEY);
  await writeSetting(db, SETTING.activeNetwork, 'custom-56');
  await db.run(
    `INSERT INTO networks (key, chain_id, name, native_symbol, native_name, rpc_urls, color, created_at)
     VALUES ('custom-56', 56, 'My BNB', 'BNB', 'BNB', '["https://bnb.example/k"]', '#000', 1)`,
  );
  const networks = createNetworks({ probe: ok });
  await networks.open(db);
  // Its own RPC stays, for the scan too: no request goes to another one.
  const mine = networks.getState().networks.filter((n) => n.chainId === 56);
  expect(mine).toMatchObject([{ key: 'bsc', name: 'My BNB', rpcUrls: ['https://bnb.example/k'], builtIn: true, userConfigured: true, logBlocks: 1000 }]);
  expect(mine[0]!.scanRpcUrls).toBeUndefined();
  expect(networks.getState().active?.key).toBe('bsc');
  await networks.restore('bsc');
  expect(networks.getState().networks.find((n) => n.key === 'bsc')).toMatchObject({ name: 'BNB Smart Chain', scanRpcUrls: ['https://bsc-rpc.publicnode.com'] });
});

/** A secret store in memory. */
const memoryStore = (): SecretStore & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, get: async (k) => map.get(k) ?? null, set: async (k, v) => void map.set(k, v), delete: async (k) => void map.delete(k) };
};

test('app database key: made once, kept, the same for two first callers; a damaged one stops', async () => {
  const store = memoryStore();
  const [a, b] = await Promise.all([appDbKeyFrom(store), appDbKeyFrom(store)]);
  expect(a).toMatch(/^[0-9a-f]{64}$/);
  expect(b).toBe(a);
  expect(store.map.get(APP_DB_KEY)).toBe(a);

  const damaged = memoryStore();
  damaged.map.set(APP_DB_KEY, 'xyz');
  await expect(appDbKeyFrom(damaged)).rejects.toThrow('damaged');
  expect(damaged.map.get(APP_DB_KEY)).toBe('xyz');
});

/** A vault that the test unlocks and locks. */
const fakeVault = (words: string) => {
  let state = { status: 'locked' } as VaultState;
  const listeners = new Set<() => void>();
  const to = (status: VaultState['status']) => {
    state = { ...state, status };
    listeners.forEach((l) => l());
  };
  const vault = { getState: () => state, subscribe: (l: () => void) => (listeners.add(l), () => listeners.delete(l)), phrase: () => words, takeNew: () => false } as unknown as VaultService;
  return { vault, unlock: () => to('unlocked'), lock: () => to('locked') };
};

test('session: the app database opens at each unlock with the key from the phrase, and closes at each lock', async () => {
  const words = Wallet.createRandom().mnemonic!.phrase;
  const ctl = { opened: [] as string[], closes: 0 };
  const { vault, unlock, lock } = fakeVault(words);
  const networks = createNetworks({ showTestnets: true, probe: ok });
  const seen: unknown[] = [];
  const spy: AppService = { open: async (db) => void seen.push(db), close: () => {} };
  const session = createSession({ vault, deleteSql: async () => {}, openSql: memorySql(ctl), services: [], app: { key: appDbKeyFromPhrase, services: [networks, spy] } });
  unlock();
  await Bun.sleep(10);
  expect(session.getState().status).toBe('open');
  expect(ctl.opened).toEqual([expect.stringMatching(/^wallet:/), `app:${appDbKeyFromPhrase(words)}`]);
  expect(networks.getState().phase).toBe('ready');
  expect(seen).toHaveLength(1);
  await networks.select('polygon');
  lock();
  expect(networks.getState()).toMatchObject({ phase: 'closed', active: { key: 'sepolia' } });
  await Bun.sleep(10);
  expect(ctl.closes).toBe(2);
  unlock();
  await Bun.sleep(10);
  expect(networks.getState().active?.key).toBe('polygon');
});

test('session: an app database that does not open closes the wallet database and shows no key', async () => {
  const words = Wallet.createRandom().mnemonic!.phrase;
  const ctl = { opened: [] as string[], closes: 0 };
  const base = memorySql(ctl);
  const openSql: OpenSql = async (name, key) => {
    if (name === 'app') throw new Error(`bad key ${key}`);
    return base(name, key);
  };
  const { vault, unlock } = fakeVault(words);
  const session = createSession({ vault, deleteSql: async () => {}, openSql, services: [], app: { key: appDbKeyFromPhrase, services: [createNetworks({ probe: ok })] } });
  unlock();
  await Bun.sleep(10);
  expect(session.getState()).toEqual({ status: 'error', error: 'The app database did not open: bad key …' });
  expect(ctl.closes).toBe(1);
});

test('networks: a second open waits for the changes, and the changes after it wait for the read', async () => {
  const openSql = memorySql();
  const networks = createNetworks({ showTestnets: true, probe: ok });
  await networks.open(await openAppDb(openSql, KEY));
  const again = await openAppDb(openSql, KEY);
  const [, added] = await Promise.all([networks.open(again), networks.add(draft())]);
  expect(added.key).toBe('custom-84532');
  expect(networks.getState().phase).toBe('ready');
  expect(networks.getState().networks.map((n) => n.key)).toContain('custom-84532');
  await networks.select('custom-84532');
  expect(networks.getState().active?.key).toBe('custom-84532');
});

test('networks: a URL with a bad host or port is refused, a good one with a port and a path is not', async () => {
  const networks = createNetworks({ probe: ok });
  await networks.open(await openAppDb(memorySql(), KEY));
  for (const url of ['https://%', 'https://[bad', 'https://[::1]:8545', 'https://rpc.example:99999', 'https://rpc.example:0', 'https://-bad.example', 'https:///path', 'https://a b.example'])
    await expect(networks.add(draft({ rpcUrls: [url] }))).rejects.toThrow('Not an HTTPS URL');
  await expect(networks.add(draft({ blockExplorer: 'https://scan.example:70000' }))).rejects.toThrow('Not an HTTPS URL');
  await expect(networks.add(draft({ blockExplorer: 'https://localhost.evil' }))).resolves.toBeDefined();
  await expect(networks.add(draft({ chainId: 5, rpcUrls: ['http://localhost.evil.com'] }))).rejects.toThrow('Not an HTTPS URL');
  expect((await networks.add(draft({ chainId: 6, rpcUrls: ['https://RPC.example.com:8545/v1/key?x=1#y'] }))).rpcUrls).toEqual([
    'https://RPC.example.com:8545/v1/key?x=1#y',
  ]);
});

test('networks: a stored row gets the checks of a new network', async () => {
  const db = await openAppDb(memorySql(), KEY);
  const row = (key: string, chain: number, rpc: string, explorer = '', decimals = 18) =>
    db.run(
      `INSERT INTO networks (key, chain_id, name, native_symbol, native_name, native_decimals, rpc_urls, block_explorer, color, created_at)
       VALUES (?, ?, 'Row', 'ETH', 'Ether', ?, ?, ?, 'red; background: url(x)', 1)`,
      [key, chain, decimals, JSON.stringify([rpc]), explorer],
    );
  await row('custom--2', -2, 'https://ok.example');
  await row('custom-7', 7, 'http://attacker.example');
  await row('custom-8', 8, 'https://ok.example', 'javascript:alert(1)');
  await row('custom-9', 9, 'https://ok.example', '', -1);
  await row('ethereum-2', 10, 'https://ok.example');
  await row('custom-11', 11, 'https://ok.example');
  await writeSetting(db, SETTING.activeNetwork, 'custom-7');
  const networks = createNetworks({ showTestnets: true, probe: ok });
  await networks.open(db);
  const added = networks.getState().networks.filter((n) => !n.builtIn);
  expect(added.map((n) => n.key)).toEqual(['custom-11']);
  expect(added[0]!.color).toBe(colorForChainId(11));
  expect(networks.getState().active?.key).toBe('sepolia');
});

test('networks: with test networks off, a hidden network is never active, and the pick comes back when it shows', async () => {
  const openSql = memorySql();
  const networks = createNetworks({ probe: ok });
  // A new wallet: Sepolia is the default, but it does not show.
  expect(networks.getState().active?.key).toBe('ethereum');
  await networks.open(await openAppDb(openSql, KEY));
  expect(networks.getState().active?.key).toBe('ethereum');
  await expect(networks.select('sepolia')).rejects.toThrow('not in the list');
  await networks.setShowTestnets(true);
  expect(networks.getState().active?.key).toBe('sepolia');
  await networks.select('sepolia');
  await networks.setShowTestnets(false);
  expect(networks.getState().active?.key).toBe('ethereum');
  // The stored pick stays: it shows again with the testnets, also after a close.
  await networks.close();
  await networks.open(await openAppDb(openSql, KEY));
  expect(networks.getState().active?.key).toBe('ethereum');
  await networks.setShowTestnets(true);
  expect(networks.getState().active?.key).toBe('sepolia');
  // An add while the pick is hidden keeps the pick.
  await networks.setShowTestnets(false);
  await networks.add(draft({ chainId: 10, isTestnet: false }));
  await networks.setShowTestnets(true);
  expect(networks.getState().active?.key).toBe('sepolia');
});

test('app database key: a store that does not keep the key is refused', async () => {
  const forgetful: SecretStore = { get: async () => null, set: async () => {}, delete: async () => {} };
  await expect(appDbKeyFrom(forgetful)).rejects.toThrow('did not keep');
});

test('networks: an IPv4 host must be four numbers from 0 to 255, when added and when read back', async () => {
  const db = await openAppDb(memorySql(), KEY);
  const networks = createNetworks({ probe: ok });
  await networks.open(db);
  for (const url of ['https://256.1.1.1', 'https://999.999.999.999', 'https://1.2.3', 'https://01.2.3.4', 'https://1.2.3.4.5', 'https://0x100000000', 'https://0x7f000001', 'https://rpc.0xff', 'https://rpc.0X'])
    await expect(networks.add(draft({ rpcUrls: [url] }))).rejects.toThrow('Not an HTTPS URL');
  expect((await networks.add(draft({ rpcUrls: ['https://10.0.0.1:8545'] }))).rpcUrls).toEqual(['https://10.0.0.1:8545']);
  await db.run(
    `INSERT INTO networks (key, chain_id, name, native_symbol, native_name, rpc_urls, color, created_at)
     VALUES ('custom-12', 12, 'Row', 'ETH', 'Ether', '["https://256.1.1.1"]', '#000', 2)`,
  );
  await db.run(
    `INSERT INTO networks (key, chain_id, name, native_symbol, native_name, rpc_urls, color, created_at)
     VALUES ('custom-13', 13, 'Row', 'ETH', 'Ether', '["https://rpc.0xff"]', '#000', 3)`,
  );
  await networks.close();
  await networks.open(db);
  expect(networks.getState().networks.filter((n) => !n.builtIn).map((n) => n.key)).toEqual(['custom-84532']);
});

test('private scan compatibility checks a 500-block log range and handles refusal', async () => {
  let refuse = false;
  let filter: unknown;
  const server = Bun.serve({ port: 0, fetch: async (req) => {
    const body = await req.json() as { method: string; params: unknown[] };
    if (body.method === 'eth_blockNumber') return Response.json({ result: '0x200' });
    if (body.method !== 'eth_getLogs') return new Response(null, { status: 400 });
    filter = body.params[0];
    return Response.json(refuse ? { error: { message: 'range too large' } } : { result: [] });
  } });
  try {
    const url = `http://127.0.0.1:${server.port}`;
    expect(await supportsScanRpc(url)).toBe(true);
    expect(filter).toMatchObject({ fromBlock: '0xd', toBlock: '0x200' });
    refuse = true;
    expect(await supportsScanRpc(url)).toBe(false);
  } finally {
    server.stop(true);
  }
});

test("networks: a new network's RPCs must answer for its chain ID, or nothing is added", async () => {
  // Local RPCs: one of chain 84532, one of chain 1, one that fails, one that is not JSON-RPC.
  const server = (answer: (body: { method: string }) => Response) =>
    Bun.serve({ port: 0, fetch: async (req) => answer((await req.json()) as { method: string }) });
  const base = server(() => Response.json({ jsonrpc: '2.0', id: 1, result: '0x14a34' }));
  const mainnet = server(() => Response.json({ jsonrpc: '2.0', id: 1, result: '0x1' }));
  const broken = server(() => new Response('no', { status: 500 }));
  const html = server(() => new Response('<html>'));
  const url = (s: { port: number | undefined }) => `http://127.0.0.1:${s.port}`;
  try {
    await expect(probeRpc(url(base), 84532)).resolves.toBeUndefined();
    await expect(probeRpc(url(mainnet), 84532)).rejects.toThrow(`${url(mainnet)} is an RPC of chain ID 1, not 84532.`);
    await expect(probeRpc(url(broken), 84532)).rejects.toThrow('answered HTTP 500');
    await expect(probeRpc(url(html), 84532)).rejects.toThrow('did not answer with JSON-RPC');
    await expect(probeRpc('http://127.0.0.1:1', 84532)).rejects.toThrow('did not answer');
    // `networks.add` checks each RPC with it: one wrong RPC, and nothing is added.
    const networks = createNetworks();
    await networks.open(await openAppDb(memorySql(), KEY));
    await expect(networks.add(draft({ rpcUrls: [url(base), url(mainnet)] }))).rejects.toThrow('is an RPC of chain ID 1');
    expect(networks.getState().networks.some((n) => n.chainId === 84532)).toBe(false);
    expect((await networks.add(draft({ rpcUrls: [url(base)] }))).chainId).toBe(84532);
    // The directory's RPCs: the first that answer for the chain, one at a time, at most `stopAfter`.
    const candidates = [mainnet, base, broken, base].map((s) => ({ url: url(s), tracking: 'none' as const }));
    const found = await verifyRpcs(candidates, 84532, 1);
    expect(found.healthy).toEqual([candidates[1]!]);
    expect(found.failures).toEqual([`${url(mainnet)} is an RPC of chain ID 1, not 84532.`]);
    expect((await verifyRpcs(candidates, 84532, 2, 3)).healthy).toEqual([candidates[1]!]);
  } finally {
    for (const s of [base, mainnet, broken, html]) s.stop(true);
  }
});

test('chain directory: the two lists merged, cleaned, and searched', () => {
  const hidden = String.fromCharCode(0x202e);
  const chains = [
    { name: `Base${hidden} Sepolia Testnet`, shortName: 'basesep', chainId: 84532, nativeCurrency: { name: 'Sepolia Ether', symbol: 'ETH', decimals: 18 }, rpc: ['https://sepolia.base.org', 'https://x.io/${INFURA_API_KEY}', 'http://plain.io'], faucets: [], explorers: [{ url: 'https://other.io' }, { url: 'https://sepolia.basescan.org/', standard: 'EIP3091' }], redFlags: [] },
    { name: 'Old', chainId: 5, status: 'deprecated', nativeCurrency: { symbol: 'ETH', decimals: 18 }, rpc: ['https://old.io'] },
    { name: 'No RPC', chainId: 6, nativeCurrency: { symbol: 'X', decimals: 18 }, rpc: ['http://only-http.io'] },
    { name: 'Odd decimals', chainId: 7, nativeCurrency: { symbol: 'X', decimals: 99 }, rpc: ['https://a.io'] },
    { name: 'Bad ID', chainId: '8', nativeCurrency: { symbol: 'X', decimals: 18 }, rpc: ['https://a.io'] },
    { name: 'Ape Chain', shortName: 'ape', chainId: 33139, nativeCurrency: { name: 'ApeCoin', symbol: 'APE', decimals: 18 }, rpc: ['https://rpc.apechain.com'], faucets: ['https://faucet.io'], redFlags: ['reusedChainId'] },
  ];
  const rpcs = [{ chainId: 84532, isTestnet: true, rpc: [{ url: 'https://base-sepolia.publicnode.com', tracking: 'none' }, { url: 'https://sepolia.base.org', tracking: 'yes' }] }];
  const merged = mergeChainDirectory(chains, rpcs);
  expect(merged.map((c) => c.chainId)).toEqual([33139, 84532]);
  expect(merged[1]).toEqual({
    chainId: 84532,
    name: 'Base Sepolia Testnet',
    shortName: 'basesep',
    nativeCurrency: { symbol: 'ETH', name: 'Sepolia Ether', decimals: 18 },
    // chainlist's first, with their labels; the registry's after, with no template and no http.
    rpcs: [
      { url: 'https://base-sepolia.publicnode.com', tracking: 'none' },
      { url: 'https://sepolia.base.org', tracking: 'yes' },
    ],
    blockExplorer: 'https://sepolia.basescan.org',
    isTestnet: true,
    redFlags: [],
  });
  // No chainlist entry: a faucet makes it a testnet; its warning stays.
  expect(merged[0]).toMatchObject({ isTestnet: true, redFlags: ['reusedChainId'], blockExplorer: null });
  expect(mergeChainDirectory('not a list', null)).toEqual([]);
  // A search: an exact chain ID first, then names; empty gives the start of the list.
  expect(searchChainDirectory(merged, '84532').map((c) => c.chainId)).toEqual([84532]);
  expect(searchChainDirectory(merged, 'APE').map((c) => c.chainId)).toEqual([33139]);
  expect(searchChainDirectory(merged, '', 1).map((c) => c.chainId)).toEqual([33139]);
});

test('networks: a lock during the RPC check saves nothing in the next wallet; the network saved is the one checked', async () => {
  // A check that waits until the test lets it go.
  const waiting: Array<() => void> = [];
  const probe = () => new Promise<void>((r) => waiting.push(r));
  const openSql = memorySql();
  const networks = createNetworks({ probe });
  await networks.open(await openAppDb(openSql, KEY));
  const adding = networks.add(draft());
  await Bun.sleep(5);
  expect(waiting.length).toBe(1);
  // Locked, and another wallet's database opened, while the check waits.
  await networks.close();
  await networks.open(await openAppDb(openSql, 'bb'.repeat(32)));
  waiting.shift()!();
  await expect(adding).rejects.toThrow('not open');
  expect(networks.getState().networks.some((n) => n.chainId === 84532)).toBe(false);
  // The caller's draft changes during the check: what is saved is what was checked.
  const d = draft({ rpcUrls: ['https://checked.example'] });
  const second = networks.add(d);
  await Bun.sleep(5);
  d.rpcUrls[0] = 'https://never-checked.example';
  d.name = 'Changed';
  waiting.shift()!();
  expect(await second).toMatchObject({ name: 'Base Sepolia', rpcUrls: ['https://checked.example'] });
  expect(networks.getState().networks.find((n) => n.chainId === 84532)?.rpcUrls).toEqual(['https://checked.example']);
});

test('networks: the RPC check has one deadline, one try, and reads no large answer', async () => {
  let hits = 0;
  const slow = Bun.serve({ port: 0, fetch: async () => (await Bun.sleep(2_000), Response.json({ jsonrpc: '2.0', id: 1, result: '0x14a34' })) });
  const limited = Bun.serve({ port: 0, fetch: () => (hits++, new Response('slow down', { status: 429 })) });
  const huge = Bun.serve({ port: 0, fetch: () => Response.json({ jsonrpc: '2.0', id: 1, result: `0x${'f'.repeat(100_000)}` }) });
  const long = Bun.serve({ port: 0, fetch: () => Response.json({ jsonrpc: '2.0', id: 1, result: `0x${'1'.repeat(17)}` }) });
  const url = (s: { port: number | undefined }) => `http://127.0.0.1:${s.port}`;
  try {
    const t = Date.now();
    await expect(probeRpc(url(slow), 84532, 100)).rejects.toThrow('did not answer: no answer in 0.1 s');
    expect(Date.now() - t).toBeLessThan(1_000);
    await expect(probeRpc(url(limited), 84532, 2_000)).rejects.toThrow(/HTTP 429|did not answer/);
    expect(hits).toBe(1);
    for (const s of [huge, long]) {
      const e = (await probeRpc(url(s), 84532).catch((x: Error) => x)) as Error;
      expect(e.message.length).toBeLessThan(200);
      expect(e.message).toMatch(/did not answer with JSON-RPC|gave no chain ID/);
    }
  } finally {
    for (const s of [slow, limited, huge, long]) s.stop(true);
  }
});

test('chain directory: an entry that is not an object is left out, and the rest stays', () => {
  const good = { name: 'Base Sepolia', chainId: 84532, nativeCurrency: { symbol: 'ETH', decimals: 18 }, rpc: [null, 5, 'https://sepolia.base.org'], explorers: [null, { url: 7 }] };
  const merged = mergeChainDirectory([null, 5, 'x', [1], { chainId: 9, nativeCurrency: null, rpc: ['https://a.io'] }, good], [null, 'y', { chainId: 84532, rpc: [null, { url: null }, { url: 'https://base.publicnode.com', tracking: 'none' }] }]);
  expect(merged.map((c) => [c.chainId, c.rpcs.map((r) => r.url), c.blockExplorer])).toEqual([[84532, ['https://base.publicnode.com', 'https://sepolia.base.org'], null]]);
  // Fields that are objects with no usable toString (a JSON object can be anything): no text, and the rest stays.
  const odd = { chainId: 33139, name: { toString: null }, title: { toString: null }, nativeCurrency: { symbol: 'APE', decimals: 18 }, rpc: ['https://rpc.apechain.com'] };
  expect(mergeChainDirectory([odd, good], []).map((c) => [c.chainId, c.name, c.isTestnet])).toEqual([
    [84532, 'Base Sepolia', true],
    [33139, 'Chain 33139', false],
  ]);
});

test('a short name has the same 64 character limit for add and edit', async () => {
  const networks = createNetworks({ showTestnets: true, probe: ok });
  await networks.open(await openAppDb(memorySql(), KEY));
  const shortName = 's'.repeat(64);
  await expect(networks.add(draft({ shortName: shortName + 's' }))).rejects.toThrow('short name');
  const added = await networks.add(draft({ shortName }));
  expect(added.shortName).toBe(shortName);
  await expect(networks.update(added.key, draft({ shortName: shortName + 's' }))).rejects.toThrow('short name');
  await networks.close();
});

test('native asset identity follows the chain, symbol and units, independent of user labels', () => {
  const eth = BUILT_IN_NETWORKS.find((n) => n.chainId === 1)!;
  const labelled = { ...eth, nativeCurrency: { ...eth.nativeCurrency, name: 'My ether' } };
  expect(nativeAsset(labelled)).toMatchObject({ name: 'My ether', builtIn: true });
  const edited = { ...eth, nativeCurrency: { ...eth.nativeCurrency, decimals: 17 } };
  expect(nativeAsset(edited)).toMatchObject({ symbol: 'ETH', decimals: 17, builtIn: true, separateUnits: true });
  expect(nativeUnitPrice(edited, 3000)).toBe(300);
  expect(nativeUnitPrice(edited, null)).toBeNull();
  const renamed = { ...eth, nativeCurrency: { ...eth.nativeCurrency, symbol: 'POL' } };
  expect(nativeAsset(renamed)).toMatchObject({ symbol: 'POL', builtIn: false });
  expect(nativeUnitPrice(renamed, 3000)).toBeNull();
  expect(nativeAsset({ ...eth, chainId: 31337 }).builtIn).toBe(false);
  expect(nativeAsset({ ...eth, builtIn: false }).builtIn).toBe(false);
});
