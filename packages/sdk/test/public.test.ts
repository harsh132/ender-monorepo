// `bun test` in packages/sdk: the public balances and the public send, on a local anvil chain.
// Without anvil (Foundry) on the PATH, these tests are skipped.
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { JsonRpcProvider, Wallet, parseEther } from 'ethers';

import {
  BUILT_IN_TOKENS,
  type AssetBalance,
  SendError,
  createAccounts,
  createPublicBalances,
  createSend,
  createTokens,
  openWalletDb,
  type NetworkInfo,
  type NetworksState,
  type OpenSql,
  type SharedSql,
  type Sql,
  type Store,
  type TokenInfo,
  type TokensState,
} from '../src';

const ANVIL = Bun.which('anvil');
const PORT = 18_545 + Math.floor(Math.random() * 1000);
const RPC = `http://127.0.0.1:${PORT}`;
/** Anvil's first funded account. */
const FUNDER = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

/** A token with 6 decimals: `balanceOf`, `transfer`, and a million TST to its deployer. From a 13-line Solidity file. */
const TOKEN_CODE =
  '0x608060405234801561001057600080fd5b5033600090815260208190526040902064e8d4a5100090556102fa806100376000396000f3fe608060405234801561001057600080fd5b50600436106100575760003560e01c806306fdde031461005c578063313ce5671461009b57806370a08231146100b557806395d89b41146100e3578063a9059cbb14610105575b600080fd5b6100856040518060400160405280600a8152602001692a32b9ba102a37b5b2b760b11b81525081565b60405161009291906101d1565b60405180910390f35b6100a3600681565b60405160ff9091168152602001610092565b6100d56100c336600461023c565b60006020819052908152604090205481565b604051908152602001610092565b610085604051806040016040528060038152602001621514d560ea1b81525081565b61011861011336600461025e565b610128565b6040519015158152602001610092565b336000908152602081905260408120548211156101755760405162461bcd60e51b815260206004820152600760248201526662616c616e636560c81b604482015260640160405180910390fd5b336000908152602081905260408120805484929061019490849061029e565b90915550506001600160a01b038316600090815260208190526040812080548492906101c19084906102b1565b9091555060019150505b92915050565b60006020808352835180602085015260005b818110156101ff578581018301518582016040015282016101e3565b506000604082860101526040601f19601f8301168501019250505092915050565b80356001600160a01b038116811461023757600080fd5b919050565b60006020828403121561024e57600080fd5b61025782610220565b9392505050565b6000806040838503121561027157600080fd5b61027a83610220565b946020939093013593505050565b634e487b7160e01b600052601160045260246000fd5b818103818111156101cb576101cb610288565b808201808211156101cb576101cb61028856fea26469706673582212207ef226a73b666960603920c8a46149055879083c8a21bb10609bd3b9bdcd507564736f6c63430008180033';

const network = (rpcUrls: string[], key = 'custom-31337'): NetworkInfo => ({
  key,
  chainId: 31337,
  name: 'Anvil',
  shortName: 'Anvil',
  nativeCurrency: { symbol: 'ETH', name: 'Ether', decimals: 18 },
  rpcUrls,
  blockExplorer: '',
  color: '#000',
  isTestnet: true,
  builtIn: false,
});
const ANVIL_NET = network([RPC]);
/** Nothing answers on port 1. */
const DEAD_NET = network(['http://127.0.0.1:1']);

/** Another chain: no network in the list for the anvil chain. Nothing answers on it. */
const OTHER_NET: NetworkInfo = { ...network(['http://127.0.0.1:1'], 'sepolia'), chainId: 11155111 };

/** The network list as the services read it: the list can change, and it can be still opening. Testnets show. */
const networksStore = (list: NetworkInfo | NetworkInfo[], phase: NetworksState['phase'] = 'ready') => {
  const all = [list].flat();
  let state: NetworksState = { phase, networks: all, active: all[0]!, showTestnets: true, error: null };
  const listeners = new Set<() => void>();
  const patch = (p: Partial<NetworksState>) => {
    state = { ...state, ...p };
    for (const l of listeners) l();
  };
  const store: Store<NetworksState> & { select(n: NetworkInfo | NetworkInfo[]): void; patch(p: Partial<NetworksState>): void } = {
    getState: () => state,
    subscribe: (l) => (listeners.add(l), () => listeners.delete(l)),
    select: (n) => patch({ phase: 'ready', networks: [n].flat(), active: [n].flat()[0]! }),
    patch,
  };
  return store;
};

/** The token list as the services read it: the test token only, built in. */
const tokensStore = (phase: TokensState['phase'] = 'ready') => {
  let state: TokensState = { phase, tokens: [{ ...token, chainId: 31337, builtIn: true }], error: null };
  const listeners = new Set<() => void>();
  const store: Store<TokensState> & { open(): void } = {
    getState: () => state,
    subscribe: (l) => (listeners.add(l), () => listeners.delete(l)),
    open: () => {
      state = { ...state, phase: 'ready' };
      for (const l of listeners) l();
    },
  };
  return store;
};

