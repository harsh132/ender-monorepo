// `bun test` in packages/sdk: make private (shield), on a local anvil chain with Sepolia's chain ID.
// The engine is a fake that gives the call; the RAILGUN call itself runs in the extension's e2e on a
// fork of Sepolia. Without anvil (Foundry) on the PATH, these tests are skipped.
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Interface, JsonRpcProvider, Wallet, getAddress, keccak256, parseEther } from 'ethers';

import {
  BUILT_IN_NETWORKS,
  createAccounts,
  createSend,
  createShield,
  openWalletDb,
  type BalancesState,
  type Engine,
  type EngineCommand,
  type NetworkInfo,
  type NetworksState,
  type OpenSql,
  type Sql,
  type Store,
  type TokensState,
} from '../src';

const ANVIL = Bun.which('anvil');
const PORT = 19_545 + Math.floor(Math.random() * 1000);
const RPC = `http://127.0.0.1:${PORT}`;
/** Anvil's first funded account. */
const FUNDER = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
/** A token with 6 decimals and `approve`, `allowance` and `transferFrom`; a million TST to its deployer. From a 25-line Solidity file. */
const TOKEN_CODE = '0x608060405234801561000f575f80fd5b50335f90815260208190526040902064e8d4a510009055610491806100335f395ff3fe608060405234801561000f575f80fd5b5060043610610085575f3560e01c806370a082311161005857806370a082311461011857806395d89b4114610145578063a9059cbb14610167578063dd62ed3e1461017a575f80fd5b806306fdde0314610089578063095ea7b3146100c857806323b872dd146100eb578063313ce567146100fe575b5f80fd5b6100b26040518060400160405280600a8152602001692a32b9ba102a37b5b2b760b11b81525081565b6040516100bf9190610345565b60405180910390f35b6100db6100d63660046103ac565b6101a4565b60405190151581526020016100bf565b6100db6100f93660046103d4565b6101d1565b610106600681565b60405160ff90911681526020016100bf565b61013761012636600461040d565b5f6020819052908152604090205481565b6040519081526020016100bf565b6100b2604051806040016040528060038152602001621514d560ea1b81525081565b6100db6101753660046103ac565b61027f565b610137610188366004610426565b600160209081525f928352604080842090915290825290205481565b335f9081526001602081815260408084206001600160a01b03871685529091529091208290555b92915050565b6001600160a01b0383165f9081526001602090815260408083203384529091528120548211156102345760405162461bcd60e51b8152602060048201526009602482015268616c6c6f77616e636560b81b60448201526064015b60405180910390fd5b6001600160a01b0384165f9081526001602090815260408083203384529091528120805484929061026690849061046b565b909155506102779050848484610292565b949350505050565b5f61028b338484610292565b9392505050565b6001600160a01b0383165f908152602081905260408120548211156102e35760405162461bcd60e51b815260206004820152600760248201526662616c616e636560c81b604482015260640161022b565b6001600160a01b0384165f908152602081905260408120805484929061030a90849061046b565b90915550506001600160a01b0383165f908152602081905260408120805484929061033690849061047e565b90915550600195945050505050565b5f602080835283518060208501525f5b8181101561037157858101830151858201604001528201610355565b505f604082860101526040601f19601f8301168501019250505092915050565b80356001600160a01b03811681146103a7575f80fd5b919050565b5f80604083850312156103bd575f80fd5b6103c683610391565b946020939093013593505050565b5f805f606084860312156103e6575f80fd5b6103ef84610391565b92506103fd60208501610391565b9150604084013590509250925092565b5f6020828403121561041d575f80fd5b61028b82610391565b5f8060408385031215610437575f80fd5b61044083610391565b915061044e60208401610391565b90509250929050565b634e487b7160e01b5f52601160045260245ffd5b818103818111156101cb576101cb610457565b808201808211156101cb576101cb61045756';
/** As USDT: an approve from one non-zero allowance to another reverts. Symbol USDX, 6 decimals, a million to its deployer. */
const USDT_CODE = '0x608060405234801561000f575f80fd5b50335f90815260208190526040902064e8d4a5100090556103dd806100335f395ff3fe608060405234801561000f575f80fd5b506004361061007a575f3560e01c806370a082311161005857806370a08231146100fb57806395d89b4114610128578063a9059cbb1461014b578063dd62ed3e1461015e575f80fd5b806306fdde031461007e578063095ea7b3146100be578063313ce567146100e1575b5f80fd5b6100a86040518060400160405280600b81526020016a15195d1a195c8815195cdd60aa1b81525081565b6040516100b591906102c3565b60405180910390f35b6100d16100cc36600461032a565b610188565b60405190151581526020016100b5565b6100e9600681565b60405160ff90911681526020016100b5565b61011a610109366004610352565b5f6020819052908152604090205481565b6040519081526020016100b5565b6100a8604051806040016040528060048152602001630aaa688b60e31b81525081565b6100d161015936600461032a565b610223565b61011a61016c366004610372565b600160209081525f928352604080842090915290825290205481565b5f8115806101b65750335f9081526001602090815260408083206001600160a01b0387168452909152902054155b6101f55760405162461bcd60e51b815260206004820152600b60248201526a1c995cd95d08199a5c9cdd60aa1b60448201526064015b60405180910390fd5b50335f9081526001602081815260408084206001600160a01b03871685529091529091208290555b92915050565b335f9081526020819052604081205482111561026b5760405162461bcd60e51b815260206004820152600760248201526662616c616e636560c81b60448201526064016101ec565b335f90815260208190526040812080548492906102899084906103b7565b90915550506001600160a01b0383165f90815260208190526040812080548492906102b59084906103ca565b909155506001949350505050565b5f602080835283518060208501525f5b818110156102ef578581018301518582016040015282016102d3565b505f604082860101526040601f19601f8301168501019250505092915050565b80356001600160a01b0381168114610325575f80fd5b919050565b5f806040838503121561033b575f80fd5b6103448361030f565b946020939093013593505050565b5f60208284031215610362575f80fd5b61036b8261030f565b9392505050565b5f8060408385031215610383575f80fd5b61038c8361030f565b915061039a6020840161030f565b90509250929050565b634e487b7160e01b5f52601160045260245ffd5b8181038181111561021d5761021d6103a3565b8082018082111561021d5761021d6103a356';
const ERC20 = new Interface([
  'function transfer(address to, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
]);

