// `bun test` in packages/sdk: WalletConnect between a dapp's client and the wallet, on WalletConnect's
// real relay, with the signatures and transactions on a local anvil chain. Needs anvil (Foundry) on
// the PATH and a WalletConnect project ID in `WC_PROJECT_ID`; without them, these tests are skipped.
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { SignClient } from '@walletconnect/sign-client';
import { JsonRpcProvider, Wallet, parseEther, verifyMessage } from 'ethers';

import {
  createAccounts,
  createSend,
  createSiteRequests,
  createSites,
  createWalletConnect,
  openWalletDb,
  type NetworkInfo,
  type NetworksState,
  type OpenSql,
  type SharedSql,
  type Sql,
  type Store,
  type TokensState,
} from '../src';

const ANVIL = Bun.which('anvil');
const PROJECT = process.env.WC_PROJECT_ID ?? '';
const PORT = 25_545 + Math.floor(Math.random() * 1000);
const RPC = `http://127.0.0.1:${PORT}`;
let anvil: ReturnType<typeof Bun.spawn> | null = null;
let chain: JsonRpcProvider;

const it = ANVIL && PROJECT ? test : test.skip;

beforeAll(async () => {
  if (!ANVIL || !PROJECT) return;
  anvil = Bun.spawn([ANVIL, '--port', String(PORT), '--silent'], { stdout: 'ignore', stderr: 'ignore' });
  chain = new JsonRpcProvider(RPC, 31337, { staticNetwork: true, cacheTimeout: -1 });
  for (let i = 0; ; i++) {
    try {
      await chain.getBlockNumber();
      break;
    } catch (e) {
      if (i > 100) throw e;
      await Bun.sleep(100);
    }
  }
});

afterAll(() => {
  chain?.destroy();
  anvil?.kill();
});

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

/** WalletConnect's key-value store, in memory. */
const memoryStore = () => {
  const m = new Map<string, unknown>();
  return {
    getKeys: async () => [...m.keys()],
    getEntries: async <T>() => [...m.entries()] as [string, T][],
    getItem: async <T>(k: string) => m.get(k) as T | undefined,
    setItem: async <T>(k: string, v: T) => void m.set(k, v),
    removeItem: async (k: string) => void m.delete(k),
  };
};

const ANVIL_NET: NetworkInfo = {
  key: 'custom-31337',
  chainId: 31337,
  name: 'Anvil',
  shortName: 'Anvil',
  nativeCurrency: { symbol: 'ETH', name: 'Ether', decimals: 18 },
  rpcUrls: [RPC],
  blockExplorer: '',
  color: '#000',
  isTestnet: false,
  builtIn: false,
};

/** A second network in the list, for a switch (its RPC is anvil's; nothing is sent on it). */
const NINE: NetworkInfo = { ...ANVIL_NET, key: 'custom-9', chainId: 9, name: 'Nine', shortName: 'Nine' };

const until = async (check: () => boolean, ms = 30_000) => {
  for (const end = Date.now() + ms; !check() && Date.now() < end; ) await Bun.sleep(20);
  expect(check()).toBe(true);
};

