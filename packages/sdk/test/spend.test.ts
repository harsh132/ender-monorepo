// `bun test` in packages/sdk: make public and private send, on a local anvil chain with Sepolia's
// chain ID. The engine is a fake that estimates and "proves"; the RAILGUN proof itself runs in the
// extension's e2e on a fork of Sepolia. Without anvil (Foundry) on the PATH, these tests are skipped.
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { AbiCoder, Interface, JsonRpcProvider, Transaction, Wallet, getAddress, parseEther } from 'ethers';

import {
  BUILT_IN_NETWORKS,
  BUILT_IN_TOKENS,
  SWAPS,
  SendError,
  createAccounts,
  createSend,
  createSpend,
  mayStillArrive,
  openWalletDb,
  type Balance,
  type BalancesState,
  type Engine,
  type Broadcaster,
  type EngineCommand,
  type EngineEvent,
  type ListedToken,
  type NetworkInfo,
  type NetworksState,
  type OpenSql,
  type SendState,
  type SpendCall,
  type SwapAsk,
  type SwapRouter,
  type SponsorOptions,
  type Sql,
  type Store,
  type TokensState,
} from '../src';
import { engineKey, normaliseMnemonic } from '../src/keys';

const ANVIL = Bun.which('anvil');
const PORT = 20_545 + Math.floor(Math.random() * 1000);
const RPC = `http://127.0.0.1:${PORT}`;
const WETH = '0xfff9976782d46cc05630d1f6ebab18b2324d6b14';
/** The 0zk address of the phrase "test test test test test test test test test test test junk". */
const OTHER_ZK = '0zk1qyk9nn28x0u3rwn5pknglda68wrn7gw6anjw8gg94mcj6eq5u48tlrv7j6fe3z53lama02nutwtcqc979wnce0qwly4y7w4rls5cq040g7z8eagshxrw5ajy990';
const SEPOLIA: NetworkInfo = { ...BUILT_IN_NETWORKS.find((n) => n.key === 'sepolia')!, rpcUrls: [RPC] };
const ADDED: NetworkInfo = { ...SEPOLIA, key: 'custom-31337', chainId: 31337, builtIn: false };
/** The RAILGUN contract of the fake proved call: an address with no code, so any call to it succeeds. */
const PROXY = Wallet.createRandom().address;

/** The wallet's one-time address, as the fake engine gives it. */
const ONE_TIME = Wallet.createRandom().address.toLowerCase();

/** What the fake spend makes, and its proved call, which has it. */
const MADE = `0x${'c0'.repeat(32)}`;
const CALL = `0x7a11${MADE.slice(2)}`;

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

let anvil: ReturnType<typeof Bun.spawn> | null = null;
let chain: JsonRpcProvider;