/** Sepolia, on the anvil node. */
const SEPOLIA: NetworkInfo = { ...BUILT_IN_NETWORKS.find((n) => n.key === 'sepolia')!, rpcUrls: [RPC] };
/** A network that the user added: no RAILGUN. */
const ADDED: NetworkInfo = { ...SEPOLIA, key: 'custom-31337', chainId: 31337, builtIn: false };
/** The RAILGUN contract of the fake engine's call: an address with no code, so any call to it succeeds. */
const PROXY = Wallet.createRandom().address;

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
let funder: Wallet;
let token: string;
let usdt: string;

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
  funder = new Wallet(FUNDER, chain);
  token = (await (await funder.sendTransaction({ data: TOKEN_CODE })).wait())!.contractAddress!.toLowerCase();
  usdt = (await (await funder.sendTransaction({ data: USDT_CODE })).wait())!.contractAddress!.toLowerCase();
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

/**
 * A wallet with the services that a shield needs: the address book, the send, and fakes of the
 * engine (it gives the call) and of the private balances (their address, and their refreshes).
 */
const setup = async (opts: { balances?: Partial<BalancesState>; networks?: NetworkInfo[] } = {}) => {
  const words = Wallet.createRandom().mnemonic!.phrase;
  const db = await openWalletDb(memorySql(), words);
  const accounts = createAccounts();
  await accounts.open(db, words);
  const address = accounts.signer(0).address;
  const list = opts.networks ?? [SEPOLIA];
  const networks = store<NetworksState>({ phase: 'ready', networks: list, active: list[0]!, showTestnets: true, error: null });
  const tokens = store<TokensState>({
    phase: 'ready',
    tokens: [
      { chainId: 11155111, address: token, symbol: 'TST', name: 'Test Token', decimals: 6, builtIn: true },
      { chainId: 11155111, address: usdt, symbol: 'USDX', name: 'Tether Test', decimals: 6, builtIn: true },
    ],
    error: null,
  });
  const commands: EngineCommand[] = [];
  const engine: Engine = {
    send: async <T>(c: EngineCommand): Promise<T> => {
      commands.push(c);
      if (c.type !== 'populateShield') throw new Error(`unexpected ${c.type}`);
      return { to: PROXY, data: '0x5ec1d0', value: c.token ? 0n : c.amount, feeBasisPoints: 25 } as T;
    },
    onEvent: () => () => {},
    restart: () => {},
  };
  const loads: string[] = [];
  const balances = {
    getState: (): BalancesState => ({ phase: 'ready', railgunAddress: '0zk-test', balances: [], scans: [], error: null, msPerHash: null, ...opts.balances }),
    loadNetwork: async (key: string) => void loads.push(key),
  };
  const send = createSend({ networks, accounts, tokens, pollMs: 50 });
  await send.open(db, words);
  const shield = createShield({ engine, networks, tokens, accounts, balances });
  return { words, accounts, address, send, shield, commands, loads };
};

