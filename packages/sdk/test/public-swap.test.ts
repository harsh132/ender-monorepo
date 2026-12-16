// `bun test` in packages/sdk: a public swap on Uniswap v4. Offline, on a local anvil chain with
// Sepolia's chain ID: the refusals. With SWAP_FORK_RPC (a Sepolia RPC), on an anvil fork of Sepolia:
// real swaps both ways through the real router, Permit2 and USDC, with no real funds.
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { Interface, JsonRpcProvider, Wallet, getAddress, parseEther } from 'ethers';

import {
  BUILT_IN_NETWORKS,
  BUILT_IN_TOKENS,
  SIMPLE_7702_ACCOUNT,
  SWAPS,
  createAccounts,
  createBatch,
  createPublicSwap,
  createSend,
  openWalletDb,
  type ListedToken,
  type NetworkInfo,
  type NetworksState,
  type OpenSql,
  type SendPreview,
  type Sql,
  type Store,
  type SwapAsk,
  type SwapRouter,
  type TokensState,
} from '../src';
import { ACCOUNT_CODE } from './simple-7702';

const ANVIL = Bun.which('anvil');
const FORK = process.env.SWAP_FORK_RPC ?? '';
const USDC = SWAPS.sepolia!.usdc;
const ERC20 = new Interface(['function balanceOf(address) view returns (uint256)']);

const store = <S>(state: S): Store<S> => ({ getState: () => state, subscribe: () => () => {} });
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

const anvils: ReturnType<typeof Bun.spawn>[] = [];
afterAll(() => anvils.forEach((a) => a.kill()));

/** An anvil chain with Sepolia's chain ID (a fork of Sepolia with `fork`), and the services on it. */
const setup = async (fork?: string, swaps?: SwapRouter) => {
  const port = 21_545 + Math.floor(Math.random() * 1000);
  const rpc = `http://127.0.0.1:${port}`;
  anvils.push(Bun.spawn([ANVIL!, '--port', String(port), '--chain-id', '11155111', '--silent', ...(fork ? ['--fork-url', fork] : [])], { stdout: 'ignore', stderr: 'ignore' }));
  const chain = new JsonRpcProvider(rpc, 11155111, { staticNetwork: true, cacheTimeout: -1 });
  for (let i = 0; ; i++) {
    try {
      await chain.getBlockNumber();
      break;
    } catch (e) {
      if (i > 200) throw e;
      await Bun.sleep(100);
    }
  }
  const words = Wallet.createRandom().mnemonic!.phrase;
  const db = await openWalletDb(memorySql(), words);
  const accounts = createAccounts();
  await accounts.open(db, words);
  const address = accounts.signer(0).address;
  await chain.send('anvil_setBalance', [address, `0x${parseEther('1').toString(16)}`]);
  const sepolia: NetworkInfo = { ...BUILT_IN_NETWORKS.find((n) => n.key === 'sepolia')!, rpcUrls: [rpc] };
  const custom: NetworkInfo = { ...sepolia, key: 'custom-11155111', builtIn: false };
  const networks = store<NetworksState>({ phase: 'ready', networks: [sepolia, custom, ...BUILT_IN_NETWORKS.filter((n) => n.key === 'ethereum' || n.key === 'polygon').map((n) => ({ ...n, rpcUrls: [rpc] }))], active: sepolia, showTestnets: true, error: null });
  const builtIns: ListedToken[] = [11155111, 1].flatMap((chainId) => BUILT_IN_TOKENS[chainId]!.map((t) => ({ ...t, chainId, builtIn: true })));
  const tokens = store<TokensState>({ phase: 'ready', tokens: builtIns, error: null });
  const send = createSend({ networks, accounts, tokens, pollMs: 50 });
  await send.open(db, words);
  const batch = createBatch({ networks, accounts });
  // RAILGUN's contract here: an address with no code, which takes each call.
  const shield = { callOf: async (d: { token: string; amount: bigint }) => ({ to: RAILGUN, data: `0x5111${d.token.slice(2)}${d.amount.toString(16).padStart(64, '0')}`, value: 0n, feeBasisPoints: 25 }) };
  const swap = createPublicSwap({ networks, tokens, accounts, send, batch, swaps, shield });
  const reopen = async () => (await send.close(), send.open(db, words));
  return { chain, address, send, swap, reopen, noBatch: createPublicSwap({ networks, tokens, accounts, send }) };
};