/** An anvil node on `port`; resolves when it answers. */
const startAnvil = async (port: number, chainId: number, args: string[] = []) => {
  const proc = Bun.spawn([ANVIL!, '--port', String(port), '--chain-id', String(chainId), '--silent', ...args], { stdout: 'ignore', stderr: 'ignore' });
  // No 250 ms cache of requests: a nonce changes between two sends.
  const provider = new JsonRpcProvider(`http://127.0.0.1:${port}`, chainId, { staticNetwork: true, cacheTimeout: -1 });
  for (let i = 0; ; i++) {
    try {
      await provider.getBlockNumber();
      return { proc, provider };
    } catch (e) {
      if (i > 100) throw e;
      await Bun.sleep(100);
    }
  }
};

/** bun:sqlite as the SQL port: the same database for each name and key. */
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

let anvil: ReturnType<typeof Bun.spawn> | null = null;
let chain: JsonRpcProvider;
let funder: Wallet;
let token: TokenInfo;

beforeAll(async () => {
  if (!ANVIL) return;
  ({ proc: anvil, provider: chain } = await startAnvil(PORT, 31337));
  funder = new Wallet(FUNDER, chain);
  const deployed = await (await funder.sendTransaction({ data: TOKEN_CODE })).wait();
  token = { address: deployed!.contractAddress!.toLowerCase(), symbol: 'TST', name: 'Test Token', decimals: 6 };
  (BUILT_IN_TOKENS as Record<number, TokenInfo[]>)[31337] = [token];
});

afterAll(() => {
  chain?.destroy();
  anvil?.kill();
});

/** A new wallet: a phrase, its address book, and the wallet database. */
const wallet = async () => {
  const words = Wallet.createRandom().mnemonic!.phrase;
  const openSql = memorySql();
  const db = await openWalletDb(openSql, words);
  const accounts = createAccounts();
  await accounts.open(db, words);
  return { words, db, accounts, address: accounts.signer(0).address.toLowerCase() };
};

const fund = async (to: string, eth: string, tst = 0n) => {
  await chain.send('anvil_setBalance', [to, `0x${parseEther(eth).toString(16)}`]);
  if (tst) {
    const data = `0xa9059cbb${to.slice(2).padStart(64, '0')}${tst.toString(16).padStart(64, '0')}`;
    await (await funder.sendTransaction({ to: token.address, data })).wait();
  }
};

const tokenBalance = async (of: string): Promise<bigint> =>
  BigInt(await chain.call({ to: token.address, data: `0x70a08231${of.slice(2).padStart(64, '0')}` }));

const until = async (check: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await Bun.sleep(20);
  }
};

const it = ANVIL ? test : test.skip;

/** One address's rows on one network. */
const rowsOf = (s: { balances: AssetBalance[] }, address: string, network = 'custom-31337') =>
  s.balances.filter((r) => r.address === address && r.network === network);

it('public balances: the live read, then the cache with an error when the RPC fails, never a 0', async () => {
  const w = await wallet();
  await fund(w.address, '1.5', 250_000_000n);
  const networks = networksStore(ANVIL_NET);
  const balances = createPublicBalances({ networks, accounts: w.accounts, tokens: tokensStore() });

  // The book is empty: index 0 is read all the same.
  await balances.open(w.db, w.words);
  expect(balances.getState().phase).toBe('ready');
  expect(balances.getState().balances).toMatchObject([
    { network: 'custom-31337', chainId: 31337, address: w.address, token: null, symbol: 'ETH', builtIn: false, raw: '1500000000000000000', error: null },
    { network: 'custom-31337', chainId: 31337, address: w.address, token: token.address, symbol: 'TST', decimals: 6, raw: '250000000', error: null },
  ]);
  const readAt = balances.getState().balances[0]!.readAt!;
  await balances.close();
  expect(balances.getState()).toEqual({ phase: 'locked', balances: [], failed: [], reading: [] });

  // The RPC is down: the cached amounts stay, with their time and an error.
  networks.select(DEAD_NET);
  await balances.open(w.db, w.words);
  const failed = balances.getState().balances;
  expect(failed.map((a) => [a.raw, a.readAt])).toEqual([
    ['1500000000000000000', readAt],
    ['250000000', readAt],
  ]);
  expect(failed.every((a) => typeof a.error === 'string')).toBe(true);
  await balances.close();

  // A wallet that was never read: null, not 0.
  const fresh = await wallet();
  const other = createPublicBalances({ networks: networksStore(DEAD_NET), accounts: fresh.accounts, tokens: tokensStore() });
  await other.open(fresh.db, fresh.words);
  expect(other.getState().balances.map((a) => a.raw)).toEqual([null, null]);
});

it('public balances: a new address and a new network read again', async () => {
  const w = await wallet();
  const networks = networksStore(DEAD_NET);
  const balances = createPublicBalances({ networks, accounts: w.accounts, tokens: tokensStore() });
  await balances.open(w.db, w.words);
  expect([...new Set(balances.getState().balances.map((r) => r.address))]).toEqual([w.address]);

  const first = await w.accounts.create({ label: '' });
  const second = await w.accounts.create({ label: 'Two' });
  await fund(second.address, '2');
  // Index 0 is in the book now: once, not twice.
  await until(() => new Set(balances.getState().balances.map((r) => r.address)).size === 2);
  expect([...new Set(balances.getState().balances.map((r) => r.address))].sort()).toEqual([first.address, second.address].sort());

  networks.select(ANVIL_NET);
  await until(() => balances.getState().phase === 'ready' && rowsOf(balances.getState(), second.address)[0]?.raw === '2000000000000000000');
  // A rename reads nothing again.
  const reads = balances.getState();
  await w.accounts.rename(1, 'Savings');
  expect(balances.getState()).toBe(reads);
});