const fund = async (to: string, eth: string, tst = 0n, of = token) => {
  await chain.send('anvil_setBalance', [to, `0x${parseEther(eth).toString(16)}`]);
  if (tst) await (await funder.sendTransaction({ to: of, data: ERC20.encodeFunctionData('transfer', [to, tst]) })).wait();
};

const it = ANVIL ? test : test.skip;

it('shield: a token needs an approve of exactly the amount, then the shield', async () => {
  const w = await setup();
  await fund(w.address, '1', 5_000_000n);
  const first = await w.shield.preview({ network: 'sepolia', from: 0, token, amount: '1.5' });
  expect(first).toMatchObject({ kind: 'approve', to: PROXY, token, symbol: 'TST', amount: '1500000', railgunFee: null });
  expect(first.call).toEqual({ to: getAddress(token), data: ERC20.encodeFunctionData('approve', [PROXY, 1_500_000n]), value: '0' });
  // The engine got the wallet's own 0zk address, and the key from the public address's signature of RAILGUN's message.
  const key = keccak256(await Wallet.fromPhrase(w.words).signMessage('RAILGUN_SHIELD'));
  expect(w.commands).toEqual([
    { type: 'populateShield', networkName: 'Ethereum_Sepolia', shieldPrivateKey: key, railgunAddress: '0zk-test', token, amount: 1_500_000n },
  ]);
  expect(w.loads).toEqual(['sepolia']);

  await w.send.send(first);
  await until(() => w.send.getState().transactions[0]?.status === 'confirmed');
  expect(BigInt(await chain.call({ to: token, data: ERC20.encodeFunctionData('allowance', [w.address, PROXY]) }))).toBe(1_500_000n);

  const second = await w.shield.preview({ network: 'sepolia', from: 0, token, amount: '1.5' });
  expect(second).toMatchObject({ kind: 'shield', to: PROXY, amount: '1500000', railgunFee: '3750', call: { to: PROXY, data: '0x5ec1d0', value: '0' } });
  const hash = await w.send.send(second);
  await until(() => w.send.getState().transactions[0]?.status === 'confirmed');
  expect((await chain.getTransaction(hash))!.data).toBe('0x5ec1d0');
  expect(w.send.getState().transactions.map((t) => [t.kind, t.symbol, t.amount, t.to])).toEqual([
    ['shield', 'TST', '1500000', PROXY],
    ['approve', 'TST', '1500000', PROXY],
  ]);
});

it('shield: the native currency is the value of the call, with no approve', async () => {
  const w = await setup();
  await fund(w.address, '1');
  const p = await w.shield.preview({ network: 'sepolia', from: 0, token: null, amount: '0.25' });
  expect(p).toMatchObject({ kind: 'shield', token: null, symbol: 'ETH', amount: '250000000000000000', railgunFee: '625000000000000', call: { to: PROXY, value: '250000000000000000' } });
  expect(w.commands[0]).toMatchObject({ type: 'populateShield', token: null, amount: 250_000_000_000_000_000n });
  const hash = await w.send.send(p);
  await until(() => w.send.getState().transactions[0]?.status === 'confirmed');
  expect((await chain.getTransaction(hash))!.value).toBe(250_000_000_000_000_000n);
});