const RAILGUN = '0x3333333333333333333333333333333333333333';
const refused = (p: Promise<unknown>) => p.then(() => null, (e: Error) => e.message);

(ANVIL ? test : test.skip)('public swap: the refusals', async () => {
  const w = await setup();
  const native = { network: 'sepolia', from: 0, sell: null, amount: '0.01' };
  expect(await refused(w.swap.preview({ ...native, network: 'custom-11155111' }))).toBe('A swap does not run on that network.');
  expect(await refused(w.swap.preview({ ...native, sell: '0xfff9976782d46cc05630d1f6ebab18b2324d6b14' }))).toBe('Only ETH and USDC can be swapped on Sepolia.');
  // No code at USDC on this chain: nothing held.
  expect(await refused(w.swap.preview({ ...native, sell: USDC, amount: '5' }))).toBe('There is not enough USDC at this address.');
  // One transaction needs the batches.
  expect(await refused(w.noBatch.preview({ ...native, sell: USDC, amount: '5', oneTransaction: true }))).toBe('A swap in one transaction needs batches, which this wallet does not have.');
  // No quoter here: no quote.
  expect(await refused(w.swap.preview(native))).toBe('No Uniswap pool gave a quote for this swap.');
  // The send takes only a public swap's previews, and a fresh one.
  const old = { kind: 'public-swap', swap: { deadline: Math.floor(Date.now() / 1000) + 60 } } as unknown as SendPreview;
  expect(await refused(w.swap.send(old))).toBe('The quote is too old. Preview the swap again.');
  expect(await refused(w.swap.send({ ...old, kind: 'send' }))).toBe('That preview is no public swap.');
}, 30_000);

/** Code that answers each call with 10 000 000: a balance, or an allowance, of 10 USDC. And code that refuses each call. */
const TEN = `0x62${(10_000_000).toString(16).padStart(6, '0')}5f5260205ff3`;
const REFUSES = '0x5f5ffd';