beforeAll(async () => {
  if (!ANVIL) return;
  anvil = Bun.spawn([ANVIL, '--port', String(PORT), '--chain-id', '11155111', '--silent'], { stdout: 'ignore', stderr: 'ignore' });
  chain = new JsonRpcProvider(RPC, 11155111, { staticNetwork: true, cacheTimeout: -1 });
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

const until = async (check: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await Bun.sleep(20);
  }
};

const USDC = SWAPS.sepolia!.usdc;
/** Answers every call with (19 USDC, 100000 gas): a stand-in for Uniswap's V4Quoter, at its address. */
const QUOTE_CODE = '0x6080604052348015600e575f80fd5b505f366060630121eac0620186a06040516020016035929190918252602082015260400190565b6040516020818303038152906040529050915050805190602001f3';

const row = (raw: string, bucket = 'Spendable', token = WETH): Balance => ({ network: 'sepolia', chainId: 11155111, token, symbol: token === WETH ? 'WETH' : 'USDC', builtIn: true, bucket, raw, amount: raw });

/**
 * A wallet with the services that a spend needs: the address book, the send, and fakes of the
 * engine and of the private balances (2 WETH spendable, and 7 WETH still pending, which a spend
 * cannot use). `hold`: the proof waits for `release`.
 */
const setup = async (opts: { found?: () => string[]; lostMs?: number; answerMs?: number; broadcaster?: Broadcaster | null; broadcast?: () => Promise<string>; sponsor?: SponsorOptions; networks?: NetworkInfo[]; hold?: boolean; estimate?: (c: EngineCommand) => Promise<void>; swaps?: SwapRouter; swapFee?: number; proved?: () => Promise<SpendCall>; send?: (s: ReturnType<typeof createSend>) => Parameters<typeof createSpend>[0]['send'] } = {}) => {
  const words = Wallet.createRandom().mnemonic!.phrase;
  const db = await openWalletDb(memorySql(), words);
  const accounts = createAccounts();
  await accounts.open(db, words);
  const address = accounts.signer(0).address;
  await chain.send('anvil_setBalance', [address, `0x${parseEther('1').toString(16)}`]);
  const list = opts.networks ?? [SEPOLIA];
  const networks = store<NetworksState>({ phase: 'ready', networks: list, active: list[0]!, showTestnets: true, error: null });
  const builtIns: ListedToken[] = BUILT_IN_TOKENS[11155111]!.map((t) => ({ ...t, chainId: 11155111, builtIn: true }));
  const tokens = store<TokensState>({ phase: 'ready', tokens: builtIns, error: null });
  const commands: EngineCommand[] = [];
  const listeners = new Set<(e: EngineEvent) => void>();
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  const engine: Engine = {
    send: async <T>(c: EngineCommand): Promise<T> => {
      commands.push(c);
      if (c.type === 'estimateSpend') {
        await opts.estimate?.(c);
        // With a broadcaster: its fee at this estimate, 0.003 of its token.
        return { gasEstimate: 100_000n, feeBasisPoints: 0, ...(c.broadcaster ? { broadcasterFee: 3n * 10n ** 15n } : {}) } as T;
      }
      if (c.type === 'findSpend') return (opts.found?.() ?? []) as T;
      if (c.type === 'findBroadcaster') return (opts.broadcaster ?? null) as T;
      if (c.type === 'broadcast') return (opts.broadcast ? await opts.broadcast() : `0x${'b0'.repeat(32)}`) as T;
      if (c.type === 'railgunFees') return { shield: 25, unshield: opts.swapFee ?? 25 } as T;
      if (c.type === 'oneTimeAddress') return ONE_TIME as T;
      if (c.type === 'estimateRun') {
        await opts.estimate?.(c);
        // As RAILGUN's estimate: calls that spend more than the one-time address gets after the fee fail.
        const fee = BigInt(opts.swapFee ?? 25);
        const router = c.run.calls.find((x) => x.to === SWAPS.sepolia!.router);
        if (router && decodeSwap(router.data).amountIn > c.run.unshield!.amount - (c.run.unshield!.amount * fee) / 10_000n) throw new Error('RelayAdapt: insufficient balance');
        return { gasEstimate: router ? 200_000n : 100_000n, feeBasisPoints: Number(fee) } as T;
      }
      if (c.type === 'proveSpend' || c.type === 'proveRun') {
        for (const progress of [0.5, 1]) listeners.forEach((l) => l({ event: 'proof', progress }));
        if (opts.hold) await held;
        return (opts.proved ? await opts.proved() : { to: PROXY, data: CALL, value: 0n, nullifiers: ['0x0a'], commitments: [MADE] }) as T;
      }
      throw new Error(`unexpected ${c.type}`);
    },
    onEvent: (l) => (listeners.add(l), () => listeners.delete(l)),
    restart: () => {},
  };
  const loads: string[] = [];
  let updatedAt: number | null = null;
  let checkedAt = 1;
  const changed = new Set<() => void>();
  let refreshes = 0;
  let holds = false;
  const balances = {
    getState: (): BalancesState => ({
      phase: 'ready',
      railgunAddress: '0zk-own',
      balances: [row('2000000000000000000'), row('7000000000000000000', 'ShieldPending'), row('50000000', 'Spendable', USDC)],
      scans: [{ network: 'sepolia', status: 'done', progress: 1, checkedAt, updatedAt, error: null, failures: 0, readyAt: null, txidPaused: false }],
      error: null,
      msPerHash: null,
    }),
    loadNetwork: async (key: string) => void loads.push(key),
    walletId: () => 'w1',
    subscribe: (l: () => void) => (changed.add(l), () => changed.delete(l)),
    // A scan that ends at once.
    refresh: async () => {
      refreshes += 1;
      if (!holds) scanned();
    },
  };
  /** A scan that started at `at` ends. */
  const scanned = (at = Date.now()) => {
    checkedAt = at;
    changed.forEach((l) => l());
  };
  const send = createSend({ networks, accounts, tokens, pollMs: 50 });
  await send.open(db, words);
  const spend = createSpend({ engine, networks, tokens, accounts, balances, send: opts.send ? opts.send(send) : send, sponsor: opts.sponsor, swaps: opts.swaps, lostMs: opts.lostMs, answerMs: opts.answerMs });
  await spend.open(db, words);
  return { words, db, address, accounts, send, spend, commands, scanned, hold: () => void (holds = true), refreshes: () => refreshes, loads, release, setUpdated: (t: number) => (updatedAt = t) };
};

const it = ANVIL ? test : test.skip;
const refused = (p: Promise<unknown>) => p.then(() => null, (e: Error) => e.message);

it('spend: make public checks the spendable balance and gets the estimate; the send proves, then signs the proved call', async () => {
  const w = await setup();
  const to = Wallet.createRandom().address.toLowerCase();
  const p = await w.spend.preview({ kind: 'unshield', network: 'sepolia', from: 0, token: null, amount: '1.5', to });
  expect(p).toMatchObject({
    kind: 'unshield',
    to: getAddress(to),
    token: null,
    symbol: 'ETH',
    amount: '1500000000000000000',
    gasLimit: '120000',
    call: null,
    railgunFee: '3750000000000000',
    spend: { token: WETH, oneTime: ONE_TIME, gasEstimate: '100000' },
  });
  // The native currency leaves as its wrapped token, and pays out as ETH.
  const key = engineKey(normaliseMnemonic(w.words));
  // It runs at the one-time address, which pays the receiver.
  const run = { networkName: 'Ethereum_Sepolia', walletId: 'w1', from: ONE_TIME, unshield: { token: WETH, amount: 1_500_000_000_000_000_000n }, calls: [], pay: { token: null, to: getAddress(to), amount: 1_496_250_000_000_000_000n }, shield: [] };
  expect(w.commands).toEqual([{ type: 'oneTimeAddress', networkName: 'Ethereum_Sepolia', walletId: 'w1' }, { type: 'railgunFees', networkName: 'Ethereum_Sepolia' }, { type: 'estimateRun', run, encryptionKey: key }]);
  expect(w.loads).toEqual(['sepolia']);

  const seen: (number | null)[] = [];
  w.spend.subscribe(() => seen.push(w.spend.getState().proving?.progress ?? null));
  const hash = await w.spend.send(p);
  expect(seen).toEqual([0, 0.5, 1, null]);
  expect(w.commands[3]).toEqual({ type: 'proveRun', run, encryptionKey: key });
  const tx = (await chain.getTransaction(hash))!;
  expect([tx.to, tx.data, tx.gasLimit]).toEqual([PROXY, CALL, 120_000n]);
  await until(() => w.send.getState().transactions[0]?.status === 'confirmed');
  expect(w.send.getState().transactions[0]).toMatchObject({ kind: 'unshield', to: getAddress(to), symbol: 'ETH', amount: '1500000000000000000' });
});

it('spend: a native decimal edit preserves asset identity and uses the chosen units for a private transfer', async () => {
  const w = await setup({ networks: [{ ...SEPOLIA, nativeCurrency: { ...SEPOLIA.nativeCurrency, decimals: 17 } }] });
  const p = await w.spend.preview({ kind: 'transfer', network: 'sepolia', from: 0, token: null, amount: '1.5', to: OTHER_ZK });
  expect(p).toMatchObject({ token: null, builtIn: true, decimals: 17, symbol: 'ETH', amount: '150000000000000000', spend: { token: WETH } });
  expect(w.commands[0]).toMatchObject({ type: 'estimateSpend', spend: { to: OTHER_ZK, amount: 150000000000000000n } });
});

it('spend: a private send to a 0zk address, and the refusals', async () => {
  const w = await setup({ networks: [SEPOLIA, ADDED] });
  const p = await w.spend.preview({ kind: 'transfer', network: 'sepolia', from: 0, token: WETH, amount: '0.25', to: ` ${OTHER_ZK} ` });
  expect(p).toMatchObject({ kind: 'transfer', to: OTHER_ZK, token: WETH, symbol: 'WETH', railgunFee: null, spend: { token: WETH } });
  expect(p.spend!.oneTime).toBeUndefined();
  expect(w.commands[0]).toMatchObject({ type: 'estimateSpend', spend: { kind: 'transfer', to: OTHER_ZK } });

  const draft = { kind: 'transfer' as const, network: 'sepolia', from: 0, token: WETH, amount: '0.25', to: OTHER_ZK };
  expect(await refused(w.spend.preview({ ...draft, to: '0x0000000000000000000000000000000000000001' }))).toBe('That is not a RAILGUN address (0zk…).');
  expect(await refused(w.spend.preview({ ...draft, kind: 'unshield', to: OTHER_ZK }))).toBe('That is not a valid address.');
  // 2 WETH are spendable; the 7 WETH that wait for their proof of innocence are not.
  expect(await refused(w.spend.preview({ ...draft, amount: '3' }))).toBe('There is not enough spendable WETH in the private balance.');
  expect(await refused(w.spend.preview({ ...draft, token: null, amount: '3' }))).toBe('There is not enough spendable WETH in the private balance.');
  expect(await refused(w.spend.preview({ ...draft, network: 'custom-31337' }))).toBe('RAILGUN does not run on that network.');
  expect(w.commands).toHaveLength(1);
  w.spend.close();
  expect(await refused(w.spend.preview(draft))).toBe('The private balance is not open yet.');
  expect(await refused(w.spend.send(p))).toBe('Unlock the wallet first.');
});

it('spend: a new spend waits while the last one is pending, and after its confirmation until the engine gives the balances again', async () => {
  const w = await setup();
  const draft = { kind: 'transfer' as const, network: 'sepolia', from: 0, token: WETH, amount: '0.1', to: OTHER_ZK };
  await w.spend.send(await w.spend.preview(draft));
  // Pending, or confirmed with no balances from the engine since: the notes may still look unspent.
  expect(await refused(w.spend.preview(draft))).toBe('A private spend on this network is not settled yet. Try again in a minute.');
  await until(() => w.send.getState().transactions[0]?.status === 'confirmed');
  expect(await refused(w.spend.preview(draft))).toBe('A private spend on this network is not settled yet. Try again in a minute.');
  w.setUpdated(Date.now() + 1);
  expect(await w.spend.preview(draft)).toMatchObject({ kind: 'transfer' });
});

it('spend: a lock during the proof signs nothing, and one proof runs at a time', async () => {
  const w = await setup({ hold: true });
  const draft = { kind: 'unshield' as const, network: 'sepolia', from: 0, token: WETH, amount: '0.1', to: Wallet.createRandom().address };
  const p = await w.spend.preview(draft);
  const first = refused(w.spend.send(p));
  await until(() => w.spend.getState().proving?.progress === 1);
  expect(await refused(w.spend.send(p))).toBe('A private spend is being sent. Wait for it to end.');
  w.spend.close();
  w.release();
  expect(await first).toBe('The wallet was locked. Nothing was sent.');
  expect(w.send.getState().transactions).toEqual([]);
  expect(w.spend.getState()).toEqual({ phase: 'locked', proving: null });
});

it('spend: a proved call with an EIP-7702 authorization is sent as a type 4 transaction with it', async () => {
  // As a run: from a one-time address, which delegates to RAILGUN's relay contract.
  const ephemeral = Wallet.createRandom();
  const auth = await ephemeral.authorize({ address: PROXY, nonce: 0n, chainId: 11155111n });
  const w = await setup({
    proved: async () => ({
      to: ephemeral.address,
      data: '0x7a11',
      value: 0n,
      nullifiers: [],
      commitments: [],
      authorizationList: [{ address: auth.address, nonce: auth.nonce, chainId: auth.chainId, r: auth.signature.r, s: auth.signature.s, yParity: auth.signature.yParity }],
    }),
  });
  const p = await w.spend.preview({ kind: 'unshield', network: 'sepolia', from: 0, token: null, amount: '0.1', to: Wallet.createRandom().address });
  const hash = await w.spend.send(p);
  const tx = (await chain.getTransaction(hash))!;
  expect(tx.type).toBe(4);
  expect(tx.to).toBe(ephemeral.address);
  expect(tx.authorizationList?.map((a) => [a.address, a.nonce, a.chainId])).toEqual([[PROXY, 0n, 11155111n]]);
});

it('spend: a proved call that reverts on chain is not sent, and records nothing', async () => {
  // INVALID: every call to this address reverts, as a spend over notes that are spent already does.
  const reverting = Wallet.createRandom().address;
  await chain.send('anvil_setCode', [reverting, '0xfe']);
  const w = await setup({ proved: async () => ({ to: reverting, data: '0x7a11', value: 0n, nullifiers: [], commitments: [] }) });
  const p = await w.spend.preview({ kind: 'transfer', network: 'sepolia', from: 0, token: WETH, amount: '0.1', to: OTHER_ZK });
  expect(await refused(w.spend.send(p))).toBe('The spend would fail on chain: the private balance may not be up to date yet. Nothing was sent. Try again in a minute.');
  expect(w.send.getState().transactions).toEqual([]);
  expect(w.spend.getState().proving).toBeNull();
});

it('spend: a preview from an earlier unlock is not sent', async () => {
  const w = await setup();
  const p = await w.spend.preview({ kind: 'transfer', network: 'sepolia', from: 0, token: WETH, amount: '0.1', to: OTHER_ZK });
  w.spend.close();
  await w.spend.open(w.db, w.words);
  expect(await refused(w.spend.send(p))).toBe('This preview is from an earlier unlock. Preview it again.');
  expect(w.commands.filter((c) => c.type === 'proveSpend')).toEqual([]);
});

it('spend: no new spend while one is being sent, or while one is pending however old; a dropped one holds none', async () => {
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  let transactions: SendState['transactions'] = [];
  const w = await setup({
    send: (real) => ({
      ...real,
      getState: () => ({ ...real.getState(), transactions }),
      send: async () => {
        await gate;
        return '0x01';
      },
    }),
  });
  const draft = { kind: 'transfer' as const, network: 'sepolia', from: 0, token: WETH, amount: '0.1', to: OTHER_ZK };
  const sending = w.spend.send(await w.spend.preview(draft));
  await until(() => w.commands.some((c) => c.type === 'proveSpend'));
  await Bun.sleep(20);
  // The proof is done and the record is not written yet: still no second spend.
  expect(await refused(w.spend.preview(draft))).toBe('A private spend on this network is not settled yet. Try again in a minute.');
  release();
  await sending;
  // A pending spend holds new ones however old it is: a low fee can keep it in the mempool. Dropped
  // (the send service's `failed` with no block, long ago), it holds nothing.
  const old = { id: '11155111:0x02', chainId: 11155111, hash: '0x02', account: w.address.toLowerCase(), kind: 'transfer', status: 'pending' as const, to: OTHER_ZK, token: WETH, symbol: 'WETH', decimals: 18, amount: '1', submittedAt: Date.now() - 60 * 60_000, confirmedAt: null, blockNumber: null };
  transactions = [old];
  expect(await refused(w.spend.preview(draft))).toBe('A private spend on this network is not settled yet. Try again in a minute.');
  transactions = [{ ...old, status: 'failed', confirmedAt: Date.now() - 2 * 60_000 }];
  expect(await w.spend.preview(draft)).toMatchObject({ kind: 'transfer' });
});

it('spend: notes that the contract refuses at the payment are read again, and the user gets that message', async () => {
  let error = 'Error: The notes of tree 0 do not match the RAILGUN contract. The next scan reads them again.';
  const w = await setup({ estimate: () => Promise.reject(new Error(error)) });
  for (const draft of [{ kind: 'transfer' as const, to: OTHER_ZK }, { kind: 'unshield' as const, to: w.address }]) {
    const before = w.refreshes();
    expect(await refused(w.spend.preview({ ...draft, network: 'sepolia', from: 0, token: WETH, amount: '0.1' }))).toBe('A check of the private balance failed, so the wallet reads it again. Try again when that is done.');
    expect(w.refreshes()).toBe(before + 1);
  }
  error = 'another failure';
  const before = w.refreshes();
  await refused(w.spend.preview({ kind: 'transfer', network: 'sepolia', from: 0, token: WETH, amount: '0.1', to: OTHER_ZK }));
  expect(w.refreshes()).toBe(before);
});

it('spend: a lock and an unlock during the estimate fail the preview: it never gets the next unlock\'s name', async () => {
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const w = await setup({ estimate: () => gate });
  const draft = { kind: 'transfer' as const, network: 'sepolia', from: 0, token: WETH, amount: '0.1', to: OTHER_ZK };
  const previewing = refused(w.spend.preview(draft));
  await until(() => w.commands.some((c) => c.type === 'estimateSpend'));
  w.spend.close();
  await w.spend.open(w.db, w.words);
  release();
  expect(await previewing).toBe('The wallet was locked. Preview it again.');
});

const ROUTER = new Interface(['function execute(bytes commands, bytes[] inputs, uint256 deadline) payable']);
const RELAY = new Interface(['function unwrapBase(uint256)', 'function wrapBase(uint256)']);
const PERMIT = new Interface(['function approve(address token, address spender, uint160 amount, uint48 expiration)']);
const ERC20_APPROVE = new Interface(['function approve(address spender, uint256 amount) returns (bool)']);
/** The router call's swap (the pool key, the direction, the amount in and the least out), and its SWEEP if any. */
function decodeSwap(data: string) {
  const [commands, inputs] = ROUTER.decodeFunctionData('execute', data) as unknown as [string, string[]];
  const [, params] = AbiCoder.defaultAbiCoder().decode(['bytes', 'bytes[]'], inputs[0]!) as unknown as [string, string[]];
  const [[key, zeroForOne, amountIn, minOut]] = AbiCoder.defaultAbiCoder().decode(['tuple(tuple(address,address,uint24,int24,address),bool,uint128,uint128,bytes)'], params[0]!) as unknown as [
    [[string, string, bigint, bigint, string], boolean, bigint, bigint],
  ];
  // An ethers Result throws past its end.
  const sweep = inputs.length > 1 ? (AbiCoder.defaultAbiCoder().decode(['address', 'address', 'uint256'], inputs[1]!) as unknown as [string, string, bigint]).map((x) => (typeof x === 'string' ? x.toLowerCase() : x)) : null;
  return { commands, currencies: [key[0], key[1].toLowerCase()], zeroForOne, amountIn, minOut, sweep };
}

it('swap: the native currency for USDC: the best quote, unwrap, swap, wrap, and the shield back; the send proves the swap', async () => {
  const w = await setup();
  await chain.send('anvil_setCode', [SWAPS.sepolia!.quoter, QUOTE_CODE]);
  const p = await w.spend.previewSwap({ network: 'sepolia', from: 0, sell: null, amount: '1' });
  const venue = SWAPS.sepolia!;
  // RAILGUN keeps 0.25% before the relay contract has the WETH.
  const swapped = 1_000_000_000_000_000_000n - 2_500_000_000_000_000n;
  expect(p).toMatchObject({
    kind: 'swap',
    to: getAddress(ONE_TIME),
    token: null,
    symbol: 'ETH',
    amount: '1000000000000000000',
    railgunFee: '2500000000000000',
    gasLimit: '240000',
    spend: { token: WETH, oneTime: ONE_TIME, swap: { buy: USDC, buySymbol: 'USDC', buyDecimals: 6, quote: '19000000', minOut: '18810000', shield: [USDC, WETH] } },
  });
  const calls = p.spend!.swap!.calls;
  expect(calls.map((c) => [c.to, c.data.slice(0, 10), c.value])).toEqual([
    [ONE_TIME, RELAY.getFunction('unwrapBase')!.selector, '0'],
    [venue.router, ROUTER.getFunction('execute')!.selector, swapped.toString()],
    [ONE_TIME, RELAY.getFunction('wrapBase')!.selector, '0'],
  ]);
  // The router's native balance after the swap (a partial fill leaves some) goes back to the relay contract, which wraps and shields it.
  expect(decodeSwap(calls[1]!.data)).toEqual({
    commands: '0x1004',
    currencies: ['0x0000000000000000000000000000000000000000', USDC],
    zeroForOne: true,
    amountIn: swapped,
    minOut: 18_810_000n,
    sweep: ['0x0000000000000000000000000000000000000000', ONE_TIME, 0n],
  });
  const run = { networkName: 'Ethereum_Sepolia', walletId: 'w1', from: ONE_TIME, unshield: { token: WETH, amount: 1_000_000_000_000_000_000n }, calls: calls.map((c) => ({ ...c, value: BigInt(c.value) })), pay: null, shield: [{ token: USDC, amount: null }, { token: WETH, amount: null }] };
  expect(w.commands.find((c) => c.type === 'estimateRun')).toMatchObject({ run });

  const hash = await w.spend.send(p);
  expect(w.commands.find((c) => c.type === 'proveRun')).toMatchObject({ run });
  expect((await chain.getTransaction(hash))!.to).toBe(PROXY);
  await until(() => w.send.getState().transactions[0]?.status === 'confirmed');
  expect(w.send.getState().transactions[0]).toMatchObject({ kind: 'swap', symbol: 'ETH', amount: '1000000000000000000' });
});

it('swap: USDC for the native currency goes through Permit2 for exactly the amount; the refusals; an old quote is not sent', async () => {
  const w = await setup({ networks: [SEPOLIA, ADDED] });
  await chain.send('anvil_setCode', [SWAPS.sepolia!.quoter, QUOTE_CODE]);
  const venue = SWAPS.sepolia!;
  const p = await w.spend.previewSwap({ network: 'sepolia', from: 0, sell: USDC.toUpperCase().replace('0X', '0x'), amount: '10' });
  const swapped = 10_000_000n - 25_000n;
  expect(p).toMatchObject({ kind: 'swap', token: USDC, symbol: 'USDC', spend: { token: USDC, swap: { buy: null, buySymbol: 'ETH', shield: [WETH, USDC] } } });
  const calls = p.spend!.swap!.calls;
  expect(calls.map((c) => c.to)).toEqual([USDC, '0x000000000022d473030f116ddee9f6b43ac78ba3', venue.router, ONE_TIME]);
  expect(ERC20_APPROVE.decodeFunctionData('approve', calls[0]!.data).map(String)).toEqual([getAddress('0x000000000022d473030f116ddee9f6b43ac78ba3'), swapped.toString()]);
  const permit = PERMIT.decodeFunctionData('approve', calls[1]!.data);
  expect([permit[0].toLowerCase(), permit[1].toLowerCase(), permit[2], Number(permit[3])]).toEqual([USDC, venue.router, swapped, p.spend!.swap!.deadline]);
  // Permit2 pulls only what the pool takes: the rest stays in the relay contract and is shielded back. No SWEEP.
  expect(decodeSwap(calls[2]!.data)).toMatchObject({ commands: '0x10', zeroForOne: false, amountIn: swapped, sweep: null });
  expect(calls[2]!.value).toBe('0');

  expect(await refused(w.spend.previewSwap({ network: 'sepolia', from: 0, sell: WETH, amount: '1' }))).toBe('Only ETH and USDC can be swapped privately on Sepolia.');
  expect(await refused(w.spend.previewSwap({ network: 'sepolia', from: 0, sell: USDC, amount: '51' }))).toBe('There is not enough spendable USDC in the private balance.');
  expect(await refused(w.spend.previewSwap({ network: 'custom-31337', from: 0, sell: null, amount: '1' }))).toBe('A private swap does not run on that network.');
  const old = { ...p, spend: { ...p.spend!, swap: { ...p.spend!.swap!, deadline: Math.floor(Date.now() / 1000) + 60 } } };
  expect(await refused(w.spend.send(old))).toBe("The swap's quote is too old. Preview it again.");
  expect(w.commands.filter((c) => c.type === 'proveRun')).toEqual([]);
});

it('swap: the calls spend what the relay contract gets after RAILGUN\'s real fee', async () => {
  // A fee of 0.3%: calls built on 0.25% would spend more than the relay contract gets, and the estimate would fail.
  const w = await setup({ swapFee: 30 });
  await chain.send('anvil_setCode', [SWAPS.sepolia!.quoter, QUOTE_CODE]);
  const p = await w.spend.previewSwap({ network: 'sepolia', from: 0, sell: null, amount: '1' });
  expect(w.commands.map((c) => c.type)).toEqual(['oneTimeAddress', 'railgunFees', 'estimateRun']);
  expect(p.railgunFee).toBe('3000000000000000');
  expect(p.spend!.swap!.calls[1]!.value).toBe((1_000_000_000_000_000_000n - 3_000_000_000_000_000n).toString());
});

/** Two swap services on Sepolia, A with the better price. `change`: what the route does not say as asked. */
const routes = (change: Partial<Awaited<ReturnType<SwapRouter['route']>>> = {}) => {
  const asked: SwapAsk[] = [];
  const list = ['A', 'B'].map((name, i) => ({ name, contract: `0x${String(i + 1).repeat(40)}` }));
  const router: SwapRouter = {
    services: (chainId, toChainId) => (chainId !== 11155111 ? [] : toChainId === undefined ? list : toChainId === 31337 ? [list[0]!] : []),
    arrival: async () => null,
    route: async (ask) => {
      asked.push(ask);
      const s = list.find((x) => ask.services.includes(x.name));
      if (!s) throw new Error('none');
      return { service: s.name, to: s.contract, data: '0xabcd', value: 0n, quote: 1_000_000n, least: 990_000n, ...change };
    },
  };
  return { router, asked, list };
};

it('swap: any two tokens by a swap service: an approve of exactly what arrives there, the route, and the least checked on chain', async () => {
  const { router, asked, list } = routes();
  const w = await setup({ swaps: router });
  const p = await w.spend.previewSwap({ network: 'sepolia', from: 0, sell: WETH, buy: USDC, amount: '1' });
  const swapped = 997_500_000_000_000_000n;
  expect(asked).toEqual([{ chainId: 11155111, sell: { token: WETH, decimals: 18 }, buy: { token: USDC, decimals: 6 }, amount: swapped, taker: ONE_TIME, slippageBps: 100n, deadline: p.spend!.swap!.deadline, services: ['A', 'B'] }]);
  expect(p).toMatchObject({ kind: 'swap', token: WETH, buy: USDC, spend: { swap: { service: 'A', buy: USDC, quote: '1000000', minOut: '990000', shield: [USDC, WETH] } } });
  const transfer = new Interface(['function transfer(address,uint256)']);
  expect(p.spend!.swap!.calls).toEqual([
    { to: WETH, data: ERC20_APPROVE.encodeFunctionData('approve', [list[0]!.contract, swapped]), value: '0' },
    { to: list[0]!.contract, data: '0xabcd', value: '0' },
    { to: USDC, data: transfer.encodeFunctionData('transfer', [ONE_TIME, 990_000n]), value: '0' },
  ]);
  // In the private balance the native currency is its wrapped token.
  expect(await refused(w.spend.previewSwap({ network: 'sepolia', from: 0, sell: null, buy: WETH, amount: '1' }))).toBe('A swap needs two different tokens.');
  // The record keeps what it buys.
  await w.spend.send(p);
  await until(() => w.send.getState().transactions[0]?.status === 'confirmed');
  expect(w.send.getState().transactions[0]).toMatchObject({ kind: 'swap', token: WETH, buy: USDC });
});

it('swap: to a 0x address: all that the swap gives goes there, after the check of the least; what is left of the sold token goes back', async () => {
  const { router } = routes();
  const w = await setup({ swaps: router });
  const to = Wallet.createRandom().address;
  const draft = { network: 'sepolia', from: 0, sell: WETH, buy: USDC, amount: '1', to: ` ${to} ` };
  const p = await w.spend.previewSwap(draft);
  expect(p).toMatchObject({ kind: 'swap', to: getAddress(ONE_TIME), receiver: to.toLowerCase(), spend: { swap: { shield: [WETH] } } });
  const run = { calls: p.spend!.swap!.calls.map((c) => ({ ...c, value: 0n })), pay: { token: USDC, to: to.toLowerCase(), amount: null }, shield: [{ token: WETH, amount: null }] };
  expect(w.commands.find((c) => c.type === 'estimateRun')).toMatchObject({ run });
  // The native currency, from its wrapped token.
  await w.spend.previewSwap({ ...draft, sell: USDC, buy: null, amount: '5' });
  expect(w.commands.filter((c) => c.type === 'estimateRun').at(-1)).toMatchObject({ run: { pay: { token: null, amount: null }, shield: [{ token: USDC, amount: null }] } });
  expect(await refused(w.spend.previewSwap({ ...draft, to: OTHER_ZK }))).toBe('That is not a valid address.');
  await w.spend.send(p);
  expect(w.commands.find((c) => c.type === 'proveRun')).toMatchObject({ run });
  await until(() => w.send.getState().transactions[0]?.status === 'confirmed');
  expect(w.send.getState().transactions[0]).toMatchObject({ kind: 'swap', buy: USDC, receiver: to.toLowerCase() });
});

it('swap: to another network: the approve and the bridge, with no payment here; what comes back here of the sold token is shielded', async () => {
  const { router, asked, list } = routes({ least: 980_100n, quote: 985_000n, seconds: 7 });
  const w = await setup({ swaps: router, networks: [SEPOLIA, ADDED] });
  const to = Wallet.createRandom().address;
  const draft = { network: 'sepolia', from: 0, sell: WETH, buy: null, amount: '1', to, toNetwork: ADDED.key };
  const p = await w.spend.previewSwap(draft);
  const swapped = 997_500_000_000_000_000n;
  expect(asked[0]).toMatchObject({ buy: { token: null, decimals: 18 }, taker: ONE_TIME, services: ['A'], arrives: { chainId: 31337, receiver: to.toLowerCase() } });
  expect(p).toMatchObject({ kind: 'swap', buy: null, receiver: to.toLowerCase(), toChainId: 31337, spend: { swap: { toNetwork: ADDED.key, seconds: 7, minOut: '980100', shield: [WETH] } } });
  const run = { calls: [{ to: WETH, data: ERC20_APPROVE.encodeFunctionData('approve', [list[0]!.contract, swapped]), value: 0n }, { to: list[0]!.contract, data: '0xabcd', value: 0n }], pay: null, shield: [{ token: WETH, amount: null }] };
  expect(w.commands.find((c) => c.type === 'estimateRun')).toMatchObject({ run });
  // A contract would get the wrapped token in place of the native currency.
  await chain.send('anvil_setCode', [to, '0xfe']);
  expect(await refused(w.spend.previewSwap(draft))).toMatch(/^That address is a contract on/);
  await w.spend.send(p);
  expect(w.commands.find((c) => c.type === 'proveRun')).toMatchObject({ run });
  await until(() => w.send.getState().transactions[0]?.status === 'confirmed');
  expect(w.send.getState().transactions[0]).toMatchObject({ kind: 'swap', buy: null, receiver: to.toLowerCase(), toChainId: 31337 });
  expect(await refused(w.spend.previewSwap({ ...draft, to: undefined }))).toBe('That network is not in the list.');
});

it('swap: a service whose swap fails in the estimate is left out; then Uniswap, for its pair only; a changed route is refused', async () => {
  const { router, asked, list } = routes();
  let failing = list.map((s) => s.contract);
  const w = await setup({
    swaps: router,
    estimate: async (c) => {
      if (c.type === 'estimateRun' && c.run.calls.some((x) => failing.includes(x.to))) throw new Error('RelayAdapt: Call Failed');
    },
  });
  await chain.send('anvil_setCode', [SWAPS.sepolia!.quoter, QUOTE_CODE]);
  const draft = { network: 'sepolia', from: 0, sell: null, buy: USDC, amount: '1' };
  expect((await w.spend.previewSwap(draft)).spend!.swap!.service).toBe('Uniswap');
  expect(asked.map((a) => a.services)).toEqual([['A', 'B'], ['B']]);
  expect(await refused(w.spend.previewSwap({ ...draft, sell: WETH }))).toMatch(/^The swap would fail on chain/);
  failing = [list[0]!.contract];
  expect((await w.spend.previewSwap({ ...draft, sell: WETH })).spend!.swap!.service).toBe('B');

  for (const change of [{ to: PROXY }, { value: 1n }, { least: 1n }, { service: 'C' }]) {
    const x = await setup({ swaps: routes(change).router });
    expect(await refused(x.spend.previewSwap({ ...draft, sell: WETH }))).toBe('A swap service gave a route that the wallet does not accept. Nothing was sent.');
  }
});

it('swap: a lock and an unlock during the estimate fail the swap preview', async () => {
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const w = await setup({ estimate: () => gate });
  await chain.send('anvil_setCode', [SWAPS.sepolia!.quoter, QUOTE_CODE]);
  const previewing = refused(w.spend.previewSwap({ network: 'sepolia', from: 0, sell: null, amount: '1' }));
  await until(() => w.commands.some((c) => c.type === 'estimateRun'));
  w.spend.close();
  await w.spend.open(w.db, w.words);
  release();
  expect(await previewing).toBe('The wallet was locked. Preview it again.');
});

/** Anvil's first funded account: the stand-in sponsor's key. */
const FUNDER = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
/**
 * A stand-in for Ender's sponsor (`POST /relay`): it keeps each request and sends the call on anvil
 * from its own key, unless `answer` gives a reply first.
 */
const sponsorServer = (answer?: (body: Record<string, unknown>, key: Wallet) => Response | undefined | Promise<Response | undefined>) => {
  const bodies: Record<string, unknown>[] = [];
  const key = new Wallet(FUNDER, chain);
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      if (new URL(req.url).pathname !== '/relay') return new Response('not found', { status: 404 });
      const body = (await req.json()) as Record<string, unknown>;
      bodies.push(body);
      const early = await answer?.(body, key);
      if (early) return early;
      const tx = await key.sendTransaction({ to: String(body.to), data: String(body.data), type: 0, gasPrice: BigInt(String(body.minGasPrice)) * 2n });
      return Response.json({ hash: tx.hash, gasLimit: '0' });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, bodies, stop: () => server.stop(true) };
};

