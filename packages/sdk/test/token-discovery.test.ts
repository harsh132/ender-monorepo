// `bun test` in packages/sdk: tokens found in the network's ERC-20 Transfer logs to the wallet's addresses, on a local anvil chain.
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { AbiCoder, Interface, JsonRpcProvider, Wallet, id } from 'ethers';

import {
  BUILT_IN_NETWORKS,
  createAccounts,
  createTokenDiscovery,
  createTokens,
  looksLikeAd,
  openWalletDb,
  type NetworkInfo,
  type NetworksState,
  type OpenSql,
  type Sql,
  type Store,
} from '../src';
import { getMeta, setMeta } from '../src/db';

const ANVIL = Bun.which('anvil');
const PORT = 22_545 + Math.floor(Math.random() * 1000);
const RPC = `http://127.0.0.1:${PORT}`;
let anvil: ReturnType<typeof Bun.spawn> | null = null;
let chain: JsonRpcProvider;

/** solc 0.8.24: `Named(name, symbol)`, an ERC-20 of 18 decimals; the deployer gets a million. */
const NAMED_CODE = '0x608060405234801561001057600080fd5b506040516106a33803806106a383398101604081905261002f9161015f565b600061003b838261024d565b506001610048828261024d565b5033600081815260026020908152604080832069d3c21bcecceda10000009081905590519081527fddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef910160405180910390a3505061030c565b634e487b7160e01b600052604160045260246000fd5b600082601f8301126100c857600080fd5b81516001600160401b03808211156100e2576100e26100a1565b604051601f8301601f19908116603f0116810190828211818310171561010a5761010a6100a1565b816040528381526020925086602085880101111561012757600080fd5b600091505b83821015610149578582018301518183018401529082019061012c565b6000602085830101528094505050505092915050565b6000806040838503121561017257600080fd5b82516001600160401b038082111561018957600080fd5b610195868387016100b7565b935060208501519150808211156101ab57600080fd5b506101b8858286016100b7565b9150509250929050565b600181811c908216806101d657607f821691505b6020821081036101f657634e487b7160e01b600052602260045260246000fd5b50919050565b601f821115610248576000816000526020600020601f850160051c810160208610156102255750805b601f850160051c820191505b8181101561024457828155600101610231565b5050505b505050565b81516001600160401b03811115610266576102666100a1565b61027a8161027484546101c2565b846101fc565b602080601f8311600181146102af57600084156102975750858301515b600019600386901b1c1916600185901b178555610244565b600085815260208120601f198616915b828110156102de578886015182559484019460019091019084016102bf565b50858210156102fc5787850151600019600388901b60f8161c191681555b5050505050600190811b01905550565b6103888061031b6000396000f3fe608060405234801561001057600080fd5b50600436106100575760003560e01c806306fdde031461005c578063313ce5671461007a57806370a082311461009457806395d89b41146100c2578063a9059cbb146100ca575b600080fd5b6100646100ed565b6040516100719190610225565b60405180910390f35b610082601281565b60405160ff9091168152602001610071565b6100b46100a2366004610290565b60026020526000908152604090205481565b604051908152602001610071565b61006461017b565b6100dd6100d83660046102b2565b610188565b6040519015158152602001610071565b600080546100fa906102dc565b80601f0160208091040260200160405190810160405280929190818152602001828054610126906102dc565b80156101735780601f1061014857610100808354040283529160200191610173565b820191906000526020600020905b81548152906001019060200180831161015657829003601f168201915b505050505081565b600180546100fa906102dc565b336000908152600260205260408120805483919083906101a990849061032c565b90915550506001600160a01b038316600090815260026020526040812080548492906101d690849061033f565b90915550506040518281526001600160a01b0384169033907fddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef9060200160405180910390a35060015b92915050565b60006020808352835180602085015260005b8181101561025357858101830151858201604001528201610237565b506000604082860101526040601f19601f8301168501019250505092915050565b80356001600160a01b038116811461028b57600080fd5b919050565b6000602082840312156102a257600080fd5b6102ab82610274565b9392505050565b600080604083850312156102c557600080fd5b6102ce83610274565b946020939093013593505050565b600181811c908216806102f057607f821691505b60208210810361031057634e487b7160e01b600052602260045260246000fd5b50919050565b634e487b7160e01b600052601160045260246000fd5b8181038181111561021f5761021f610316565b8082018082111561021f5761021f61031656fea26469706673582212201c3ce7fe78854a3bd9bed1045ba2d762d0a209d8aacdbf783aad3382a139126364736f6c63430008180033';