it('public balances: every network at once; a slow or dead one holds back no other; testnets only when shown', async () => {
  // A mainnet-like network whose RPC answers 0.8 s late (anvil behind a proxy), and one that is down.
  let slowCalls = 0;
  const slow = rpcProxy(async () => (slowCalls++, await Bun.sleep(800), null));
  try {
    const w = await wallet();
    await fund(w.address, '3');
    const SLOW_NET: NetworkInfo = { ...network([`http://127.0.0.1:${slow.port}`], 'custom-31339'), chainId: 31339, isTestnet: false };
    const DOWN_NET: NetworkInfo = { ...network(['http://127.0.0.1:1'], 'custom-5'), chainId: 5, isTestnet: false };
    const networks = networksStore([ANVIL_NET, SLOW_NET, DOWN_NET]);
    const balances = createPublicBalances({ networks, accounts: w.accounts, tokens: tokensStore() });
    const opening = balances.open(w.db, w.words);

    // In the list's order, the native currency first; the anvil chain's rows are live while the slow one still reads.
    await until(() => rowsOf(balances.getState(), w.address)[0]?.raw === '3000000000000000000');
    expect(balances.getState().phase).toBe('loading');
    expect(rowsOf(balances.getState(), w.address, 'custom-31339').map((r) => r.raw)).toEqual([null]);
    expect(balances.getState().balances.map((r) => `${r.network} ${r.symbol}`)).toEqual(['custom-31337 ETH', 'custom-31337 TST', 'custom-31339 ETH', 'custom-5 ETH']);
    await opening;
    expect(balances.getState().phase).toBe('ready');
    expect(rowsOf(balances.getState(), w.address, 'custom-31339')).toMatchObject([{ chainId: 31339, raw: '3000000000000000000', error: null }]);
    expect(rowsOf(balances.getState(), w.address, 'custom-5')).toMatchObject([{ raw: null, error: expect.any(String) }]);

    // Testnets off: the anvil chain is not read, and not listed. No other network is read again.
    const calls = slowCalls;
    networks.patch({ showTestnets: false });
    await until(() => balances.getState().phase === 'ready' && !balances.getState().balances.some((r) => r.network === 'custom-31337'));
    expect(balances.getState().balances.map((r) => r.network)).toEqual(['custom-31339', 'custom-5']);
    // On again: only the anvil chain is read.
    networks.patch({ showTestnets: true });
    expect(balances.getState().phase).toBe('loading');
    await until(() => balances.getState().phase === 'ready');
    expect(balances.getState().balances.map((r) => r.network)).toEqual(['custom-31337', 'custom-31337', 'custom-31339', 'custom-5']);
    expect(slowCalls).toBe(calls);
    // A refresh reads every network.
    await balances.refresh();
    expect(slowCalls).toBeGreaterThan(calls);
  } finally {
    slow.stop(true);
  }
});

it('tokens: added from its address on chain, read by the public balances and the send; removed with its balances', async () => {
  const w = await wallet();
  await fund(w.address, '1', 2_000_000n);
  // A second token: the same code at another address.
  const deployed = await (await funder.sendTransaction({ data: TOKEN_CODE })).wait();
  const other = deployed!.contractAddress!.toLowerCase();
  await (await funder.sendTransaction({ to: other, data: `0xa9059cbb${w.address.slice(2).padStart(64, '0')}${(7_000_000n).toString(16).padStart(64, '0')}` })).wait();

  const networks = networksStore(ANVIL_NET);
  const tokens = createTokens({ networks });
  const balances = createPublicBalances({ networks, accounts: w.accounts, tokens });
  await expect(tokens.add(31337, other)).rejects.toThrow('Unlock the wallet first.');
  await tokens.open(w.db, w.words);
  await balances.open(w.db, w.words);
  expect(tokens.getState().tokens.some((t) => t.chainId === 1 && t.symbol === 'USDC' && t.builtIn)).toBe(true);
  expect(rowsOf(balances.getState(), w.address).map((r) => r.symbol)).toEqual(['ETH', 'TST']);

  const added = await tokens.add(31337, ` ${other.toUpperCase().replace('0X', '0x')} `);
  expect(added).toEqual({ chainId: 31337, address: other, symbol: 'TST', name: 'Test Token', decimals: 6, builtIn: false });
  await until(() => rowsOf(balances.getState(), w.address).some((r) => r.token === other && r.raw === '7000000'));
  // Its symbol copies the built-in token's: the row says that the user added it.
  expect(rowsOf(balances.getState(), w.address).map((r) => [r.symbol, r.token, r.builtIn])).toEqual([
    ['ETH', null, false], // The local chain uses ETH as its symbol.
    ['TST', token.address, true],
    ['TST', other, false],
  ]);

  const refused = (p: Promise<unknown>) => p.then(() => null, (e: Error) => e.message);
  expect(await refused(tokens.add(31337, '0x1234'))).toBe('That is not a valid token address.');
  expect(await refused(tokens.add(31337, w.address))).toBe('That address is not an ERC-20 token on Anvil.');
  expect(await refused(tokens.add(31337, other))).toBe('That token is already in the list.');
  expect(await refused(tokens.add(31337, token.address))).toBe('That token is already in the list.');
  expect(await refused(tokens.add(999, other))).toBe('That network is not in the list.');
  expect(await refused(tokens.remove(31337, token.address))).toBe('Only a token that you added can be removed.');

  // The send finds it in the list.
  const send = createSend({ networks, accounts: w.accounts, tokens });
  await send.open(w.db, w.words);
  expect(await send.preview({ network: 'custom-31337', from: 0, to: Wallet.createRandom().address, token: other, amount: '1.5' })).toMatchObject({ token: other, symbol: 'TST', builtIn: false, amount: '1500000' });
  expect(await send.preview({ network: 'custom-31337', from: 0, to: Wallet.createRandom().address, token: token.address, amount: '1' })).toMatchObject({ token: token.address, builtIn: true });

  // It stays after a lock.
  await balances.close();
  await tokens.setDecimals(31337, other, 8);
  expect(await send.preview({ network: 'custom-31337', from: 0, to: Wallet.createRandom().address, token: other, amount: '0.01' })).toMatchObject({ amount: '1000000' });
  await tokens.close();
  expect(tokens.getState().tokens.some((t) => t.address === other)).toBe(false);
  await tokens.open(w.db, w.words);
  expect(tokens.getState().tokens.filter((t) => !t.builtIn)).toEqual([{ ...added, decimals: 8 }]);

  await balances.open(w.db, w.words);
  await tokens.remove(31337, other);
  await until(() => !balances.getState().balances.some((r) => r.token === other));
  await balances.close();
  expect(await (w.db as SharedSql).all('SELECT raw FROM balances WHERE token_address = ?', [other])).toEqual([]);
  expect(await (w.db as SharedSql).all('SELECT symbol FROM tokens WHERE address = ?', [other])).toEqual([]);
});