it('spend: through the sponsor, the sponsor sends it, and the record watches it', async () => {
  const sponsor = sponsorServer();
  try {
    const w = await setup({ sponsor: { url: sponsor.url, chainIds: [11155111] } });
    const to = Wallet.createRandom().address.toLowerCase();
    const p = await w.spend.preview({ kind: 'unshield', network: 'sepolia', from: 'sponsor', token: null, amount: '1.5', to });
    // No address of the user pays: no fee for the user, and a legacy gas price for the proof.
    expect(p).toMatchObject({ from: 'sponsor', fromAddress: null, maxFee: '0', maxFeePerGas: null, maxPriorityFeePerGas: null });
    expect(BigInt(p.gasPrice!)).toBeGreaterThan(0n);

    const hash = await w.spend.send(p);
    expect(w.commands.map((c) => c.type).slice(0, 4)).toEqual(['oneTimeAddress', 'railgunFees', 'estimateRun', 'proveRun']);
    expect(sponsor.bodies).toEqual([{ chainId: 11155111, to: PROXY, data: CALL, minGasPrice: p.gasPrice }]);
    // The sponsor's transaction: the user's address sent nothing.
    expect((await chain.getTransaction(hash))!.from).toBe(new Wallet(FUNDER).address);
    expect(await chain.getTransactionCount(w.address)).toBe(0);
    expect(w.send.getState().transactions[0]).toMatchObject({ hash, account: '0zk-own', kind: 'unshield', status: 'pending' });
    await until(() => w.send.getState().transactions[0]?.status === 'confirmed');
    expect(await w.db.all<{ source: string; wallet_address: string }>('SELECT source, wallet_address FROM transactions')).toEqual([{ source: 'sponsor', wallet_address: '0zk-own' }]);
    // A sponsored preview is the spend service's to send.
    expect(await refused(w.send.send(p))).toBe('Another sends this spend (the sponsor or a broadcaster), not the wallet.');
  } finally {
    sponsor.stop();
  }
});