(ANVIL ? test : test.skip)('public swap: any two tokens by a swap service: the approve of exactly the amount, then the swap; a service that fails is left out', async () => {
  const asked: SwapAsk[] = [];
  const list = ['A', 'B'].map((name, i) => ({ name, contract: `0x${String(i + 1).repeat(40)}` }));
  const swaps: SwapRouter = {
    // B only goes to another network.
    services: (_, toChainId) => (toChainId === undefined ? list : toChainId === 1 ? [list[1]!] : []),
    route: async (ask) => {
      asked.push(ask);
      const s = list.find((x) => ask.services.includes(x.name))!;
      return { service: s.name, to: s.contract, data: '0xabcd', value: ask.sell.token === null ? ask.amount : 0n, quote: 1_000_000n, least: 990_000n, ...(ask.arrives ? { seconds: 7 } : {}) };
    },
    arrival: async () => null,
  };
  const w = await setup(undefined, swaps);
  const WETH = '0xfff9976782d46cc05630d1f6ebab18b2324d6b14';
  await w.chain.send('anvil_setCode', [USDC, TEN]);
  await w.chain.send('anvil_setCode', [SIMPLE_7702_ACCOUNT, ACCOUNT_CODE]);
  const draft = { network: 'sepolia', from: 0, sell: USDC, buy: WETH, amount: '5' };
  const approves = new Interface(['function approve(address,uint256)']);
  const approve = await w.swap.preview(draft);
  expect(approve).toMatchObject({ kind: 'approve', to: list[0]!.contract, token: USDC, buy: WETH, amount: '5000000', call: { to: getAddress(USDC), data: approves.encodeFunctionData('approve', [list[0]!.contract, 5_000_000n]), value: '0' } });
  // The record has what the swap buys.
  await w.swap.send(approve);
  expect(w.send.getState().transactions[0]).toMatchObject({ kind: 'approve', buy: WETH });
  expect(asked[0]).toMatchObject({ taker: w.address.toLowerCase(), amount: 5_000_000n, services: ['A', 'B'] });

  // Both have exactly the amount allowed: the swap, with no new approve.
  const whole = { ...draft, amount: '10' };
  expect(await w.swap.preview(whole)).toMatchObject({ kind: 'public-swap', to: list[0]!.contract, buy: WETH, amount: '10000000', swap: { service: 'A', quote: '1000000', minOut: '990000' }, call: { data: '0xabcd' } });
  // One transaction: a reset of the old allowance (USDT needs it), the approve, the swap, and the allowance back to 0.
  const one = await w.swap.preview({ ...draft, oneTransaction: true });
  expect(one.swap!.calls.map((c) => [c.to.toLowerCase(), c.data])).toEqual([
    [USDC, approves.encodeFunctionData('approve', [list[0]!.contract, 0n])],
    [USDC, approves.encodeFunctionData('approve', [list[0]!.contract, 5_000_000n])],
    [list[0]!.contract, '0xabcd'],
    [USDC, approves.encodeFunctionData('approve', [list[0]!.contract, 0n])],
  ]);

  // Into the private balance: one transaction, with exactly the least in RAILGUN's contract, from the address itself.
  const inside = await w.swap.preview({ ...draft, buy: null, into: 'private' });
  expect(inside).toMatchObject({ kind: 'public-swap', buy: null, receiver: 'private', swap: { buy: null, minOut: '990000' }, call: { to: w.address, delegateTo: SIMPLE_7702_ACCOUNT } });
  // The native currency is its wrapped token there: the route buys that.
  expect(asked.at(-1)!.buy).toEqual({ token: WETH, decimals: 18 });
  // The allowance of USDC is 10 already, of the swap's contract and of RAILGUN's: 0 first. WETH has none.
  expect(inside.swap!.calls.map((c) => [c.to.toLowerCase(), c.data, c.value])).toEqual([
    [USDC, approves.encodeFunctionData('approve', [list[0]!.contract, 0n]), '0'],
    [USDC, approves.encodeFunctionData('approve', [list[0]!.contract, 5_000_000n]), '0'],
    [list[0]!.contract, '0xabcd', '0'],
    [USDC, approves.encodeFunctionData('approve', [list[0]!.contract, 0n]), '0'],
    [WETH, approves.encodeFunctionData('approve', [RAILGUN, 990_000n]), '0'],
    [RAILGUN, `0x5111${WETH.slice(2)}${(990_000).toString(16).padStart(64, '0')}`, '0'],
  ]);
  expect((await w.swap.preview({ ...draft, sell: null, buy: USDC, amount: '0.1', into: 'private' })).swap!.calls.map((c) => [c.to.toLowerCase(), c.value])).toEqual([[list[0]!.contract, '100000000000000000'], [USDC, '0'], [USDC, '0'], [RAILGUN, '0']]);
  expect(await refused(w.swap.preview({ ...draft, sell: WETH, buy: null, into: 'private' }))).toBe('A swap needs two different tokens.');

  // To another network: the approve, then the service's call. What arrives is a token of that network, at the receiver there.
  const far = { ...draft, buy: BUILT_IN_TOKENS[1]![0]!.address, arrives: { network: 'ethereum', to: ` ${getAddress(RAILGUN)} ` } };
  const bridge = { receiver: RAILGUN, toChainId: 1, buy: far.buy };
  const step = await w.swap.preview(far);
  expect(step).toMatchObject({ kind: 'approve', to: list[1]!.contract, ...bridge });
  expect(asked.at(-1)).toMatchObject({ buy: { token: far.buy, decimals: 6 }, services: ['B'], arrives: { chainId: 1, receiver: RAILGUN } });
  const over = await w.swap.preview({ ...far, amount: '10' });
  expect(over).toMatchObject({ kind: 'public-swap', call: { data: '0xabcd' }, swap: { service: 'B', toNetwork: 'ethereum', seconds: 7, buySymbol: 'USDC' }, ...bridge });
  await w.swap.send(over);
  const id = () => w.send.getState().transactions[0]!;
  for (let i = 0; i < 100 && id().status === 'pending'; i++) await Bun.sleep(50);
  expect(id()).toMatchObject({ kind: 'public-swap', status: 'confirmed', ...bridge });
  // Its end stays in the row, also after a lock; a second answer does not change it.
  const arrival = { status: 'arrived', hash: `0x${'ab'.repeat(32)}`, amount: '995000' } as const;
  await w.send.arrived(id().id, arrival);
  await w.send.arrived(id().id, { status: 'failed' });
  await w.reopen();
  expect(id()).toMatchObject({ kind: 'public-swap', ...bridge, arrival });
  // Across gives a contract WETH, not ETH: refused. An address with a delegation gets ETH; a contract gets a token.
  const eth = { ...far, sell: null, buy: null, amount: '0.1' };
  expect((await w.swap.preview(eth)).kind).toBe('public-swap');
  await w.chain.send('anvil_setCode', [RAILGUN, `0xef0100${SIMPLE_7702_ACCOUNT.slice(2)}`]);
  expect((await w.swap.preview(eth)).kind).toBe('public-swap');
  await w.chain.send('anvil_setCode', [RAILGUN, REFUSES]);
  expect(await refused(w.swap.preview(eth))).toBe('That address is a contract on Ethereum. A bridge cannot give it ETH: choose another token.');
  expect((await w.swap.preview({ ...eth, buy: far.buy })).kind).toBe('public-swap');
  await w.chain.send('anvil_setCode', [RAILGUN, '0x']);
  expect(await refused(w.swap.preview({ ...far, buy: null, arrives: { network: 'polygon', to: RAILGUN } }))).toBe('Money cannot go from Sepolia to Polygon yet.');
  expect(await refused(w.swap.preview({ ...far, arrives: { network: 'ethereum', to: 'x' } }))).toBe('That is not a valid address.');
  expect(await refused(w.swap.preview({ ...far, into: 'private' }))).toBe('That network is not in the list.');

  // A's swap fails: B. Both fail: an error for this pair, as Uniswap's pools are of ETH and USDC only.
  await w.chain.send('anvil_setCode', [list[0]!.contract, REFUSES]);
  expect((await w.swap.preview(whole)).swap!.service).toBe('B');
  expect((await w.swap.preview({ ...draft, sell: null, amount: '0.1' })).swap!.service).toBe('B');
  await w.chain.send('anvil_setCode', [list[1]!.contract, REFUSES]);
  expect(await refused(w.swap.preview(whole))).not.toBeNull();
  expect(await refused(w.swap.preview({ ...draft, sell: null, buy: USDC, amount: '0.1' }))).toBe('No Uniswap pool gave a quote for this swap.');
  expect(await refused(w.swap.preview({ ...draft, buy: USDC }))).toBe('A swap needs two different tokens.');
}, 30_000);