it('tokens: a balance read that ends during a remove does not bring the token back', async () => {
  const w = await wallet();
  const deployed = await (await funder.sendTransaction({ data: TOKEN_CODE })).wait();
  const other = deployed!.contractAddress!.toLowerCase();
  const real = w.db as SharedSql;
  // The wallet database, with a gate in front of its transactions. They still run one at a time, in order.
  let gate: Promise<void> | null = null;
  const db: SharedSql = { ...real, transaction: async (body) => (await gate, real.transaction(body)) };
  const networks = networksStore(ANVIL_NET);
  const tokens = createTokens({ networks });
  const balances = createPublicBalances({ networks, accounts: w.accounts, tokens });
  await tokens.open(db, w.words);
  await balances.open(db, w.words);
  await tokens.add(31337, other);
  const cachedRows = () => real.all('SELECT raw FROM balances WHERE token_address = ?', [other]);
  for (let i = 0; !(await cachedRows()).length; i++) {
    if (i > 250) throw new Error('timed out');
    await Bun.sleep(20);
  }

  let release = () => {};
  gate = new Promise((ok) => (release = ok));
  // The remove's transaction waits at the gate; the token is still in the list.
  const removing = tokens.remove(31337, other);
  // The live read ends now, and its cache write waits behind the remove.
  await balances.refresh();
  release();
  await removing;
  await balances.close();
  expect(await cachedRows()).toEqual([]);
  expect(await real.all('SELECT metadata FROM tokens WHERE address = ?', [other])).toEqual([]);
});

it('tokens: a token from a private balance is learned on its chain, kept as found, and can be removed', async () => {
  const w = await wallet();
  const deployed = await (await funder.sendTransaction({ data: TOKEN_CODE })).wait();
  const other = deployed!.contractAddress!.toLowerCase();
  const tokens = createTokens({ networks: networksStore(ANVIL_NET) });
  await tokens.open(w.db, w.words);
  const learned = await tokens.learn(31337, other);
  expect(learned).toEqual({ chainId: 31337, address: other, symbol: 'TST', name: 'Test Token', decimals: 6, builtIn: false });
  // A token in the list: that token, and no error.
  expect(await tokens.learn(31337, other)).toBe(learned);
  expect(await tokens.learn(31337, token.address)).toMatchObject({ builtIn: true });
  await expect(tokens.add(31337, other)).rejects.toThrow('That token is already in the list.');
  expect(await (w.db as SharedSql).all('SELECT metadata FROM tokens WHERE address = ?', [other])).toEqual([{ metadata: '{"added":"private"}' }]);
  // It stays after a lock, and goes with a remove.
  await tokens.close();
  await tokens.open(w.db, w.words);
  expect(tokens.getState().tokens.filter((t) => !t.builtIn)).toEqual([learned]);
  await tokens.remove(31337, other);
  expect(tokens.getState().tokens.some((t) => t.address === other)).toBe(false);
});