it('spend: a sponsored draft is refused with no sponsor for the network, and when the sponsor refuses', async () => {
  const none = await setup();
  expect(await refused(none.spend.preview({ kind: 'transfer', network: 'sepolia', from: 'sponsor', token: null, amount: '1', to: OTHER_ZK }))).toBe(
    "Ender's sponsor does not pay the gas on this network.",
  );
  const other = await setup({ sponsor: { url: 'http://127.0.0.1:1', chainIds: [1] } });
  expect(await refused(other.spend.preview({ kind: 'transfer', network: 'sepolia', from: 'sponsor', token: null, amount: '1', to: OTHER_ZK }))).toBe(
    "Ender's sponsor does not pay the gas on this network.",
  );

  let reply: Response | undefined;
  const sponsor = sponsorServer(() => reply);
  try {
    const w = await setup({ sponsor: { url: sponsor.url, chainIds: [11155111] } });
    // The whole balance: no fee note, also for a payment in ETH and for a swap.
    expect(await w.spend.preview({ kind: 'unshield', network: 'sepolia', from: 'sponsor', token: null, amount: '2', to: PROXY })).toMatchObject({ amount: '2000000000000000000' });
    const all = await w.spend.preview({ kind: 'transfer', network: 'sepolia', from: 'sponsor', token: null, amount: '2', to: OTHER_ZK });

    reply = Response.json({ error: 'Would revert: execution reverted' }, { status: 400 });
    w.commands.length = 0;
    expect(await refused(w.spend.send(all))).toBe('The spend would fail on chain: the private balance may not be up to date yet. Nothing was sent. Try again in a minute.');
    // A private send is in RAILGUN's broadcaster mode: the proof has the least gas price.
    expect(w.commands[0]).toMatchObject({ type: 'proveSpend', sponsored: true, fees: { gasPrice: BigInt(all.gasPrice!) } });
    reply = Response.json({ error: 'Relay busy; try later' }, { status: 429 });
    expect(await refused(w.spend.send(all))).toBe("Ender's sponsor did not send the spend (Relay busy; try later). Nothing was sent.");
    // Refused: no row stays, and the next one can start.
    expect(w.send.getState().transactions).toEqual([]);
    // An answer that is not clear: the sponsor may have sent it. The history has it, with no hash, and it holds a second one.
    for (const answer of [Response.json({ hash: 'not a hash' }), new Response('<html>bad gateway</html>', { status: 502 }), Response.json(null), Response.json(null, { status: 400 })]) {
      const one = await setup({ sponsor: { url: sponsor.url, chainIds: [11155111] } });
      const p = await one.spend.preview({ kind: 'transfer', network: 'sepolia', from: 'sponsor', token: null, amount: '2', to: OTHER_ZK });
      reply = answer;
      expect(await refused(one.spend.send(p))).toBe("Ender's sponsor gave no clear answer. The spend may still arrive: the private balance shows it after the next scan.");
      expect(one.send.getState().transactions).toMatchObject([{ hash: null, status: 'pending', kind: 'transfer', account: '0zk-own', nullifiers: ['0x0a'] }]);
      expect(await refused(one.spend.send(p))).toContain('does not know yet if the last private spend on this network went through');
    }
  } finally {
    sponsor.stop();
  }
});