beforeAll(async () => {
  if (!ANVIL) return;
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
const store = <S>(state: S): Store<S> => ({ getState: () => state, subscribe: () => () => {} });
const until = async (check: () => boolean) => {
  for (let i = 0; i < 1000 && !check(); i++) await Bun.sleep(10);
  expect(check()).toBe(true);
};

/** `logBlocks`: this chain's RPC takes fewer blocks than the discovery's default. */
const LOCAL: NetworkInfo = { ...BUILT_IN_NETWORKS[0]!, logBlocks: 5, key: 'custom-31337', chainId: 31337, name: 'Local', shortName: 'Local', rpcUrls: [RPC], builtIn: false, isTestnet: false };
const ERC20 = new Interface(['function transfer(address,uint256)']);

const it = ANVIL ? test : test.skip;

it('token discovery: a token sent to the wallet is learned; an ad, an NFT and a token before the window are not; the next scan reads the new blocks', async () => {
  const deployer = new Wallet('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', chain);
  const deploy = async (name: string, symbol: string) => (await (await deployer.sendTransaction({ data: NAMED_CODE + AbiCoder.defaultAbiCoder().encode(['string', 'string'], [name, symbol]).slice(2) })).wait())!.contractAddress!.toLowerCase();
  const words = Wallet.createRandom().mnemonic!.phrase;
  const db = await openWalletDb(memorySql(), words);
  const accounts = createAccounts();
  await accounts.open(db, words);
  const me = accounts.signer(0).address;
  const pay = async (token: string) => void (await (await deployer.sendTransaction({ to: token, data: ERC20.encodeFunctionData('transfer', [me, 10n ** 18n]) })).wait());
  // A token sent before the window: 30 blocks before the scan, with a window of 20.
  const old = await deploy('Old Coin', 'OLD');
  await pay(old);
  await chain.send('anvil_mine', ['0x1e']);
  const good = await deploy('Good Coin', 'GOOD');
  const ad = await deploy('Visit claim-good.com', 'GOOD');
  await pay(good);
  await pay(ad);
  // An NFT's Transfer to the address (4 topics): PUSH1 1, PUSH20 me, PUSH1 0, PUSH32 Transfer, PUSH1 0, PUSH1 0, LOG4, STOP.
  const nft = Wallet.createRandom().address;
  await chain.send('anvil_setCode', [nft, `0x6001${'73'}${me.slice(2).toLowerCase()}60007f${id('Transfer(address,address,uint256)').slice(2)}60006000a400`]);
  await (await deployer.sendTransaction({ to: nft, data: '0x' })).wait();

  const networks = store<NetworksState>({ phase: 'ready', networks: [LOCAL], active: LOCAL, showTestnets: true, error: null });
  const tokens = createTokens({ networks });
  await tokens.open(db, words);
  // A window of 20 blocks, and 2 read again (the default 64 would reach the old token).
  const discovery = createTokenDiscovery({ networks, accounts, tokens, windowBlocks: 20, chunkBlocks: 7, reorgBlocks: 2 });
  await discovery.open(db, words);
  await until(() => discovery.getState().phase === 'idle' && tokens.getState().tokens.some((t) => t.address === good));
  await discovery.scan();
  const found = () => tokens.getState().tokens.filter((t) => t.chainId === 31337 && !t.builtIn).map((t) => [t.symbol, t.name, t.builtIn]);
  expect(found()).toEqual([['GOOD', 'Good Coin', false]]);
  expect(discovery.getState().errors).toEqual({});
  // The cursor is the newest block read.
  expect(Number(await getMeta(db, `tokenDiscovery.31337.${me.toLowerCase()}`))).toBe(await chain.getBlockNumber());
  // The next scan: only the new blocks, and the token sent in them.
  const second = await deploy('Second Coin', 'SEC');
  await pay(second);
  await discovery.scan();
  expect(found()).toEqual([['GOOD', 'Good Coin', false], ['SEC', 'Second Coin', false]]);
  expect(JSON.parse((await getMeta(db, 'tokenDiscovery.waiting.31337')) ?? '[]')).toEqual([]);
  // After a lock: no scan.
  await discovery.close();
  expect(discovery.getState().phase).toBe('locked');
  await expect(discovery.scan()).rejects.toThrow('Unlock');
});

test('token discovery: names that are ads', () => {
  for (const ad of ['Visit usdc-claim.com', 'www.free.io', 'https://x.y', 'claim-eth.xyz', 'AirDrop', 'Rewards token']) expect(looksLikeAd(ad)).toBe(true);
  for (const ok of ['USD Coin USDC', 'USDC.e Bridged', 'Wrapped Ether WETH', 'proclaim', 'Uniswap UNI', 'Compound cUSDC']) expect(looksLikeAd(ok)).toBe(false);
});

it('token discovery: an RPC that refuses a log query with no contract gives way to the next one', async () => {
  const deployer = new Wallet('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', chain);
  const words = Wallet.createRandom().mnemonic!.phrase;
  const db = await openWalletDb(memorySql(), words);
  const accounts = createAccounts();
  await accounts.open(db, words);
  const token = (await (await deployer.sendTransaction({ data: NAMED_CODE + AbiCoder.defaultAbiCoder().encode(['string', 'string'], ['Third Coin', 'THR']).slice(2) })).wait())!.contractAddress!.toLowerCase();
  await (await deployer.sendTransaction({ to: token, data: ERC20.encodeFunctionData('transfer', [accounts.signer(0).address, 1n]) })).wait();
  // PublicNode's answer on Sepolia, for a log query with no address.
  let refusals = 0;
  const strict = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const call = (await req.json()) as { id: number; method: string; params: unknown[] };
      if (call.method === 'eth_getLogs') {
        refusals++;
        return Response.json({ jsonrpc: '2.0', id: call.id, error: { code: -32701, message: 'Please specify an address in your request' } });
      }
      return fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(call) });
    },
  });
  try {
    const net = { ...LOCAL, rpcUrls: [`http://127.0.0.1:${strict.port}`, RPC] };
    const networks = store<NetworksState>({ phase: 'ready', networks: [net], active: net, showTestnets: true, error: null });
    const tokens = createTokens({ networks });
    await tokens.open(db, words);
    const discovery = createTokenDiscovery({ networks, accounts, tokens, windowBlocks: 10 });
    await discovery.open(db, words);
    await discovery.scan();
    expect(refusals).toBeGreaterThan(0);
    expect(tokens.getState().tokens.some((t) => t.address === token)).toBe(true);
    expect(discovery.getState().errors).toEqual({});
    // Only that RPC: its refusal is the network's error.
    const alone = { ...LOCAL, rpcUrls: [`http://127.0.0.1:${strict.port}`] };
    const only = createTokenDiscovery({ networks: store<NetworksState>({ phase: 'ready', networks: [alone], active: alone, showTestnets: true, error: null }), accounts, tokens, windowBlocks: 10 });
    await only.open(await openWalletDb(memorySql(), words), words);
    await only.scan();
    expect(only.getState().errors['custom-31337']).toStartWith("No RPC of Local answered a log query for the wallet's addresses: ");
    expect(only.getState().errors['custom-31337']).toContain('Please specify an address');
  } finally {
    strict.stop(true);
  }
});