it('shield: the preview refuses a draft that cannot work, before any signature', async () => {
  const w = await setup({ networks: [SEPOLIA, ADDED] });
  await fund(w.address, '0.001', 1_000_000n);
  const refused = (p: Promise<unknown>) => p.then(() => null, (e: Error) => e.message);
  expect(await refused(w.shield.preview({ network: 'custom-31337', from: 0, token: null, amount: '0.1' }))).toBe('RAILGUN does not run on that network.');
  expect(await refused(w.shield.preview({ network: 'sepolia', from: 0, token: null, amount: 'abc' }))).toBe('Enter a valid amount.');
  expect(await refused(w.shield.preview({ network: 'sepolia', from: 0, token: '0x0000000000000000000000000000000000000001', amount: '1' }))).toBe('That token is not in the list of this network.');
  expect(w.commands).toEqual([]);
  expect(await refused(w.shield.preview({ network: 'sepolia', from: 0, token, amount: '2' }))).toBe('There is not enough TST at this address.');
  expect(await refused(w.shield.preview({ network: 'sepolia', from: 0, token: null, amount: '0.001' }))).toBe('There is not enough ETH for the amount and the network fee.');
  const locked = await setup({ balances: { phase: 'locked', railgunAddress: null } });
  expect(await refused(locked.shield.preview({ network: 'sepolia', from: 0, token: null, amount: '0.1' }))).toBe('The private balance is not open yet.');
  expect(locked.commands).toEqual([]);
});

it('shield: an allowance that is left gets a new approve; a token that refuses that (USDT) gets an approve of 0 first', async () => {
  const w = await setup();
  const allowance = async (of: string) => BigInt(await chain.call({ to: of, data: ERC20.encodeFunctionData('allowance', [w.address, PROXY]) }));
  const confirmed = async (p: Awaited<ReturnType<typeof w.shield.preview>>) => {
    const count = w.send.getState().transactions.length;
    await w.send.send(p);
    await until(() => w.send.getState().transactions.length === count + 1 && w.send.getState().transactions[0]!.status === 'confirmed');
  };
  // 1 of each is allowed already, from an earlier approve.
  await fund(w.address, '1', 5_000_000n, token);
  await fund(w.address, '1', 5_000_000n, usdt);
  const own = w.accounts.signer(0).connect(chain);
  for (const of of [token, usdt]) await (await own.sendTransaction({ to: of, data: ERC20.encodeFunctionData('approve', [PROXY, 1_000_000n]) })).wait();

  // A token that accepts the change: the approve of the amount at once.
  const direct = await w.shield.preview({ network: 'sepolia', from: 0, token, amount: '2' });
  expect(direct).toMatchObject({ kind: 'approve', amount: '2000000', call: { data: ERC20.encodeFunctionData('approve', [PROXY, 2_000_000n]) } });

  // USDT: 0 first, then the amount, then the shield.
  const reset = await w.shield.preview({ network: 'sepolia', from: 0, token: usdt, amount: '2' });
  expect(reset).toMatchObject({ kind: 'approve', amount: '0', symbol: 'USDX', call: { data: ERC20.encodeFunctionData('approve', [PROXY, 0n]) } });
  await confirmed(reset);
  expect(await allowance(usdt)).toBe(0n);
  const approve = await w.shield.preview({ network: 'sepolia', from: 0, token: usdt, amount: '2' });
  expect(approve).toMatchObject({ kind: 'approve', amount: '2000000' });
  await confirmed(approve);
  expect(await allowance(usdt)).toBe(2_000_000n);
  expect(await w.shield.preview({ network: 'sepolia', from: 0, token: usdt, amount: '2' })).toMatchObject({ kind: 'shield', amount: '2000000', railgunFee: '5000' });
});