(ANVIL && FORK ? test : test.skip)(
  'public swap: on a fork of Sepolia, ETH for USDC, then USDC back through Permit2, each recorded',
  async () => {
    const w = await setup(FORK);
    const usdcOf = async () => BigInt(await w.chain.call({ to: USDC, data: ERC20.encodeFunctionData('balanceOf', [w.address]) }));
    const sent = async (p: SendPreview) => {
      const hash = await w.swap.send(p);
      const receipt = (await w.chain.waitForTransaction(hash))!;
      expect(receipt.status).toBe(1);
      return hash;
    };
    // ETH for USDC: one transaction, the router's, with the value.
    const buy = await w.swap.preview({ network: 'sepolia', from: 0, sell: null, amount: '0.01' });
    expect(buy).toMatchObject({ kind: 'public-swap', token: null, symbol: 'ETH', amount: (10n ** 16n).toString(), call: { value: (10n ** 16n).toString() } });
    expect(buy.to.toLowerCase()).toBe(SWAPS.sepolia!.router);
    expect(BigInt(buy.swap!.minOut)).toBe((BigInt(buy.swap!.quote) * 9_900n) / 10_000n);
    await sent(buy);
    const got = await usdcOf();
    expect(got >= BigInt(buy.swap!.minOut)).toBe(true);
    // A larger amount approved first, then a smaller swap: each allowance is set again to the amount,
    // so that nothing stays approved after the swap.
    const big = await w.swap.preview({ network: 'sepolia', from: 0, sell: USDC, amount: (Number(got) / 1e6).toFixed(6) });
    expect(big.kind).toBe('approve');
    await sent(big);
    // USDC back: approve Permit2, then Permit2's approve of the router, then the swap.
    const half = got / 2n;
    const amount = (Number(half) / 1e6).toFixed(6);
    const step1 = await w.swap.preview({ network: 'sepolia', from: 0, sell: USDC, amount });
    expect(step1).toMatchObject({ kind: 'approve', to: '0x000000000022D473030F116dDEE9F6B43aC78BA3', token: USDC, call: { to: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238' } });
    await sent(step1);
    const step2 = await w.swap.preview({ network: 'sepolia', from: 0, sell: USDC, amount });
    expect(step2).toMatchObject({ kind: 'approve', call: { to: '0x000000000022D473030F116dDEE9F6B43aC78BA3' } });
    expect(step2.to.toLowerCase()).toBe(SWAPS.sepolia!.router);
    await sent(step2);
    // Some seconds later (the next preview's deadline is later than the allowance's): the swap, not a third approve.
    await Bun.sleep(1_500);
    const sell = await w.swap.preview({ network: 'sepolia', from: 0, sell: USDC, amount });
    expect(sell).toMatchObject({ kind: 'public-swap', token: USDC, symbol: 'USDC', call: { value: '0' } });
    // The swap's deadline is no later than Permit2's allowance (set by step 2's preview, a moment before).
    const [, expiry] = new Interface(['function allowance(address,address,address) view returns (uint160,uint48,uint48)']).decodeFunctionResult('allowance', await w.chain.call({ to: '0x000000000022D473030F116dDEE9F6B43aC78BA3', data: new Interface(['function allowance(address,address,address)']).encodeFunctionData('allowance', [w.address, USDC, SWAPS.sepolia!.router]) }));
    expect(sell.swap!.deadline).toBe(Number(expiry));
    const ethBefore = await w.chain.getBalance(w.address);
    await sent(sell);
    expect(await usdcOf()).toBe(got - BigInt(sell.amount));
    // Nothing stays approved: Permit2 used both allowances whole.
    expect(BigInt(await w.chain.call({ to: USDC, data: new Interface(['function allowance(address,address)']).encodeFunctionData('allowance', [w.address, '0x000000000022D473030F116dDEE9F6B43aC78BA3']) }))).toBe(0n);
    // The ETH that came: at least the least, less the gas that the swap paid.
    expect((await w.chain.getBalance(w.address)) > ethBefore).toBe(true);
    console.log(`fork: 0.01 ETH gave ${got} USDC units (quote ${buy.swap!.quote}, least ${buy.swap!.minOut}); ${sell.amount} back (quote ${sell.swap!.quote} wei)`);
    // Recorded, each with its kind; none of them is a private spend.
    await new Promise((r) => setTimeout(r, 300));
    expect(w.send.getState().transactions.map((t) => t.kind).sort()).toEqual(['approve', 'approve', 'approve', 'public-swap', 'public-swap']);
  },
  180_000,
);

(ANVIL && FORK ? test : test.skip)(
  "public swap: on a fork of Sepolia, USDC for ETH in one transaction (both approves and the swap, through the address's EIP-7702 account)",
  async () => {
    const w = await setup(FORK);
    const usdcOf = async () => BigInt(await w.chain.call({ to: USDC, data: ERC20.encodeFunctionData('balanceOf', [w.address]) }));
    const sent = async (p: SendPreview) => {
      const hash = await w.swap.send(p);
      // Not `waitForTransaction`: when the receipt is not there at its first ask, it waits for a block after the one that has it.
      let receipt = await w.chain.getTransactionReceipt(hash);
      for (let i = 0; !receipt && i < 100; i++) receipt = await Bun.sleep(100).then(() => w.chain.getTransactionReceipt(hash));
      expect(receipt!.status).toBe(1);
      return receipt!;
    };
    await sent(await w.swap.preview({ network: 'sepolia', from: 0, sell: null, amount: '0.01' }));
    const got = await usdcOf();
    const amount = (Number(got / 2n) / 1e6).toFixed(6);
    // No approve first: one preview, the swap, as a batch with the delegation.
    const sell = await w.swap.preview({ network: 'sepolia', from: 0, sell: USDC, amount, oneTransaction: true });
    expect(sell).toMatchObject({ kind: 'public-swap', token: USDC, symbol: 'USDC', call: { value: '0', delegateTo: SIMPLE_7702_ACCOUNT } });
    expect(sell.call!.to.toLowerCase()).toBe(w.address.toLowerCase());
    expect(sell.to.toLowerCase()).toBe(SWAPS.sepolia!.router);
    // Both approves, the swap, and both allowances set to 0 after it (a partial fill would leave some).
    const PERMIT2_ADDRESS = '0x000000000022d473030f116ddee9f6b43ac78ba3';
    expect(sell.swap!.calls.map((c) => c.to.toLowerCase())).toEqual([USDC, PERMIT2_ADDRESS, SWAPS.sepolia!.router, USDC, PERMIT2_ADDRESS]);
    const approve = new Interface(['function approve(address,uint256)', 'function approve(address,address,uint160,uint48)']);
    expect(approve.decodeFunctionData('approve(address,uint256)', sell.swap!.calls[3]!.data).map(String)).toEqual([getAddress(PERMIT2_ADDRESS), '0']);
    expect(approve.decodeFunctionData('approve(address,address,uint160,uint48)', sell.swap!.calls[4]!.data).map(String)).toEqual([getAddress(USDC), getAddress(SWAPS.sepolia!.router), '0', '0']);
    const ethBefore = await w.chain.getBalance(w.address);
    const receipt = await sent(sell);
    expect(receipt.type).toBe(4);
    expect(await usdcOf()).toBe(got - BigInt(sell.amount));
    expect((await w.chain.getBalance(w.address)) > ethBefore).toBe(true);
    // The address delegates now; nothing stays approved, to Permit2 or in it.
    expect((await w.chain.getCode(w.address)).toLowerCase()).toBe(`0xef0100${SIMPLE_7702_ACCOUNT.slice(2).toLowerCase()}`);
    expect(BigInt(await w.chain.call({ to: USDC, data: new Interface(['function allowance(address,address)']).encodeFunctionData('allowance', [w.address, '0x000000000022D473030F116dDEE9F6B43aC78BA3']) }))).toBe(0n);
    const [left] = new Interface(['function allowance(address,address,address) view returns (uint160,uint48,uint48)']).decodeFunctionResult('allowance', await w.chain.call({ to: '0x000000000022D473030F116dDEE9F6B43aC78BA3', data: new Interface(['function allowance(address,address,address)']).encodeFunctionData('allowance', [w.address, USDC, SWAPS.sepolia!.router]) }));
    expect(left).toBe(0n);
    // A delegated address still buys with ETH (the router sends what a partial fill leaves back to it).
    await sent(await w.swap.preview({ network: 'sepolia', from: 0, sell: null, amount: '0.001' }));
    await new Promise((r) => setTimeout(r, 300));
    expect(w.send.getState().transactions.map((t) => t.kind)).toEqual(['public-swap', 'public-swap', 'public-swap']);
  },
  180_000,
);