it('tokens: a removed token does not come back from a transfer log, also after a lock; a private balance and an add bring it back', async () => {
  const w = await wallet();
  const deployed = await (await funder.sendTransaction({ data: TOKEN_CODE })).wait();
  const other = deployed!.contractAddress!.toLowerCase();
  const tokens = createTokens({ networks: networksStore(ANVIL_NET) });
  await tokens.open(w.db, w.words);
  await tokens.add(31337, other);
  await tokens.remove(31337, other);
  // The discovery reads old blocks again: their log of it must not add it again.
  await expect(tokens.learn(31337, other, 'logs')).rejects.toThrow('That token was removed from the list: it is not added.');
  await tokens.close();
  await tokens.open(w.db, w.words);
  await expect(tokens.learn(31337, other, 'logs')).rejects.toThrow('was removed');
  // Private funds show nowhere else: a private balance that holds it brings it back.
  expect(await tokens.learn(31337, other)).toMatchObject({ address: other, builtIn: false });
  await tokens.remove(31337, other);
  // The user adds it again: from then on, a log can find it again.
  await tokens.add(31337, other);
  await tokens.remove(31337, other);
  await tokens.add(31337, other);
  expect(await tokens.learn(31337, other, 'logs')).toMatchObject({ address: other });
  expect(await (w.db as SharedSql).all("SELECT value FROM meta WHERE key = 'tokens.removed.31337'")).toEqual([{ value: '[]' }]);
});

it('send: a pending transaction that the RPC does not know when its watch ends is dropped; one whose RPC does not answer stays pending', async () => {
  const w = await wallet();
  const db = w.db as SharedSql;
  // Two rows that a crash left pending: one on the anvil chain, whose hash no node knows, and one on a network whose RPC is dead.
  for (const [chainId, hash] of [[31337, `0x${'ab'.repeat(32)}`], [11155111, `0x${'cd'.repeat(32)}`]] as const) {
    await db.run(
      `INSERT INTO transactions (id, chain_id, hash, wallet_address, kind, status, to_address, submitted_at, source, metadata) VALUES (?, ?, ?, ?, 'transfer', 'pending', NULL, ?, 'local', '{}')`,
      [`${chainId}:${hash}`, chainId, hash, w.address, Date.now()],
    );
  }
  const send = createSend({ networks: networksStore([ANVIL_NET, OTHER_NET]), accounts: w.accounts, tokens: tokensStore(), pollMs: 20, watchMs: 300 });
  await send.open(w.db, w.words);
  const statusOf = (chainId: number) => send.getState().transactions.find((t) => t.chainId === chainId);
  await until(() => statusOf(31337)?.status === 'failed', 5_000);
  expect(statusOf(31337)).toMatchObject({ status: 'failed', blockNumber: null });
  await Bun.sleep(500);
  expect(statusOf(11155111)?.status).toBe('pending');
  await send.close();
  expect(await db.all('SELECT chain_id, status, block_number FROM transactions ORDER BY chain_id')).toEqual([
    { chain_id: 31337, status: 'failed', block_number: null },
    { chain_id: 11155111, status: 'pending', block_number: null },
  ]);
});

it('send: a pending transaction that one RPC of its network still knows is not dropped', async () => {
  const w = await wallet();
  const db = w.db as SharedSql;
  // A real transaction's JSON, for an RPC that answers every hash with it: it "holds" the transaction.
  await fund(w.address, '1');
  const sent = await (await w.accounts.signer(0).connect(chain).sendTransaction({ to: Wallet.createRandom().address, value: 1n })).wait();
  const json = await chain.send('eth_getTransactionByHash', [sent!.hash]);
  const holder = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const body = (await req.json()) as { id: number; method: string; params: string[] };
      const result = body.method === 'eth_getTransactionByHash' ? { ...json, hash: body.params[0], blockHash: null, blockNumber: null, transactionIndex: null } : null;
      return Response.json({ jsonrpc: '2.0', id: body.id, result });
    },
  });
  try {
    const hash = `0x${'ef'.repeat(32)}`;
    await db.run(
      `INSERT INTO transactions (id, chain_id, hash, wallet_address, kind, status, to_address, submitted_at, source, metadata) VALUES (?, 31337, ?, ?, 'transfer', 'pending', NULL, ?, 'local', '{}')`,
      [`31337:${hash}`, hash, w.address, Date.now()],
    );
    // anvil answers null; the other RPC still holds it.
    const both = network([RPC, `http://127.0.0.1:${holder.port}`]);
    const send = createSend({ networks: networksStore(both), accounts: w.accounts, tokens: tokensStore(), pollMs: 20, watchMs: 300 });
    await send.open(w.db, w.words);
    await Bun.sleep(900);
    expect(send.getState().transactions.find((t) => t.hash === hash)?.status).toBe('pending');
    await send.close();
  } finally {
    holder.stop(true);
  }
});