it(
  'walletconnect: a pairing is a connect of the site, and its requests are the site requests',
  async () => {
    const words = Wallet.createRandom().mnemonic!.phrase;
    const db = await openWalletDb(memorySql(), words);
    // The network list: its phase changes, as the app database opens.
    let netPhase: NetworksState['phase'] = 'ready';
    const netListeners = new Set<() => void>();
    const networks: Store<NetworksState> = {
      getState: () => ({ phase: netPhase, networks: [ANVIL_NET, NINE], active: ANVIL_NET, showTestnets: true, error: null }),
      subscribe: (l) => (netListeners.add(l), () => netListeners.delete(l)),
    };
    const setNetPhase = (p: NetworksState['phase']) => {
      netPhase = p;
      for (const l of netListeners) l();
    };
    const tokens: Store<TokensState> = { getState: () => ({ phase: 'ready', tokens: [], error: null }), subscribe: () => () => {} };
    const accounts = createAccounts();
    await accounts.open(db, words);
    const sites = createSites();
    await sites.open(db, words);
    const send = createSend({ networks, accounts, tokens, pollMs: 50 });
    await send.open(db, words);
    const requests = createSiteRequests({ sites, networks, send });
    await requests.open(db, words);
    const lines: string[] = [];
    const prefix = `wallet-${Math.random()}`;
    const wallet = createWalletConnect({
      projectId: PROJECT,
      metadata: { name: 'Ender test', description: 'test', url: 'https://ender.money', icons: [] },
      sites,
      siteRequests: requests,
      networks,
      storagePrefix: prefix,
      log: (l) => lines.push(l),
    });
    await wallet.open(db, words);

    const dapp = await SignClient.init({
      projectId: PROJECT,
      metadata: { name: 'Example', description: 'A dapp', url: 'https://app.example.org', icons: [] },
      storage: memoryStore() as never,
      customStoragePrefix: `dapp-${Math.random()}`,
    });
    try {
      const { uri, approval } = await dapp.connect({
        optionalNamespaces: { eip155: { chains: ['eip155:31337', 'eip155:9'], methods: ['personal_sign', 'eth_sendTransaction', 'eth_chainId', 'wallet_switchEthereumChain'], events: ['chainChanged', 'accountsChanged'] } },
      });
      await wallet.pair(uri!);
      expect(wallet.getState().phase).toBe('ready');

      // The proposal is a connect that waits for the user, on the site's own address.
      await until(() => requests.getState().requests.length === 1);
      const ask = requests.getState().requests[0]!;
      const address = sites.preview('https://app.example.org')!.address;
      expect(ask).toMatchObject({ kind: 'connect', origin: 'app.example.org', address, name: 'Example' });
      await requests.approve(ask.id);
      const session = await approval();
      expect(session.namespaces.eip155!.accounts).toEqual([`eip155:31337:${address}`, `eip155:9:${address}`]);
      await until(() => wallet.getState().sessions.length === 1);
      expect(wallet.getState().sessions[0]).toMatchObject({ topic: session.topic, name: 'Example', address, origin: 'app.example.org' });

      const call = (method: string, params: unknown[]) => dapp.request<unknown>({ topic: session.topic, chainId: 'eip155:31337', request: { method, params } });

      // A read with no question, on the request's network.
      expect(await call('eth_chainId', [])).toBe('0x7a69');

      // A switch: the dapp hears `chainChanged` for a network of the session; another one is 4902.
      const events: { name: string; data: unknown; chainId: string }[] = [];
      dapp.on('session_event', (e) => events.push({ ...e.params.event, chainId: e.params.chainId }));
      expect(await call('wallet_switchEthereumChain', [{ chainId: '0x9' }])).toBeNull();
      await until(() => events.length === 1);
      expect(events[0]).toEqual({ name: 'chainChanged', data: '0x9', chainId: 'eip155:9' });
      expect(((await call('wallet_switchEthereumChain', [{ chainId: '0x1' }]).catch((e: { code?: number }) => e)) as { code?: number }).code).toBe(4902);
      expect(requests.getState().requests).toEqual([]);

      // A signature waits, and recovers to the site's address.
      const signing = call('personal_sign', ['0x68656c6c6f', address]);
      await until(() => requests.getState().requests.length === 1);
      expect(requests.getState().requests[0]).toMatchObject({ kind: 'sign', message: 'hello', address });
      await requests.approve(requests.getState().requests[0]!.id);
      expect(verifyMessage('hello', (await signing) as string).toLowerCase()).toBe(address);

      // A refusal reaches the dapp as 4001.
      const refused = call('personal_sign', ['0x6e6f', address]).catch((e: { code?: number }) => e);
      await until(() => requests.getState().requests.length === 1);
      requests.reject(requests.getState().requests[0]!.id);
      expect(((await refused) as { code?: number }).code).toBe(4001);

      // A request that waited for the user at a lock comes again at the next start, and is refused:
      // Ender cannot know whether it ran, and must not send a payment two times.
      const waited = call('personal_sign', ['0x6c6f636b', address]).catch((e: { code?: number }) => e);
      await until(() => requests.getState().requests.length === 1);
      await wallet.close();
      requests.close();
      await requests.open(db, words);
      await wallet.open(db, words);
      expect(((await waited) as { code?: number }).code).toBe(4001);
      expect(requests.getState().requests).toEqual([]);

      // A request while Ender is locked waits for the next unlock, and for the services that it needs:
      // the session opens them together, so here WalletConnect opens first and the sites last.
      await chain.send('anvil_setBalance', [address, `0x${parseEther('1').toString(16)}`]);
      const to = Wallet.createRandom().address;
      // Its store is in the wallet database, and a lock ends its relay connection and empties the state.
      const rows = await db.all<{ n: number }>('SELECT count(*) AS n FROM walletconnect');
      expect(rows[0]!.n).toBeGreaterThan(0);
      const key = `_walletConnectCore_${prefix}`;
      type Client = { relayer: { connected: boolean; transportOpen(): Promise<void> } };
      const client = (globalThis as Record<string, unknown>)[key] as Client;
      expect(client.relayer.connected).toBe(true);
      await wallet.close();
      expect(wallet.getState()).toEqual({ phase: 'off', error: null, sessions: [] });
      expect(client.relayer.connected).toBe(false);
      // It cannot connect again by itself (a network change calls this), and nothing names it.
      await client.relayer.transportOpen();
      expect(client.relayer.connected).toBe(false);
      expect((globalThis as Record<string, unknown>)[key]).toBeUndefined();
      await expect(wallet.disconnect(session.topic)).rejects.toThrow('Unlock the wallet first.');
      await expect(wallet.pair('wc:abc@2?relay-protocol=irn&symKey=00')).rejects.toThrow('Unlock the wallet first.');
      requests.close();
      sites.close();
      setNetPhase('opening');
      const sending = call('eth_sendTransaction', [{ from: address, to, value: '0x2a' }]);
      await Bun.sleep(3_000);
      expect(requests.getState().requests).toEqual([]);
      await wallet.open(db, words);
      // The client of this unlock reads the session from the database.
      await until(() => wallet.getState().sessions.length === 1);
      expect(wallet.getState().sessions[0]!.topic).toBe(session.topic);
      await requests.open(db, words);
      await Bun.sleep(1_000);
      expect(requests.getState().requests).toEqual([]);
      await sites.open(db, words);
      // Still held: the network list is not open yet.
      await Bun.sleep(500);
      expect(requests.getState().requests).toEqual([]);
      setNetPhase('ready');
      await until(() => requests.getState().requests.length === 1);
      expect(requests.getState().requests[0]).toMatchObject({ kind: 'transaction', to: to.toLowerCase(), value: '42' });
      await requests.approve(requests.getState().requests[0]!.id);
      const hash = (await sending) as string;
      expect((await chain.getTransaction(hash))!.from.toLowerCase()).toBe(address);

      // A disconnect ends the session; the site keeps its address.
      await wallet.disconnect(session.topic);
      expect(wallet.getState().sessions).toEqual([]);
      expect(sites.preview('https://app.example.org')!.address).toBe(address);

      // A lock during a start stops the client of that start, also when it is on the relay already
      // and its kit still reads the session store.
      await wallet.close();
      let release = (): void => {};
      const gate = new Promise<void>((r) => (release = r));
      const slow: SharedSql = {
        ...db,
        all: async <T>(sql: string, params?: Parameters<SharedSql['all']>[1]) => {
          if (String(params?.[0] ?? '').endsWith('//session')) await gate;
          return db.all<T>(sql, params);
        },
      };
      await wallet.open(slow, words);
      const next = (globalThis as Record<string, unknown>)[key] as Client;
      expect(next).not.toBe(client);
      await until(() => next.relayer.connected);
      await wallet.close();
      expect(next.relayer.connected).toBe(false);
      release();
      await Bun.sleep(2_000);
      expect(next.relayer.connected).toBe(false);
      expect(wallet.getState()).toEqual({ phase: 'off', error: null, sessions: [] });

      // A lock while a connect waits in `createProvider` (it signs the relay's token): that connect
      // makes no socket when it goes on.
      await wallet.open(db, words);
      type Signer = Client & { crypto: { signJWT(...a: unknown[]): Promise<string> } };
      const third = (globalThis as Record<string, unknown>)[key] as Signer;
      expect(third).not.toBe(next);
      let jwt = false;
      let resume = (): void => {};
      const paused = new Promise<void>((r) => (resume = r));
      const sign = third.crypto.signJWT.bind(third.crypto);
      third.crypto.signJWT = async (...a: unknown[]) => {
        jwt = true;
        await paused;
        return sign(...a);
      };
      await until(() => jwt);
      await wallet.close();
      resume();
      await Bun.sleep(3_000);
      expect(third.relayer.connected).toBe(false);
      expect(wallet.getState()).toEqual({ phase: 'off', error: null, sessions: [] });

      // A lock at the "starting" change (a page locks then): the next unlock still starts.
      const off = wallet.subscribe(() => {
        if (wallet.getState().phase !== 'starting') return;
        off();
        void wallet.close();
      });
      await wallet.open(db, words);
      expect(wallet.getState()).toEqual({ phase: 'off', error: null, sessions: [] });
      await wallet.open(db, words);
      await until(() => wallet.getState().phase === 'ready');
      await wallet.close();
    } finally {
      await dapp.core.relayer.transportClose().catch(() => {});
    }
  },
  120_000,
);

test('walletconnect: with no project ID, an error says so and a pairing is refused', async () => {
  const store = <T>(state: T) => ({ getState: () => state, subscribe: () => () => {} });
  const wallet = createWalletConnect({
    projectId: ' ',
    metadata: { name: 'Ender test', description: 'test', url: 'https://ender.money', icons: [] },
    sites: { ...store({ phase: 'ready' as const, sites: [], error: null }), preview: () => null },
    siteRequests: { ...store({ phase: 'ready' as const, requests: [] }), request: async () => null },
    networks: store({ phase: 'ready' as const, networks: [ANVIL_NET], active: ANVIL_NET, showTestnets: true, error: null }),
  });
  await expect(wallet.pair('wc:abc@2?relay-protocol=irn&symKey=00')).rejects.toThrow('No WalletConnect project ID');
  expect(wallet.getState()).toMatchObject({ phase: 'error', error: expect.stringContaining('No WalletConnect project ID') });
});