it('token discovery: a read that fails is tried again, at most 5 new tokens a scan, a reorg is read again, an address back from the archive gets its blocks, and a network that starts to show is scanned', async () => {
  const deployer = new Wallet('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', chain);
  const deploy = async (name: string, symbol: string) => (await (await deployer.sendTransaction({ data: NAMED_CODE + AbiCoder.defaultAbiCoder().encode(['string', 'string'], [name, symbol]).slice(2) })).wait())!.contractAddress!.toLowerCase();
  const words = Wallet.createRandom().mnemonic!.phrase;
  const db = await openWalletDb(memorySql(), words);
  const accounts = createAccounts();
  await accounts.open(db, words);
  const me = accounts.signer(0).address;
  const pay = async (token: string, to = me) => void (await (await deployer.sendTransaction({ to: token, data: ERC20.encodeFunctionData('transfer', [to, 1n]) })).wait());
  // Seven tokens to index 0.
  const seven: string[] = [];
  for (let i = 0; i < 7; i++) {
    seven.push(await deploy(`Coin ${i}`, `C${i}`));
    await pay(seven[i]!);
  }
  // The token list's first answer for one of them fails (the network), then works.
  let failOnce = seven[0]!;
  const ns: NetworksState = { phase: 'ready', networks: [LOCAL], active: LOCAL, showTestnets: true, error: null };
  const listeners = new Set<() => void>();
  const networks = { getState: () => ns, subscribe: (l: () => void) => (listeners.add(l), () => listeners.delete(l)) };
  const real = createTokens({ networks });
  await real.open(db, words);
  const tokens = {
    getState: real.getState,
    subscribe: real.subscribe,
    learn: async (chainId: number, address: string) => {
      if (address === failOnce) {
        failOnce = '';
        throw new Error('The network did not answer. Try again.');
      }
      return real.learn(chainId, address);
    },
  };
  const found = () => real.getState().tokens.filter((t) => t.chainId === 31337 && !t.builtIn).map((t) => t.address);
  const discovery = createTokenDiscovery({ networks, accounts, tokens, windowBlocks: 100, learnPerScan: 5 });
  await discovery.open(db, words);
  await until(() => discovery.getState().phase === 'idle' && found().length === 4);
  // 5 tried: one failed (it waits), four learned.
  expect(found().length).toBe(4);
  await discovery.scan();
  // The next scan: the one that failed and the two that waited.
  expect(new Set(found())).toEqual(new Set(seven));

  // A reorg: a transfer in a block at or below the saved one comes again (the last 64 blocks are read again).
  const late = await deploy('Late Coin', 'LATE');
  const block = await chain.getBlockNumber();
  await pay(late);
  // As if the address had read past this block on a chain that then replaced it.
  await setMeta(db, `tokenDiscovery.31337.${me.toLowerCase()}`, String(block + 5));
  await discovery.scan();
  expect(found()).toContain(late);

  // An address archived while a token came to it, then back: its own blocks are read.
  await accounts.create({ label: 'one' });
  const other = await accounts.create({ label: 'two' });
  expect(other.index).toBe(1);
  await discovery.scan();
  await accounts.setArchived(other.index, true);
  const missed = await deploy('Missed Coin', 'MISS');
  await pay(missed, other.address);
  await discovery.scan();
  expect(found()).not.toContain(missed);
  await accounts.setArchived(other.index, false);
  await discovery.scan();
  expect(found()).toContain(missed);

  // A network that starts to show: scanned with no unlock.
  const before = discovery.getState().phase;
  expect(before).toBe('idle');
  const second = { ...LOCAL, key: 'custom-31337b', rpcUrls: [RPC] };
  ns.networks = [LOCAL, second];
  let scans = 0;
  const off = discovery.subscribe(() => void (discovery.getState().phase === 'scanning' && scans++));
  for (const l of listeners) l();
  await until(() => scans > 0 && discovery.getState().phase === 'idle');
  off();
});