it('send: native and token, recorded at once, then confirmed; the record stays after a lock', async () => {
  const w = await wallet();
  await fund(w.address, '1', 100_000_000n);
  const networks = networksStore(ANVIL_NET);
  const send = createSend({ networks, accounts: w.accounts, tokens: tokensStore(), pollMs: 20 });
  await send.open(w.db, w.words);
  expect(send.getState()).toEqual({ phase: 'ready', transactions: [], error: null });

  const to = Wallet.createRandom().address;
  const preview = await send.preview({ network: 'custom-31337', from: 0, to: to.toLowerCase(), token: null, amount: '0.25' });
  expect(preview).toMatchObject({ network: 'custom-31337', chainId: 31337, from: 0, fromAddress: w.address, to, token: null, symbol: 'ETH', builtIn: false, amount: '250000000000000000' });
  expect(preview).toMatchObject({ gasPrice: null });
  expect(BigInt(preview.maxFee)).toBe(BigInt(preview.gasLimit) * BigInt(preview.maxFeePerGas!));
  // 20% above the estimate of a plain transfer.
  expect(preview.gasLimit).toBe('25200');

  const hash = await send.send(preview);
  expect(send.getState().transactions[0]).toMatchObject({ id: `31337:${hash}`, hash, status: 'pending', kind: 'send', to, amount: '250000000000000000' });
  await until(() => send.getState().transactions[0]?.status === 'confirmed');
  expect(await chain.getBalance(to)).toBe(parseEther('0.25'));
  // The fees of the preview, in an EIP-1559 transaction.
  const mined = (await chain.getTransaction(hash))!;
  expect([mined.type, mined.gasLimit, mined.maxFeePerGas]).toEqual([2, 25_200n, BigInt(preview.maxFeePerGas!)]);

  const tokenPreview = await send.preview({ network: 'custom-31337', from: 0, to, token: token.address.toUpperCase().replace('0X', '0x'), amount: '12.5' });
  expect(tokenPreview).toMatchObject({ token: token.address, symbol: 'TST', decimals: 6, amount: '12500000' });
  // A lock while the send runs: the close ends only after the record and the broadcast.
  const sending = send.send(tokenPreview);
  await send.close();
  const rows = await (w.db as SharedSql).all<{ hash: string; status: string }>("SELECT hash, status FROM transactions WHERE kind = 'send' ORDER BY submitted_at");
  const tokenHash = await sending;
  expect(rows).toEqual([
    { hash, status: 'confirmed' },
    { hash: tokenHash, status: 'pending' },
  ]);
  expect(send.getState().transactions).toEqual([]);
  expect(await tokenBalance(to)).toBe(12_500_000n);

  // The next unlock, before the network list has the anvil chain: the pending one waits for it.
  networks.select(OTHER_NET);
  await send.open(w.db, w.words);
  const [last, firstTx] = send.getState().transactions;
  expect(last).toMatchObject({ hash: tokenHash, status: 'pending', token: token.address, symbol: 'TST', decimals: 6, amount: '12500000' });
  expect(firstTx).toMatchObject({ hash, status: 'confirmed', token: null, symbol: 'ETH' });
  expect(firstTx!.blockNumber).toBeGreaterThan(0);
  await Bun.sleep(100);
  expect(send.getState().transactions[0]!.status).toBe('pending');
  networks.select(ANVIL_NET);
  await until(() => send.getState().transactions[0]?.status === 'confirmed');
  const stored = await (w.db as SharedSql).all<{ status: string }>('SELECT status FROM transactions ORDER BY submitted_at');
  expect(stored.map((r) => r.status)).toEqual(['confirmed', 'confirmed']);
});

it('send: nothing is sent when the record fails; a send that the RPC refuses leaves no record', async () => {
  const w = await wallet();
  await fund(w.address, '1');
  const networks = networksStore(ANVIL_NET);
  const to = Wallet.createRandom().address;

  // The wallet database refuses the write.
  const full: SharedSql = { ...w.db, transaction: () => Promise.reject(new Error('disk full')) };
  const broken = createSend({ networks, accounts: w.accounts, tokens: tokensStore(), pollMs: 20 });
  await broken.open(full, w.words);
  const preview = await broken.preview({ network: 'custom-31337', from: 0, to, token: null, amount: '0.1' });
  await expect(broken.send(preview)).rejects.toThrow('Nothing was sent: the wallet could not record the transaction. disk full');
  expect(await chain.getTransactionCount(w.address)).toBe(0);
  expect(broken.getState().transactions).toEqual([]);
  await broken.close();

  // A gas limit below a transfer's 21,000: the RPC refuses it, and the record goes.
  const send = createSend({ networks, accounts: w.accounts, tokens: tokensStore(), pollMs: 20 });
  await send.open(w.db, w.words);
  await expect(send.send({ ...preview, gasLimit: '20000' })).rejects.toThrow();
  expect(send.getState().transactions).toEqual([]);
  expect(await (w.db as SharedSql).all('SELECT id FROM transactions')).toEqual([]);
  expect(await (w.db as SharedSql).all('SELECT tx_id FROM transaction_assets')).toEqual([]);
  expect(await chain.getTransactionCount(w.address)).toBe(0);
});