it('spend: a sponsor that sends and then gives no readable answer: the spend may still arrive', async () => {
  const sponsor = sponsorServer(async (body, key) => {
    await key.sendTransaction({ to: String(body.to), data: String(body.data), type: 0, gasPrice: BigInt(String(body.minGasPrice)) * 2n });
    return new Response('upstream connection reset', { status: 500 });
  });
  try {
    const w = await setup({ sponsor: { url: sponsor.url, chainIds: [11155111] } });
    const before = await chain.getTransactionCount(new Wallet(FUNDER).address);
    const p = await w.spend.preview({ kind: 'transfer', network: 'sepolia', from: 'sponsor', token: null, amount: '1', to: OTHER_ZK });
    const failed = await w.spend.send(p).then(() => null, (e: Error) => e);
    expect(failed?.message).toBe("Ender's sponsor gave no clear answer. The spend may still arrive: the private balance shows it after the next scan.");
    // A host reads this from the error, not from its words; an error that sent nothing is not one.
    expect(mayStillArrive(failed)).toBe(true);
    expect(mayStillArrive(new SendError("Ender's sponsor did not send the spend (Relay busy; try later). Nothing was sent.", 'network'))).toBe(false);
    // It was sent: the answer did not say "nothing was sent".
    expect(await chain.getTransactionCount(new Wallet(FUNDER).address)).toBe(before + 1);
  } finally {
    sponsor.stop();
  }
});