it("token discovery: an RPC's rate limit (a real -32005 answer) keeps the token waiting; a full list does not mark the range read", async () => {
  const deployer = new Wallet('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', chain);
  const deploy = async (name: string, symbol: string) => (await (await deployer.sendTransaction({ data: NAMED_CODE + AbiCoder.defaultAbiCoder().encode(['string', 'string'], [name, symbol]).slice(2) })).wait())!.contractAddress!.toLowerCase();
  const words = Wallet.createRandom().mnemonic!.phrase;
  const db = await openWalletDb(memorySql(), words);
  const accounts = createAccounts();
  await accounts.open(db, words);
  const me = accounts.signer(0).address;
  const pay = async (token: string) => (await (await deployer.sendTransaction({ to: token, data: ERC20.encodeFunctionData('transfer', [me, 1n]) })).wait())!.blockNumber;
  // Four tokens to the address, each in its own block.
  const four: string[] = [];
  const paid: number[] = [];
  for (let i = 0; i < 4; i++) {
    four.push(await deploy(`Rate ${i}`, `R${i}`));
    paid.push(await pay(four[i]!));
  }
  // An RPC that answers eth_call with a rate limit while `limited` holds.
  type Call = { id: number; method: string };
  let limited = true;
  const proxy = Bun.serve({
    port: 0,
    fetch: async (req) => {
      // A batch too (the token reads go in batches of 3).
      const body = (await req.json()) as Call | Call[];
      const one = async (call: Call): Promise<unknown> =>
        limited && call.method === 'eth_call'
          ? { jsonrpc: '2.0', id: call.id, error: { code: -32005, message: 'Rate limit exceeded' } }
          : (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(call) })).json();
      return Response.json(Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body));
    },
  });
  try {
    const net = { ...LOCAL, rpcUrls: [`http://127.0.0.1:${proxy.port}`] };
    const networks = store<NetworksState>({ phase: 'ready', networks: [net], active: net, showTestnets: true, error: null });
    const tokens = createTokens({ networks });
    await tokens.open(db, words);
    const found = () => tokens.getState().tokens.filter((t) => t.chainId === 31337 && !t.builtIn).map((t) => t.address);
    // Room for three, one learned a scan.
    const discovery = createTokenDiscovery({ networks, accounts, tokens, windowBlocks: 50, maxWaiting: 3, learnPerScan: 1 });
    await discovery.open(db, words);
    await discovery.scan();
    // The rate limit: nothing learned, and nothing dropped.
    expect(found()).toEqual([]);
    const waiting = () => getMeta(db, 'tokenDiscovery.waiting.31337').then((v) => JSON.parse(v ?? '[]') as string[]);
    expect((await waiting()).length).toBe(3);
    // The list was full: read up to the block before the fourth token's.
    expect(Number(await getMeta(db, `tokenDiscovery.31337.${me.toLowerCase()}`))).toBe(paid[3]! - 1);
    // The RPC answers again: one a scan, and the fourth joins once the list has room.
    limited = false;
    // Six scans: the known ones do not fill the list again (four would be enough).
    for (let i = 0; i < 6 && found().length < 4; i++) await discovery.scan();
    expect(new Set(found())).toEqual(new Set(four));
    expect(Number(await getMeta(db, `tokenDiscovery.31337.${me.toLowerCase()}`))).toBe(await chain.getBlockNumber());
  } finally {
    proxy.stop(true);
  }
});