type Call = { id: number; method: string };
/** A JSON-RPC proxy to anvil. `hook` answers a call itself, or gives null to pass it on (after any wait). */
const rpcProxy = (hook: (b: Call) => Promise<object | null>) =>
  Bun.serve({
    port: 0,
    fetch: async (req) => {
      const body = (await req.json()) as Call | Call[];
      const answer = async (b: Call) =>
        (await hook(b)) ?? (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json();
      return Response.json(Array.isArray(body) ? await Promise.all(body.map(answer)) : await answer(body));
    },
  });
const rpcError = (b: Call, code: number, message: string) => ({ jsonrpc: '2.0', id: b.id, error: { code, message } });

it('send: with two RPCs, one refusal does not delete what the other accepts', async () => {
  // The first refuses every broadcast at once; the second passes it on 300 ms later.
  const refuses = rpcProxy(async (b) => (b.method === 'eth_sendRawTransaction' ? rpcError(b, -32000, 'insufficient funds for gas * price + value') : null));
  const slow = rpcProxy(async (b) => (b.method === 'eth_sendRawTransaction' ? (await Bun.sleep(300), null) : null));
  try {
    const w = await wallet();
    await fund(w.address, '1');
    const two = network([`http://127.0.0.1:${refuses.port}`, `http://127.0.0.1:${slow.port}`]);
    const send = createSend({ networks: networksStore(two), accounts: w.accounts, tokens: tokensStore(), pollMs: 20 });
    await send.open(w.db, w.words);
    const to = Wallet.createRandom().address;
    const hash = await send.send(await send.preview({ network: 'custom-31337', from: 0, to, token: null, amount: '0.1' }));
    expect(await chain.getBalance(to)).toBe(parseEther('0.1'));
    expect(await (w.db as SharedSql).all('SELECT hash FROM transactions')).toEqual([{ hash }]);
    await until(() => send.getState().transactions[0]?.status === 'confirmed');

    // Both refuse: the record goes.
    const both = createSend({ networks: networksStore(network([`http://127.0.0.1:${refuses.port}`, `http://127.0.0.1:${refuses.port}`])), accounts: w.accounts, tokens: tokensStore() });
    await both.open(w.db, w.words);
    await expect(both.send(await both.preview({ network: 'custom-31337', from: 0, to, token: null, amount: '0.1' }))).rejects.toThrow('The balance cannot pay the amount and the fee.');
    expect(await (w.db as SharedSql).all('SELECT hash FROM transactions')).toEqual([{ hash }]);
  } finally {
    refuses.stop(true);
    slow.stop(true);
  }
});

it('send: a transaction that the node cannot decode is refused, with no record, not shown as pending', async () => {
  // anvil's and reth's words, and geth's (an RLP integer with a leading zero byte).
  const anvil = rpcProxy(async (b) => (b.method === 'eth_sendRawTransaction' ? rpcError(b, -32602, 'Failed to decode transaction') : null));
  const geth = rpcProxy(async (b) => (b.method === 'eth_sendRawTransaction' ? rpcError(b, -32000, 'rlp: non-canonical integer (leading zero bytes) for *big.Int, decoding into (types.SetCodeTx).AuthList') : null));
  try {
    const w = await wallet();
    await fund(w.address, '1');
    const send = createSend({ networks: networksStore(network([`http://127.0.0.1:${anvil.port}`, `http://127.0.0.1:${geth.port}`])), accounts: w.accounts, tokens: tokensStore() });
    await send.open(w.db, w.words);
    const failed = await send.send(await send.preview({ network: 'custom-31337', from: 0, to: Wallet.createRandom().address, token: null, amount: '0.1' })).then(
      () => null,
      (e: Error) => e.message,
    );
    expect(failed).not.toBeNull();
    expect(failed).not.toContain('did not answer');
    expect(send.getState().transactions).toEqual([]);
    expect(await (w.db as SharedSql).all('SELECT hash FROM transactions')).toEqual([]);
  } finally {
    anvil.stop(true);
    geth.stop(true);
  }
});

it('send: a broadcast that the RPC does not answer gives its hash with the error, and the transaction can still arrive', async () => {
  // The proxy passes the broadcast on to anvil, then answers with an internal error.
  const proxy = rpcProxy(async (b) => {
    if (b.method !== 'eth_sendRawTransaction') return null;
    await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
    return rpcError(b, -32603, 'internal error');
  });
  try {
    const w = await wallet();
    await fund(w.address, '1');
    const send = createSend({ networks: networksStore(network([`http://127.0.0.1:${proxy.port}`])), accounts: w.accounts, tokens: tokensStore(), pollMs: 20 });
    await send.open(w.db, w.words);
    const to = Wallet.createRandom().address;
    const failed = await send.send(await send.preview({ network: 'custom-31337', from: 0, to, token: null, amount: '0.1' })).then(
      () => null,
      (e: unknown) => e,
    );
    expect(failed).toBeInstanceOf(SendError);
    expect((failed as SendError).kind).toBe('network');
    // The record waits, with the hash that the error gives; then the chain has the payment.
    expect((failed as SendError).hash).toBe(send.getState().transactions[0]!.hash);
    await until(() => send.getState().transactions[0]?.status === 'confirmed');
    expect(await chain.getBalance(to)).toBe(parseEther('0.1'));
  } finally {
    proxy.stop(true);
  }
});

it('send: an accepted broadcast keeps its record when another call to the RPC fails', async () => {
  // A proxy to anvil that fails every eth_blockNumber with an internal error.
  const proxy = rpcProxy(async (b) => (b.method === 'eth_blockNumber' ? rpcError(b, -32603, 'internal error') : null));
  try {
    const w = await wallet();
    await fund(w.address, '1');
    const send = createSend({ networks: networksStore(network([`http://127.0.0.1:${proxy.port}`])), accounts: w.accounts, tokens: tokensStore(), pollMs: 20 });
    await send.open(w.db, w.words);
    const to = Wallet.createRandom().address;
    const hash = await send.send(await send.preview({ network: 'custom-31337', from: 0, to, token: null, amount: '0.1' }));
    expect(await chain.getBalance(to)).toBe(parseEther('0.1'));
    expect(send.getState().transactions.map((t) => t.hash)).toEqual([hash]);
    expect(await (w.db as SharedSql).all('SELECT hash FROM transactions')).toEqual([{ hash }]);
  } finally {
    proxy.stop(true);
  }
});

it('send: a chain with no base fee gets a legacy transaction at its gas price', async () => {
  const port = PORT + 1;
  const old = await startAnvil(port, 31338, ['--hardfork', 'berlin']);
  try {
    const w = await wallet();
    await old.provider.send('anvil_setBalance', [w.address, `0x${parseEther('1').toString(16)}`]);
    const legacy: NetworkInfo = { ...network([`http://127.0.0.1:${port}`], 'custom-31338'), chainId: 31338 };
    // Two networks: the draft names the one that pays.
    const send = createSend({ networks: networksStore([ANVIL_NET, legacy]), accounts: w.accounts, tokens: tokensStore(), pollMs: 20 });
    await send.open(w.db, w.words);
    const to = Wallet.createRandom().address;
    const preview = await send.preview({ network: 'custom-31338', from: 0, to, token: null, amount: '0.1' });
    expect(preview).toMatchObject({ network: 'custom-31338', chainId: 31338, maxFeePerGas: null, maxPriorityFeePerGas: null });
    expect(BigInt(preview.maxFee)).toBe(BigInt(preview.gasLimit) * BigInt(preview.gasPrice!));
    const hash = await send.send(preview);
    await until(() => send.getState().transactions[0]?.status === 'confirmed');
    const mined = (await old.provider.getTransaction(hash))!;
    expect([mined.type, mined.gasPrice, mined.chainId]).toEqual([0, BigInt(preview.gasPrice!), 31338n]);
    expect(await old.provider.getBalance(to)).toBe(parseEther('0.1'));
  } finally {
    old.provider.destroy();
    old.proc.kill();
  }
});

it('public balances and the preview: nothing before the network list and the token list are open', async () => {
  const w = await wallet();
  await fund(w.address, '1');
  const networks = networksStore(ANVIL_NET, 'opening');
  const tokens = tokensStore('opening');
  const balances = createPublicBalances({ networks, accounts: w.accounts, tokens });
  await balances.open(w.db, w.words);
  expect(balances.getState()).toEqual({ phase: 'loading', balances: [], failed: [], reading: [] });
  const send = createSend({ networks, accounts: w.accounts, tokens });
  await send.open(w.db, w.words);
  const draft = { network: 'custom-31337', from: 0, to: Wallet.createRandom().address, token: null, amount: '0.1' };
  await expect(send.preview(draft)).rejects.toThrow('The network list is not open yet.');

  networks.select(ANVIL_NET);
  await Bun.sleep(50);
  expect(balances.getState()).toEqual({ phase: 'loading', balances: [], failed: [], reading: [] });
  // The native currency too: the estimate and the balance read would give the address to the RPC.
  await expect(send.preview(draft)).rejects.toThrow('The token list is not open yet.');
  tokens.open();
  await until(() => balances.getState().phase === 'ready');
  expect(balances.getState().balances[0]!.raw).toBe('1000000000000000000');
});

it('send: the preview refuses a bad draft before any fee', async () => {
  const w = await wallet();
  await fund(w.address, '1', 5_000_000n);
  const send = createSend({ networks: networksStore(ANVIL_NET), accounts: w.accounts, tokens: tokensStore() });
  await send.open(w.db, w.words);
  const to = Wallet.createRandom().address;
  const refused = (draft: Partial<Parameters<typeof send.preview>[0]>) =>
    send.preview({ network: 'custom-31337', from: 0, to, token: null, amount: '0.1', ...draft }).then(
      () => null,
      (e: SendError) => [e.kind, e.message],
    );

  expect(await refused({ network: 'arbitrum' })).toEqual(['invalid', 'That network is not in the list.']);
  expect(await refused({ to: '0x1234' })).toEqual(['invalid', 'That is not a valid address.']);
  expect(await refused({ to: w.address })).toEqual(['invalid', 'That is the address that pays. Give another address.']);
  expect(await refused({ amount: '0' })).toEqual(['invalid', 'The amount must be more than zero.']);
  expect(await refused({ amount: '1e5' })).toEqual(['invalid', 'Enter a valid amount.']);
  expect(await refused({ token: token.address, amount: '1.0000001' })).toEqual(['invalid', 'The amount has more than 6 decimal places.']);
  expect(await refused({ token: '0x0000000000000000000000000000000000000001' })).toEqual(['invalid', 'That token is not in the list of this network.']);
  // More tokens than the balance: the estimate reverts.
  expect(await refused({ token: token.address, amount: '6' })).toEqual(['invalid', 'This transfer fails. Check the amount and the balance.']);
  // The whole balance: no room for the fee, and the most that can go.
  const [kind, message] = (await refused({ amount: '1' }))!;
  expect(kind).toBe('insufficient-funds');
  expect(message).toMatch(/^There is not enough ETH for the amount and the network fee\. You can send 0\.99\d+ ETH at most\.$/);
});