it('spend: a payment that the receiver refuses, and one at a one-time address that another took, say why', async () => {
  const w = await setup({ estimate: () => Promise.reject(new Error('RelayAdapt7702 multicall failed at index 1')), proved: () => Promise.reject(new Error('The one-time address of this preview is used already. Preview it again.')) });
  const draft = { kind: 'unshield' as const, network: 'sepolia', from: 0, token: null, amount: '1', to: PROXY };
  expect(await refused(w.spend.preview(draft))).toBe('The payment would fail on chain: the receiver may refuse it, or the private balance may not be up to date yet.');
  const other = await setup({ proved: () => Promise.reject(new Error('The one-time address of this preview is used already. Preview it again.')) });
  expect(await refused(other.spend.send(await other.spend.preview(draft)))).toBe('The one-time address of this preview is used already. Preview it again.');
  expect(other.send.getState().transactions).toEqual([]);
});

it('recover: the balance of a used one-time address goes back to the private balance, also while a spend waits', async () => {
  const sponsor = sponsorServer();
  try {
    const w = await setup({ sponsor: { url: sponsor.url, chainIds: [11155111] } });
    const address = Wallet.createRandom().address.toLowerCase();
    const draft = { network: 'sepolia', from: 0, address, token: null };
    expect(await refused(w.spend.previewRecover(draft))).toBe('There is no ETH at that one-time address.');
    await chain.send('anvil_setBalance', [address, `0x${parseEther('0.4').toString(16)}`]);
    w.commands.length = 0;
    const p = await w.spend.previewRecover(draft);
    expect(p).toMatchObject({ kind: 'recover', to: getAddress(address), token: null, symbol: 'ETH', amount: parseEther('0.4').toString(), railgunFee: parseEther('0.001').toString(), spend: { token: WETH, oneTime: address } });
    const run = { networkName: 'Ethereum_Sepolia', walletId: 'w1', from: address, unshield: null, calls: [{ to: address, data: RELAY.encodeFunctionData('wrapBase', [parseEther('0.4')]), value: 0n }], pay: null, shield: [{ token: WETH, amount: parseEther('0.4') }] };
    expect(w.commands).toMatchObject([{ type: 'estimateRun', run }, { type: 'railgunFees' }]);

    // A private spend that waits for its block holds new spends, not a recovery.
    await chain.send('evm_setAutomine', [false]);
    const spent = await w.spend.send(await w.spend.preview({ kind: 'transfer', network: 'sepolia', from: 0, token: WETH, amount: '0.1', to: OTHER_ZK }));
    const viaSponsor = await w.spend.previewRecover({ ...draft, from: 'sponsor' });
    const hash = await w.spend.send(viaSponsor);
    expect(w.commands.findLast((c) => c.type === 'proveRun')).toMatchObject({ run });
    expect(w.send.getState().transactions.map((t) => [t.hash, t.kind, t.status, t.account])).toEqual([
      [hash, 'recover', 'pending', '0zk-own'],
      [spent, 'transfer', 'pending', w.address.toLowerCase()],
    ]);
    // A second one at the same address would have the same nonces: not a preview, and not one from before.
    const waits = 'Other money from this one-time address is on its way to the private balance. Wait for that to end, then try again.';
    expect(await refused(w.spend.previewRecover(draft))).toBe(waits);
    expect(await refused(w.spend.send(p))).toBe(waits);
    await chain.send('evm_setAutomine', [true]);
    await chain.send('evm_mine', []);
    await until(() => w.send.getState().transactions.every((t) => t.status === 'confirmed'));
  } finally {
    await chain.send('evm_setAutomine', [true]);
    sponsor.stop();
  }
});

it('recover: a sponsor with no clear answer leaves a row that holds no spend, and that a scan ends by the note that it makes', async () => {
  const sponsor = sponsorServer(() => new Response('bad gateway', { status: 502 }));
  let found: string[] = [];
  try {
    const w = await setup({
      sponsor: { url: sponsor.url, chainIds: [11155111] },
      found: () => found,
      proved: async () => ({ to: PROXY, data: CALL, value: 0n, nullifiers: [], commitments: [MADE] }),
    });
    const address = Wallet.createRandom().address.toLowerCase();
    await chain.send('anvil_setBalance', [address, '0x64']);
    const draft = { network: 'sepolia', from: 'sponsor' as const, address, token: null };
    const p = await w.spend.previewRecover(draft);
    expect(mayStillArrive(await w.spend.send(p).catch((e: Error) => e))).toBe(true);
    expect(w.send.getState().transactions).toMatchObject([{ kind: 'recover', hash: null, status: 'pending', commitments: [MADE] }]);
    expect(await refused(w.spend.previewRecover(draft))).toContain('on its way to the private balance');
    expect(await w.spend.preview({ kind: 'transfer', network: 'sepolia', from: 0, token: WETH, amount: '0.1', to: OTHER_ZK })).toMatchObject({ kind: 'transfer' });
    // The next unlock still has it, and the scan finds it.
    w.spend.close();
    await w.send.close();
    await w.send.open(w.db, w.words);
    await w.spend.open(w.db, w.words);
    const key = await chain.getSigner(0);
    // Someone else can shield to the same public key, at another place: that is not the recovery, and ends nothing.
    found = [(await key.sendTransaction({ to: PROXY, data: CALL })).hash];
    w.scanned();
    await until(() => w.commands.some((c) => c.type === 'findSpend'));
    await Bun.sleep(100);
    expect(w.send.getState().transactions).toMatchObject([{ hash: null, status: 'pending' }]);
    found = [...found, (await key.sendTransaction({ to: address, data: CALL })).hash];
    w.scanned();
    await until(() => w.send.getState().transactions[0]?.status === 'confirmed');
    expect(w.commands.findLast((c) => c.type === 'findSpend')).toMatchObject({ nullifiers: [], commitments: [MADE] });
    expect(w.send.getState().transactions).toMatchObject([{ kind: 'recover', hash: found[1] }]);
    expect(await w.spend.previewRecover(draft)).toMatchObject({ kind: 'recover' });
  } finally {
    sponsor.stop();
  }
});

const BROADCASTER: Broadcaster = { railgunAddress: '0zk-broadcaster', tokenAddress: WETH, feePerUnitGas: 10n ** 18n, feesID: 'fees-1', expiration: Date.now() + 300_000 };

it('spend: through a RAILGUN broadcaster: its fee in WETH, the proof for it, and the send over Waku', async () => {
  let sent = '';
  const w = await setup({ broadcaster: BROADCASTER, broadcast: async () => (sent = (await (await chain.getSigner(0)).sendTransaction({ to: PROXY, data: CALL })).hash) });
  const p = await w.spend.preview({ kind: 'transfer', network: 'sepolia', from: 'broadcaster', token: WETH, amount: '0.25', to: OTHER_ZK });
  expect(p).toMatchObject({
    from: 'broadcaster',
    fromAddress: null,
    maxFee: '0',
    maxFeePerGas: null,
    spend: { token: WETH, broadcaster: { railgunAddress: '0zk-broadcaster', tokenAddress: WETH, feePerUnitGas: (10n ** 18n).toString(), feesID: 'fees-1', fee: (3n * 10n ** 15n).toString(), expiration: BROADCASTER.expiration } },
  });
  expect(w.commands.map((c) => c.type)).toEqual(['findBroadcaster', 'estimateSpend']);
  expect(w.commands[0]).toMatchObject({ networkName: 'Ethereum_Sepolia', tokenAddress: WETH });
  expect(w.commands[1]).toMatchObject({ broadcaster: BROADCASTER });
  const hash = await w.spend.send(p);
  expect(hash).toBe(sent);
  expect(w.commands.find((c) => c.type === 'proveSpend')).toMatchObject({ broadcaster: BROADCASTER, sponsored: false });
  expect(w.commands.find((c) => c.type === 'broadcast')).toMatchObject({ networkName: 'Ethereum_Sepolia', broadcaster: BROADCASTER, call: { to: PROXY } });
  expect(await w.db.all<{ source: string; wallet_address: string }>('SELECT source, wallet_address FROM transactions')).toEqual([{ source: 'broadcaster', wallet_address: '0zk-own' }]);
  expect(await refused(w.send.send(p))).toBe('Another sends this spend (the sponsor or a broadcaster), not the wallet.');
});