it('token discovery: a flood of ads in one block, more than the list holds, delays a real token in that block, and does not hide it; the refusals go once the scans start after the block', async () => {
  const deployer = new Wallet('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', chain);
  const deploy = async (name: string, symbol: string) => (await (await deployer.sendTransaction({ data: NAMED_CODE + AbiCoder.defaultAbiCoder().encode(['string', 'string'], [name, symbol]).slice(2) })).wait())!.contractAddress!.toLowerCase();
  const words = Wallet.createRandom().mnemonic!.phrase;
  const db = await openWalletDb(memorySql(), words);
  const accounts = createAccounts();
  await accounts.open(db, words);
  const me = accounts.signer(0).address;
  const ads: string[] = [];
  for (let i = 0; i < 7; i++) ads.push(await deploy(`Visit claim-${i}.com`, `AD${i}`));
  const good = await deploy('Flood Coin', 'FLD');
  // All eight transfers in one block: the ads first, the real token last.
  await chain.send('evm_setAutomine', [false]);
  let nonce = await deployer.getNonce();
  const sent = [];
  for (const token of [...ads, good]) sent.push(await deployer.sendTransaction({ to: token, data: ERC20.encodeFunctionData('transfer', [me, 1n]), nonce: nonce++, gasLimit: 100_000n }));
  await chain.send('evm_mine', []);
  await chain.send('evm_setAutomine', [true]);
  const block = (await sent[0]!.wait())!.blockNumber;
  for (const t of sent) expect((await t.wait())!.blockNumber).toBe(block);
  const networks = store<NetworksState>({ phase: 'ready', networks: [LOCAL], active: LOCAL, showTestnets: true, error: null });
  const tokens = createTokens({ networks });
  await tokens.open(db, words);
  const found = () => tokens.getState().tokens.filter((t) => t.chainId === 31337 && !t.builtIn).map((t) => t.address);
  const cursor = async () => Number(await getMeta(db, `tokenDiscovery.31337.${me.toLowerCase()}`));
  const refused = async () => (JSON.parse((await getMeta(db, 'tokenDiscovery.refused.31337')) ?? '[]') as Array<{ a: string; b: number }>).map((r) => r.a);
  // Room for three, two learned a scan.
  const discovery = createTokenDiscovery({ networks, accounts, tokens, windowBlocks: 50, reorgBlocks: 2, maxWaiting: 3, learnPerScan: 2 });
  await discovery.open(db, words);
  let scans = 0;
  while (!found().includes(good) && scans < 10) {
    await discovery.scan();
    scans++;
    // Until the block is done, it is read again: the cursor stays before it.
    if (!found().includes(good)) expect(await cursor()).toBeLessThan(block);
  }
  // Seven ads and a token, two a scan: about four scans, with no loop.
  expect(found()).toEqual([good]);
  expect(scans).toBeLessThanOrEqual(6);
  expect(new Set(await refused())).toEqual(new Set(ads));
  expect(await cursor()).toBe(await chain.getBlockNumber());
  // Blocks later: the next scan still reads that block again (its start is the saved block less 2), the one after starts after it, and its refusals go.
  await chain.send('anvil_mine', ['0x5']);
  await discovery.scan();
  expect(new Set(await refused())).toEqual(new Set(ads));
  await discovery.scan();
  expect(await refused()).toEqual([]);
  expect(found()).toEqual([good]);
  await discovery.close();
});