it('spend: a broadcaster is refused for ETH made public, with none online, without enough for its fee, and when it refuses', async () => {
  const draft = { kind: 'transfer' as const, network: 'sepolia', from: 'broadcaster' as const, token: WETH, amount: '0.25', to: OTHER_ZK };
  let w = await setup({ broadcaster: null });
  expect(await refused(w.spend.preview(draft))).toBe('No RAILGUN broadcaster takes its fee in WETH on this network now. Try again in a minute, or pay the gas another way.');
  expect(await refused(w.spend.preview({ ...draft, kind: 'unshield', token: null, to: PROXY }))).toBe('A broadcaster cannot make public as ETH. Make it public as WETH, or pay the gas another way.');
  w = await setup({ broadcaster: BROADCASTER, broadcast: async () => Promise.reject(new Error('The broadcaster refused it: Could not validate Proof of Innocence')) });
  // 2 WETH are spendable: 1.999 and the fee of 0.003 is more.
  expect(await refused(w.spend.preview({ ...draft, amount: '1.999' }))).toBe("There is not enough spendable WETH for the broadcaster's fee in the private balance.");
  // A token's spend: the fee in WETH beside it.
  expect((await w.spend.preview({ ...draft, token: USDC, amount: '10' })).spend?.broadcaster?.fee).toBe((3n * 10n ** 15n).toString());
  const p = await w.spend.preview(draft);
  expect(await refused(w.spend.send(p))).toBe('The broadcaster did not send the spend (Could not validate Proof of Innocence). Nothing was sent.');
  expect(await w.db.all('SELECT source FROM transactions')).toEqual([]);
  // After the refusal, a spend with the gas from index 0 previews as before.
  expect((await w.spend.preview({ kind: 'unshield', network: 'sepolia', from: 0, token: WETH, amount: '0.002', to: PROXY })).kind).toBe('unshield');
  // No answer in time is no refusal: it can still arrive.
  w = await setup({ broadcaster: BROADCASTER, broadcast: async () => Promise.reject(new Error('Request timed out.')) });
  const late = await w.spend.send(await w.spend.preview(draft)).then(() => null, (e: Error) => e);
  expect(mayStillArrive(late)).toBe(true);
  expect(w.send.getState().transactions).toMatchObject([{ hash: null, status: 'pending' }]);
});

it('spend: a hash from a broadcaster that is not this spend confirms nothing: the scan finds the end', async () => {
  const draft = { kind: 'transfer' as const, network: 'sepolia', from: 'broadcaster' as const, token: WETH, amount: '0.25', to: OTHER_ZK };
  const other = { to: PROXY, data: `0x7a11${'c1'.repeat(32)}` };
  // Another payment with the same notes, as RAILGUN's client gives it; this call's data to another contract; and the commitments after another call.
  for (const tx of [other, { to: Wallet.createRandom().address, data: CALL }, { to: PROXY, data: `${other.data}${MADE.slice(2)}` }]) {
    let found: string[] = [];
    const { hash } = await (await chain.getSigner(0)).sendTransaction(tx);
    const w = await setup({ broadcaster: BROADCASTER, broadcast: async () => hash, found: () => found });
    expect(mayStillArrive(await w.spend.send(await w.spend.preview(draft)).catch((e: Error) => e))).toBe(true);
    expect(w.send.getState().transactions).toMatchObject([{ hash: null, status: 'pending' }]);
    if (tx !== other) continue;
    found = [hash];
    w.scanned();
    await until(() => w.send.getState().transactions[0]?.status === 'failed');
    expect(w.send.getState().transactions).toMatchObject([{ hash: null }]);
  }
  // The RPC gets this spend a moment after the broadcaster's answer.
  const signer = Wallet.createRandom().connect(chain);
  await chain.send('anvil_setBalance', [signer.address, `0x${parseEther('1').toString(16)}`]);
  const signed = await signer.signTransaction({ to: PROXY, data: CALL, nonce: 0, gasLimit: 100_000n, gasPrice: 10n ** 11n, chainId: 11155111 });
  const { hash } = Transaction.from(signed);
  const w = await setup({ broadcaster: BROADCASTER, broadcast: async () => (setTimeout(() => void chain.send('eth_sendRawTransaction', [signed]), 500), hash!) });
  expect(await w.spend.send(await w.spend.preview(draft))).toBe(hash!);
  await until(() => w.send.getState().transactions[0]?.status === 'confirmed');
});

it('spend: a broadcaster that names a reverted copy of the call does not hide the one that went through', async () => {
  // As RAILGUN's nullifiers: the first call takes them, and the next one reverts.
  const once = Wallet.createRandom().address;
  await chain.send('anvil_setCode', [once, '0x600054600c576001600055005b60006000fd']);
  const signer = await chain.getSigner(0);
  const tx = { to: once, data: CALL, gasLimit: 100_000n };
  let first = '';
  let found: string[] = [];
  const w = await setup({
    broadcaster: BROADCASTER,
    found: () => found,
    proved: async () => ({ to: once, data: CALL, value: 0n, nullifiers: ['0x0a'], commitments: [MADE] }),
    broadcast: async () => {
      first = (await signer.sendTransaction(tx)).hash;
      return (await signer.sendTransaction(tx)).hash;
    },
  });
  const second = await w.spend.send(await w.spend.preview({ kind: 'transfer', network: 'sepolia', from: 'broadcaster', token: WETH, amount: '0.25', to: OTHER_ZK }));
  await until(() => w.send.getState().transactions[0]?.status === 'failed');
  expect(w.send.getState().transactions).toMatchObject([{ hash: second }]);
  found = [first];
  w.scanned();
  await until(() => w.send.getState().transactions[0]?.status === 'confirmed');
  const { blockNumber } = (await chain.getTransactionReceipt(first))!;
  expect(await w.db.all<{ hash: string; block_number: number }>('SELECT hash, block_number FROM transactions')).toEqual([{ hash: first, block_number: blockNumber }]);
});

it('spend: a look that ended while a copy that reverts was pending is made again', async () => {
  // As RAILGUN's nullifiers: the first call takes them, and the next one reverts.
  const once = Wallet.createRandom().address;
  await chain.send('anvil_setCode', [once, '0x600054600c576001600055005b60006000fd']);
  const tx = { to: once, data: CALL, gasLimit: 100_000n };
  // The RPC's answer about the transaction that spent the notes comes late.
  let asked = false;
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const proxy = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const body = await req.text();
      if (body.includes('eth_getTransactionByHash')) {
        asked = true;
        await gate;
      }
      return new Response(await (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).text(), { headers: { 'content-type': 'application/json' } });
    },
  });
  let found: string[] = [];
  let scan = () => {};
  let second = '';
  const sponsor = sponsorServer(async (_body, key) => {
    found = [(await key.sendTransaction(tx)).hash];
    scan();
    await until(() => asked);
    await chain.send('evm_setAutomine', [false]);
    second = (await key.sendTransaction(tx)).hash;
    return Response.json({ hash: second });
  });
  try {
    const w = await setup({
      sponsor: { url: sponsor.url, chainIds: [11155111] },
      networks: [{ ...SEPOLIA, rpcUrls: [`http://127.0.0.1:${proxy.port}`] }],
      found: () => found,
      proved: async () => ({ to: once, data: CALL, value: 0n, nullifiers: ['0x0a'], commitments: [MADE] }),
    });
    scan = w.scanned;
    const rowNow = () => w.send.getState().transactions[0];
    expect(await w.spend.send(await w.spend.preview({ kind: 'transfer', network: 'sepolia', from: 'sponsor', token: WETH, amount: '0.25', to: OTHER_ZK }))).toBe(second);
    release();
    await Bun.sleep(300);
    expect(rowNow()).toMatchObject({ hash: second, status: 'pending' });
    // It reverts. With no other scan, the wallet looks again and finds the one that went through.
    await chain.send('evm_mine', []);
    await until(() => rowNow()?.status === 'confirmed');
    expect(rowNow()).toMatchObject({ hash: found[0] });
  } finally {
    release();
    sponsor.stop();
    proxy.stop(true);
    await chain.send('evm_setAutomine', [true]);
  }
});

it('spend: an RPC that stalls does not hold the check of a broadcaster\'s hash', async () => {
  const { hash } = await (await chain.getSigner(0)).sendTransaction({ to: PROXY, data: CALL });
  const proxy = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch: async (req) => {
      const body = await req.text();
      if (body.includes('eth_getTransactionByHash')) await new Promise(() => {});
      return fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    },
  });
  try {
    const w = await setup({ broadcaster: BROADCASTER, broadcast: async () => hash, answerMs: 300, networks: [{ ...SEPOLIA, rpcUrls: [`http://127.0.0.1:${proxy.port}`] }] });
    const p = await w.spend.preview({ kind: 'transfer', network: 'sepolia', from: 'broadcaster', token: WETH, amount: '0.25', to: OTHER_ZK });
    const start = Date.now();
    expect(mayStillArrive(await w.spend.send(p).catch((e: Error) => e))).toBe(true);
    expect(Date.now() - start).toBeLessThan(3_000);
    expect(w.send.getState().transactions).toMatchObject([{ hash: null, status: 'pending' }]);
  } finally {
    proxy.stop(true);
  }
});

it("spend: a broadcaster that asks too much is refused, and a quote that ends too soon needs a new preview", async () => {
  const draft = { kind: 'transfer' as const, network: 'sepolia', from: 'broadcaster' as const, token: WETH, amount: '0.25', to: OTHER_ZK };
  // 2.5 times the gas's cost: more than the default cap of 2.
  let w = await setup({ broadcaster: { ...BROADCASTER, feePerUnitGas: 25n * 10n ** 17n } });
  expect(await refused(w.spend.preview(draft))).toBe("The broadcasters ask more than 2 times the network's gas cost now. Try again later, or pay the gas another way.");
  // 30 seconds left at the send: not enough for a proof on a phone.
  w = await setup({ broadcaster: { ...BROADCASTER, expiration: Date.now() + 30_000 } });
  const p = await w.spend.preview(draft);
  expect(await refused(w.spend.send(p))).toBe("The broadcaster's fee quote ends too soon. Preview it again.");
  expect(w.commands.filter((c) => c.type === 'proveSpend' || c.type === 'broadcast')).toEqual([]);
});

it('spend: a lock while the sponsor sends keeps the spend: the next unlock finds its hash by its nullifiers, and it holds new ones until then', async () => {
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  let hash = '';
  const sponsor = sponsorServer(async (body, key) => {
    hash = (await key.sendTransaction({ to: String(body.to), data: String(body.data), type: 0, gasPrice: BigInt(String(body.minGasPrice)) * 2n })).hash;
    await gate;
    return Response.json({ hash });
  });
  let found: string[] = [];
  try {
    const w = await setup({ sponsor: { url: sponsor.url, chainIds: [11155111] }, found: () => found });
    const draft = { kind: 'transfer' as const, network: 'sepolia', from: 'sponsor' as const, token: null, amount: '1', to: OTHER_ZK };
    const sending = w.spend.send(await w.spend.preview(draft));
    await until(() => hash !== '');
    w.spend.close();
    await w.send.close();
    release();
    expect(await sending).toBe(hash);

    await w.send.open(w.db, w.words);
    await w.spend.open(w.db, w.words);
    expect(w.send.getState().transactions).toMatchObject([{ hash: null, status: 'pending', kind: 'transfer', to: OTHER_ZK, amount: '1000000000000000000', nullifiers: ['0x0a'] }]);
    expect(await refused(w.spend.preview(draft))).toContain('does not know yet if the last private spend on this network went through');
    // A scan that has not seen it yet ends nothing.
    w.scanned();
    await Bun.sleep(50);
    expect(w.send.getState().transactions).toMatchObject([{ hash: null, status: 'pending' }]);
    found = [hash];
    w.scanned();
    await until(() => w.send.getState().transactions[0]?.status === 'confirmed');
    expect(w.commands.at(-1)).toEqual({ type: 'findSpend', networkName: 'Ethereum_Sepolia', walletId: 'w1', nullifiers: ['0x0a'], commitments: [MADE] });
    expect(w.send.getState().transactions).toMatchObject([{ hash, kind: 'transfer' }]);
    expect(await w.db.all<{ hash: string; status: string }>('SELECT hash, status FROM transactions')).toEqual([{ hash, status: 'confirmed' }]);
  } finally {
    sponsor.stop();
  }
});

it('spend: a spend with no clear answer that a late scan does not find is lost, and holds no new one, and a later one finds it', async () => {
  const sponsor = sponsorServer(() => new Response('bad gateway', { status: 502 }));
  let found: string[] = [];
  try {
    const w = await setup({ sponsor: { url: sponsor.url, chainIds: [11155111] }, lostMs: 400, found: () => found });
    const draft = { kind: 'transfer' as const, network: 'sepolia', from: 'sponsor' as const, token: null, amount: '1', to: OTHER_ZK };
    await refused(w.spend.send(await w.spend.preview(draft)));
    w.scanned();
    await Bun.sleep(50);
    expect(w.send.getState().transactions).toMatchObject([{ hash: null, status: 'pending' }]);
    // The wallet starts that scan by itself.
    await until(() => w.send.getState().transactions[0]?.status === 'failed');
    expect(w.refreshes()).toBe(1);
    expect(await w.db.all<{ status: string }>('SELECT status FROM transactions')).toEqual([{ status: 'failed' }]);
    w.setUpdated(Date.now() + 1000);
    expect(await w.spend.preview(draft)).toMatchObject({ kind: 'transfer' });
    // It arrives after all: the next scan finds it, and the history shows it.
    found = [(await (await chain.getSigner(0)).sendTransaction({ to: PROXY, data: CALL })).hash];
    w.scanned();
    await until(() => w.send.getState().transactions[0]?.status === 'confirmed');
    expect(await w.db.all<{ hash: string; status: string }>('SELECT hash, status FROM transactions')).toEqual([{ hash: found[0]!, status: 'confirmed' }]);
  } finally {
    sponsor.stop();
  }
});

it('spend: a scan that started before the end of the wait does not prove the loss: the wallet scans again', async () => {
  const sponsor = sponsorServer(() => new Response('bad gateway', { status: 502 }));
  try {
    const w = await setup({ sponsor: { url: sponsor.url, chainIds: [11155111] }, lostMs: 300 });
    await refused(w.spend.send(await w.spend.preview({ kind: 'transfer', network: 'sepolia', from: 'sponsor', token: null, amount: '1', to: OTHER_ZK })));
    const { submittedAt } = w.send.getState().transactions[0]!;
    // The scan that the timer asks for does not run: another one runs already, and it ends late.
    w.hold();
    w.scanned(submittedAt);
    await Bun.sleep(400);
    expect(w.refreshes()).toBe(1);
    w.scanned(submittedAt + 1);
    await Bun.sleep(100);
    expect(w.refreshes()).toBe(2);
    expect(w.send.getState().transactions).toMatchObject([{ hash: null, status: 'pending' }]);
    w.scanned();
    await until(() => w.send.getState().transactions[0]?.status === 'failed');
  } finally {
    sponsor.stop();
  }
});

it('spend: another payment that spends the same notes, from another device, is not this one, and ends it', async () => {
  const sponsor = sponsorServer(() => new Response('bad gateway', { status: 502 }));
  let found: string[] = [];
  try {
    const w = await setup({ sponsor: { url: sponsor.url, chainIds: [11155111] }, found: () => found });
    await refused(w.spend.send(await w.spend.preview({ kind: 'transfer', network: 'sepolia', from: 'sponsor', token: null, amount: '1', to: OTHER_ZK })));
    found = [(await (await chain.getSigner(0)).sendTransaction({ to: PROXY, data: `0x7a11${'c1'.repeat(32)}` })).hash];
    w.scanned();
    await until(() => w.send.getState().transactions[0]?.status !== 'pending');
    expect(w.send.getState().transactions).toMatchObject([{ hash: null, status: 'failed' }]);
  } finally {
    sponsor.stop();
  }
});

it('spend: the answer and the end of the wait together leave the hash, and a late answer too', async () => {
  const w = await setup();
  const entry = { chainId: 11155111, kind: 'transfer', to: OTHER_ZK, token: null, symbol: 'ETH', decimals: 18, amount: '1' };
  const hash = (await (await chain.getSigner(0)).sendTransaction({ to: PROXY, data: CALL })).hash;
  for (const ends of [['lost', { hash }], [{ hash }, 'lost']] as const) {
    const id = await w.send.expect(entry, { nullifiers: ['0x0a'], commitments: [MADE] }, '0zk-own', 'sponsor');
    await Promise.all(ends.map((end) => w.send.settle(id, end)));
    expect(w.send.getState().transactions.find((t) => t.id === id)).toMatchObject({ hash });
    await until(() => w.send.getState().transactions.find((t) => t.id === id)?.status === 'confirmed');
    expect(await w.db.all<{ status: string; hash: string }>('SELECT status, hash FROM transactions WHERE id = ?', [id])).toEqual([{ status: 'confirmed', hash }]);
  }
});

it('spend: with a history that did not open, no private spend starts', async () => {
  const w = await setup();
  await w.send.close();
  await w.send.open({ ...w.db, all: () => Promise.reject(new Error('disk')) }, w.words);
  expect(w.send.getState().phase).toBe('error');
  expect(await refused(w.spend.preview({ kind: 'transfer', network: 'sepolia', from: 0, token: null, amount: '1', to: OTHER_ZK }))).toContain('The history of the transactions is not open');
});