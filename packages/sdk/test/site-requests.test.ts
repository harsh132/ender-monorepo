// `bun test` in packages/sdk: a site's provider requests on its own address, on a local anvil chain.
// Without anvil (Foundry) on the PATH, these tests are skipped.
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { AbiCoder, Interface, JsonRpcProvider, Transaction, TypedDataEncoder, Wallet, parseEther, recoverAddress, verifyMessage, verifyTypedData } from 'ethers';

import {
  ProviderError,
  SIMPLE_7702_ACCOUNT,
  createAccounts,
  delegationOf,
  previewCalls,
  createSend,
  createSiteRequests,
  createSites,
  openWalletDb,
  type NetworkInfo,
  type NetworksState,
  type OpenSql,
  type Sql,
  type Store,
  type TokensState,
  type TxPreview,
} from '../src';
import { ACCOUNT_CODE } from './simple-7702';

const ANVIL = Bun.which('anvil');
const PORT = 24_545 + Math.floor(Math.random() * 1000);
const RPC = `http://127.0.0.1:${PORT}`;
const SITE = 'https://app.example.org/swap';
const ORIGIN = 'app.example.org';
let anvil: ReturnType<typeof Bun.spawn> | null = null;
let chain: JsonRpcProvider;

beforeAll(async () => {
  if (!ANVIL) return;
  anvil = Bun.spawn([ANVIL, '--port', String(PORT), '--silent', '--hardfork', 'prague'], { stdout: 'ignore', stderr: 'ignore' });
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
  await chain.send('anvil_setCode', [SIMPLE_7702_ACCOUNT, ACCOUNT_CODE]);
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

const network = (key: string, chainId: number): NetworkInfo => ({
  key,
  chainId,
  name: key,
  shortName: key,
  nativeCurrency: { symbol: 'ETH', name: 'Ether', decimals: 18 },
  rpcUrls: [RPC],
  blockExplorer: '',
  color: '#000',
  isTestnet: true,
  builtIn: false,
});
const ANVIL_NET = network('custom-31337', 31337);
const OTHER = network('custom-9', 9);

const setup = async (list = [ANVIL_NET, OTHER], watchMs?: number) => {
  const words = Wallet.createRandom().mnemonic!.phrase;
  const db = await openWalletDb(memorySql(), words);
  let active = list[0]!;
  const networks: Store<NetworksState> = {
    getState: () => ({ phase: 'ready', networks: list, active, showTestnets: true, error: null }),
    subscribe: () => () => {},
  };
  const tokens: Store<TokensState> = { getState: () => ({ phase: 'ready', tokens: [], error: null }), subscribe: () => () => {} };
  const accounts = createAccounts();
  await accounts.open(db, words);
  const sites = createSites();
  await sites.open(db, words);
  const send = createSend({ networks, accounts, tokens, pollMs: 50, watchMs });
  await send.open(db, words);
  const requests = createSiteRequests({ sites, networks, send });
  await requests.open(db, words);
  return { words, db, sites, send, requests, setActive: (n: NetworkInfo) => void (active = n) };
};

/** public.test.ts's token: 6 decimals, `transfer`, and a million TST to its deployer. */
const TOKEN_CODE =
  '0x608060405234801561001057600080fd5b5033600090815260208190526040902064e8d4a5100090556102fa806100376000396000f3fe608060405234801561001057600080fd5b50600436106100575760003560e01c806306fdde031461005c578063313ce5671461009b57806370a08231146100b557806395d89b41146100e3578063a9059cbb14610105575b600080fd5b6100856040518060400160405280600a8152602001692a32b9ba102a37b5b2b760b11b81525081565b60405161009291906101d1565b60405180910390f35b6100a3600681565b60405160ff9091168152602001610092565b6100d56100c336600461023c565b60006020819052908152604090205481565b604051908152602001610092565b610085604051806040016040528060038152602001621514d560ea1b81525081565b61011861011336600461025e565b610128565b6040519015158152602001610092565b336000908152602081905260408120548211156101755760405162461bcd60e51b815260206004820152600760248201526662616c616e636560c81b604482015260640160405180910390fd5b336000908152602081905260408120805484929061019490849061029e565b90915550506001600160a01b038316600090815260208190526040812080548492906101c19084906102b1565b9091555060019150505b92915050565b60006020808352835180602085015260005b818110156101ff578581018301518582016040015282016101e3565b506000604082860101526040601f19601f8301168501019250505092915050565b80356001600160a01b038116811461023757600080fd5b919050565b60006020828403121561024e57600080fd5b61025782610220565b9392505050565b6000806040838503121561027157600080fd5b61027a83610220565b946020939093013593505050565b634e487b7160e01b600052601160045260246000fd5b818103818111156101cb576101cb610288565b808201808211156101cb576101cb61028856fea26469706673582212207ef226a73b666960603920c8a46149055879083c8a21bb10609bd3b9bdcd507564736f6c63430008180033';

/** Code that reverts with the data 0xdeadbeef: PUSH4 deadbeef, PUSH1 0, MSTORE, PUSH1 4, PUSH1 28, REVERT. */
const REVERTS = '0x63deadbeef6000526004601cfd';

/**
 * A test NFT (solc 0.8.24, from this Solidity): token #7 is `to`'s; `transferFrom`, `burn`, `approve`
 * with their events; `ownerOf` reverts for no owner; and a `balanceOf(who)` that writes: it gives #7
 * back to `who` (a read that a preview must not let change what it finds).
 *
 *   constructor(address to) { owners[7] = to; emit Transfer(address(0), to, 7); }
 *   function ownerOf(uint256 id) external view returns (address o) { o = owners[id]; require(o != address(0)); }
 *   function balanceOf(address who) external returns (uint256) { owners[7] = who; return 1; }
 *   function transferFrom(address from, address to, uint256 id) external { require(owners[id] == from && msg.sender == from); owners[id] = to; emit Transfer(from, to, id); }
 *   function burn(uint256 id) external { require(owners[id] == msg.sender); owners[id] = address(0); emit Transfer(msg.sender, address(0), id); }
 *   function approve(address to, uint256 id) external { require(owners[id] == msg.sender); emit Approval(msg.sender, to, id); }
 */
const NFT_CODE =
  '0x608060405234801561001057600080fd5b5060405161052038038061052083398101604081905261002f916100a9565b6007600081815260208190527f870253054e3d98b71abec8fff9ebf8a15d167f15909091a800d4acaab9266d2b80546001600160a01b0319166001600160a01b0385169081179091556040519091907fddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef908290a4506100d9565b6000602082840312156100bb57600080fd5b81516001600160a01b03811681146100d257600080fd5b9392505050565b610438806100e86000396000f3fe608060405234801561001057600080fd5b50600436106100575760003560e01c8063095ea7b31461005c57806323b872dd1461007157806342966c68146100845780636352211e1461009757806370a08231146100c7575b600080fd5b61006f61006a36600461031e565b610131565b005b61006f61007f366004610348565b6101ac565b61006f610092366004610384565b610243565b6100aa6100a5366004610384565b6102b2565b6040516001600160a01b0390911681526020015b60405180910390f35b6101236100d536600461039d565b600760009081526020527f870253054e3d98b71abec8fff9ebf8a15d167f15909091a800d4acaab9266d2b80546001600160a01b0319166001600160a01b0392909216919091179055600190565b6040519081526020016100be565b6000818152602081905260409020546001600160a01b031633146101705760405162461bcd60e51b8152600401610167906103bf565b60405180910390fd5b60405181906001600160a01b0384169033907f8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b92590600090a45050565b6000818152602081905260409020546001600160a01b0384811691161480156101dd5750336001600160a01b038416145b6101f95760405162461bcd60e51b8152600401610167906103bf565b60008181526020819052604080822080546001600160a01b0319166001600160a01b0386811691821790925591518493918716916000805160206103e383398151915291a4505050565b6000818152602081905260409020546001600160a01b031633146102795760405162461bcd60e51b8152600401610167906103bf565b60008181526020819052604080822080546001600160a01b03191690555182919033906000805160206103e3833981519152908390a450565b6000818152602081905260409020546001600160a01b0316806103025760405162461bcd60e51b81526020600482015260086024820152673737903a37b5b2b760c11b6044820152606401610167565b919050565b80356001600160a01b038116811461030257600080fd5b6000806040838503121561033157600080fd5b61033a83610307565b946020939093013593505050565b60008060006060848603121561035d57600080fd5b61036684610307565b925061037460208501610307565b9150604084013590509250925092565b60006020828403121561039657600080fd5b5035919050565b6000602082840312156103af57600080fd5b6103b882610307565b9392505050565b6020808252600990820152686e6f7420796f75727360b81b60408201526060019056feddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3efa26469706673582212204f72870ca72854afdebb03a728a0e5fc45a19f964b052a55e1c81ad47e42e45764736f6c63430008180033';

const it = ANVIL ? test : test.skip;
/** The code and message of a request that must fail. */
const refused = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: ProviderError) => ({ code: e.code, message: e.message }),
  );
const until = async (check: () => boolean) => {
  for (let i = 0; i < 2000 && !check(); i++) await Bun.sleep(5);
  expect(check()).toBe(true);
};

it('site requests: a connect waits for the user, then the site has its address', async () => {
  const w = await setup();
  expect(await w.requests.request(SITE, { method: 'eth_chainId' })).toBe('0x7a69');
  expect(await w.requests.request(SITE, { method: 'net_version' })).toBe('31337');
  expect(await w.requests.request(SITE, { method: 'eth_accounts' })).toEqual([]);
  const address = w.sites.preview(SITE)!.address;

  const asking = w.requests.request(SITE, { method: 'eth_requestAccounts' }, { name: 'Example', iconUri: null, verification: 'BROWSER' });
  await until(() => w.requests.getState().requests.length === 1);
  const r = w.requests.getState().requests[0]!;
  expect(r).toMatchObject({ kind: 'connect', origin: ORIGIN, address, chainId: 31337, name: 'Example', verification: 'BROWSER', known: false });
  await w.requests.approve(r.id);
  expect(await asking).toEqual([address]);
  expect(w.requests.getState().requests).toEqual([]);
  expect(await w.requests.request(SITE, { method: 'eth_accounts' })).toEqual([address]);
  expect(await w.requests.request(SITE, { method: 'wallet_getPermissions' })).toEqual([{ parentCapability: 'eth_accounts' }]);
  // Connected: no question.
  expect(await w.requests.request(SITE, { method: 'eth_requestAccounts' })).toEqual([address]);
  // A new WalletConnect session (`fresh`): a question though the site is connected.
  const fresh = w.requests.request(SITE, { method: 'eth_requestAccounts' }, { fresh: true });
  await until(() => w.requests.getState().requests.length === 1);
  // `known`: the site has an address already, so a UI must show that, with how its origin was checked.
  expect(w.requests.getState().requests[0]).toMatchObject({ kind: 'connect', origin: ORIGIN, address, verification: 'UNKNOWN', known: true });
  await w.requests.approve(w.requests.getState().requests[0]!.id);
  expect(await fresh).toEqual([address]);
  // The network that the request names (WalletConnect's), in place of the site's.
  expect(await w.requests.request(SITE, { method: 'eth_chainId' }, { chainId: 9 })).toBe('0x9');
  expect(await w.requests.request(SITE, { method: 'eth_chainId' })).toBe('0x7a69');

  // A refusal, for another site.
  const other = w.requests.request('https://other.example', { method: 'eth_requestAccounts' });
  await until(() => w.requests.getState().requests.length === 1);
  w.requests.reject(w.requests.getState().requests[0]!.id);
  expect(await refused(other)).toEqual({ code: 4001, message: 'The user refused the request.' });

  // A revoke disconnects: the site sees no account, and keeps its address for the next connect.
  await w.requests.request(SITE, { method: 'wallet_revokePermissions', params: [{ eth_accounts: {} }] });
  expect(await w.requests.request(SITE, { method: 'eth_accounts' })).toEqual([]);
  expect(w.sites.preview(SITE)).toEqual({ origin: ORIGIN, address, known: true });
});

it('site requests: messages and typed data are signed by the site address, after the user says yes', async () => {
  const w = await setup();
  expect(await refused(w.requests.request(SITE, { method: 'personal_sign', params: ['0x68656c6c6f', '0x0'] }))).toEqual({ code: 4100, message: 'Connect first.' });
  const site = await w.sites.connect(SITE, { verification: 'BROWSER' });

  const signing = w.requests.request(SITE, { method: 'personal_sign', params: ['0x68656c6c6f', site.address] });
  await until(() => w.requests.getState().requests.length === 1);
  expect(w.requests.getState().requests[0]).toMatchObject({ kind: 'sign', method: 'personal_sign', message: 'hello', address: site.address });
  await w.requests.approve(w.requests.getState().requests[0]!.id);
  expect(verifyMessage('hello', (await signing) as string).toLowerCase()).toBe(site.address);

  const typed = {
    types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'chainId', type: 'uint256' }], Mail: [{ name: 'contents', type: 'string' }] },
    primaryType: 'Mail',
    domain: { name: 'Example', chainId: 31337 },
    message: { contents: 'Hi' },
  };
  // As an object: what is signed is what the user saw, though the site changes it while it waits.
  const given = structuredClone(typed);
  const typing = w.requests.request(SITE, { method: 'eth_signTypedData_v4', params: [site.address, given] });
  await until(() => w.requests.getState().requests.length === 1);
  given.message.contents = 'Changed';
  expect(JSON.parse((w.requests.getState().requests[0] as { message: string }).message).message).toEqual({ contents: 'Hi' });
  await w.requests.approve(w.requests.getState().requests[0]!.id);
  const signature = (await typing) as string;
  expect(verifyTypedData(typed.domain, { Mail: typed.types.Mail }, typed.message, signature).toLowerCase()).toBe(site.address);

  // EIP-712's own example, with a type that it does not use (as MetaMask's test dapp sends):
  // signed as v4 does it, from \`primaryType\`, so the digest is the spec's.
  const spec = {
    types: {
      EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }],
      Person: [{ name: 'name', type: 'string' }, { name: 'wallet', type: 'address' }],
      Mail: [{ name: 'from', type: 'Person' }, { name: 'to', type: 'Person' }, { name: 'contents', type: 'string' }],
      Group: [{ name: 'name', type: 'string' }, { name: 'members', type: 'Person[]' }],
    },
    primaryType: 'Mail',
    domain: { name: 'Ether Mail', version: '1', chainId: 1, verifyingContract: '0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC' },
    message: { from: { name: 'Cow', wallet: '0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826' }, to: { name: 'Bob', wallet: '0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB' }, contents: 'Hello, Bob!' },
  };
  const specSigning = w.requests.request(SITE, { method: 'eth_signTypedData_v4', params: [site.address, JSON.stringify(spec)] }, { chainId: 1 });
  await until(() => w.requests.getState().requests.length === 1);
  await w.requests.approve(w.requests.getState().requests[0]!.id);
  const digest = TypedDataEncoder.hash(spec.domain, { Person: spec.types.Person, Mail: spec.types.Mail }, spec.message);
  expect(digest).toBe('0xbe609aee343fb3c4b28e1df9e632fca64fcfaede20f02e86244efddf30957bd2');
  expect(recoverAddress(digest, (await specSigning) as string).toLowerCase()).toBe(site.address);
  // A type may be named as a property of every object (`constructor`).
  const odd = { types: { constructor: [{ name: 'note', type: 'string' }] }, primaryType: 'constructor', domain: { name: 'Odd', chainId: 1 }, message: { note: 'hi' } };
  const oddSigning = w.requests.request(SITE, { method: 'eth_signTypedData_v4', params: [site.address, JSON.stringify(odd)] }, { chainId: 1 });
  await until(() => w.requests.getState().requests.length === 1);
  await w.requests.approve(w.requests.getState().requests[0]!.id);
  expect(verifyTypedData(odd.domain, odd.types, odd.message, (await oddSigning) as string).toLowerCase()).toBe(site.address);

  // With no primaryType, an unused type leaves it ambiguous: refused before any question.
  const { primaryType: _, ...ambiguous } = spec;
  expect((await refused(w.requests.request(SITE, { method: 'eth_signTypedData_v4', params: [site.address, JSON.stringify(ambiguous)] }, { chainId: 1 })))?.code).toBe(-32602);
  expect(w.requests.getState().requests).toEqual([]);

  // Typed data for another network: refused, with no question.
  const elsewhere = { ...typed, domain: { name: 'Example', chainId: '0x1' } };
  expect(await refused(w.requests.request(SITE, { method: 'eth_signTypedData_v4', params: [site.address, JSON.stringify(elsewhere)] }))).toEqual({ code: -32602, message: 'The typed data is for another network.' });
  expect(w.requests.getState().requests).toEqual([]);
});

it("site requests: a transaction is signed by the site address on the site's network, and recorded", async () => {
  const w = await setup();
  const site = await w.sites.connect(SITE, { verification: 'BROWSER' });
  await chain.send('anvil_setBalance', [site.address, `0x${parseEther('1').toString(16)}`]);
  const to = Wallet.createRandom().address;
  const given = { from: site.address, to, value: '0x2386f26fc10000' };
  const sending = w.requests.request(SITE, { method: 'eth_sendTransaction', params: [given] });
  await until(() => w.requests.getState().requests.length === 1);
  const shown = w.requests.getState().requests[0] as { fee: string };
  expect(shown).toMatchObject({ kind: 'transaction', chainId: 31337, to: to.toLowerCase(), value: '10000000000000000', data: '0x' });
  expect(BigInt(shown.fee)).toBeGreaterThan(0n);
  // A change while it waits is not sent: the user saw 0.01.
  given.value = '0xde0b6b3a7640000';
  await w.requests.approve(w.requests.getState().requests[0]!.id);
  const hash = (await sending) as string;
  expect((await chain.getTransaction(hash))!.from.toLowerCase()).toBe(site.address);
  expect(await chain.getBalance(to)).toBe(parseEther('0.01'));
  await until(() => w.send.getState().transactions[0]?.status === 'confirmed');
  expect(w.send.getState().transactions[0]).toMatchObject({ hash, kind: 'site', account: site.address, amount: '10000000000000000' });
  expect(await w.db.all<{ source: string }>('SELECT source FROM transactions')).toEqual([{ source: 'site' }]);
  // A read goes to the site's network.
  expect(await w.requests.request(SITE, { method: 'eth_getBalance', params: [to, 'latest'] })).toBe('0x2386f26fc10000');

  // The preview of a transaction: the line for its call and what the address gives, after the simulation.
  const previewing = w.requests.request(SITE, { method: 'eth_sendTransaction', params: [{ to, value: '0x2386f26fc10000' }] });
  await until(() => w.requests.getState().requests.length === 1);
  await until(() => (w.requests.getState().requests[0] as { preview: { status: string } }).preview.status === 'done');
  expect((w.requests.getState().requests[0] as { preview: unknown }).preview).toEqual({
    status: 'done',
    simulated: true,
    ok: true,
    calls: [`Send 0.01 ETH to ${to.slice(0, 6)}…${to.slice(-4)}`],
    changes: [{ text: '−0.01 ETH', in: false }],
    warnings: [],
  });
  w.requests.reject(w.requests.getState().requests[0]!.id);
  await previewing.catch(() => {});
  // A token's transfer: its line, and the token that leaves.
  const deployer = new Wallet('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', chain);
  // Not at the deployer's first address: public.test.ts lists its token there, for chain 31337, for the whole run.
  await (await deployer.sendTransaction({ to: deployer.address })).wait();
  const token = (await (await deployer.sendTransaction({ data: TOKEN_CODE })).wait())!.contractAddress!;
  await (await deployer.sendTransaction({ to: token, data: new Interface(['function transfer(address,uint256)']).encodeFunctionData('transfer', [site.address, 5_000_000n]) })).wait();
  const tokenCall = new Interface(['function transfer(address,uint256)']).encodeFunctionData('transfer', [to, 1_500_000n]);
  const sendingToken = w.requests.request(SITE, { method: 'eth_sendTransaction', params: [{ to: token, data: tokenCall }] });
  await until(() => w.requests.getState().requests.length === 1);
  await until(() => (w.requests.getState().requests[0] as { preview: { status: string } }).preview.status === 'done');
  const tokenPreview = (w.requests.getState().requests[0] as { preview: { calls: string[]; changes: unknown[]; ok: boolean } }).preview;
  expect(tokenPreview.ok).toBe(true);
  // Not on the network's list: its symbol is its own claim, shown with its address. The change is its balance's.
  const tag = `TST (unverified ${token.slice(0, 6)}…${token.slice(-4)})`;
  expect(tokenPreview.calls[0]).toStartWith(`Transfer 1.5 ${tag} to `);
  expect(tokenPreview.changes).toEqual([{ text: `−1.5 ${tag}`, in: false }]);
  w.requests.reject(w.requests.getState().requests[0]!.id);
  await sendingToken.catch(() => {});
  // A contract that only emits Transfer(caller, to, 1500000), with no balances: no change is claimed.
  const emitter = Wallet.createRandom().address;
  // PUSH3 1500000, PUSH1 0, MSTORE, PUSH20 to, CALLER, PUSH32 Transfer's topic, PUSH1 32, PUSH1 0, LOG3, STOP.
  const code = `0x6216e360600052${'73'}${to.slice(2).toLowerCase()}337fddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef60206000a300`;
  await chain.send('anvil_setCode', [emitter, code]);
  const emitting = w.requests.request(SITE, { method: 'eth_sendTransaction', params: [{ to: emitter, data: '0x12345678', gas: '0x30000' }] });
  await until(() => w.requests.getState().requests.length === 1);
  await until(() => (w.requests.getState().requests[0] as { preview: { status: string } }).preview.status === 'done');
  expect((w.requests.getState().requests[0] as { preview: unknown }).preview).toMatchObject({
    ok: true,
    calls: [`Call 0x12345678 on ${emitter.slice(0, 6)}…${emitter.slice(-4)}`],
    changes: [],
  });
  w.requests.reject(w.requests.getState().requests[0]!.id);
  await emitting.catch(() => {});

  // The site's gas, fees and nonce: the fee shows their most, and they are what is signed.
  const replacing = w.requests.request(SITE, { method: 'eth_sendTransaction', params: [{ to, gas: '0x5208', maxFeePerGas: '0xb2d05e00', maxPriorityFeePerGas: '0x3b9aca00', nonce: '0x7' }] });
  await until(() => w.requests.getState().requests.length === 1);
  expect(w.requests.getState().requests[0]).toMatchObject({ fee: String(21_000n * 3_000_000_000n) });
  await w.requests.approve(w.requests.getState().requests[0]!.id);
  const later = (await chain.getTransaction((await replacing) as string))!;
  expect([later.nonce, later.gasLimit, later.maxFeePerGas, later.maxPriorityFeePerGas]).toEqual([7, 21_000n, 3_000_000_000n, 1_000_000_000n]);
  // The wallet's nonce after a site's own one ahead: the next free one (1), not 8.
  const next = w.requests.request(SITE, { method: 'eth_sendTransaction', params: [{ to, value: '0x1' }] });
  await until(() => w.requests.getState().requests.length === 1);
  await w.requests.approve(w.requests.getState().requests[0]!.id);
  expect((await chain.getTransaction((await next) as string))!.nonce).toBe(1);

  // A transaction that reverts in the estimate: the RPC's error, with its data, and no question.
  const bad = Wallet.createRandom().address;
  await chain.send('anvil_setCode', [bad, REVERTS]);
  // The simulation uses the transaction's own gas: a storage write (PUSH1 1, PUSH1 0, SSTORE) needs more than 25,000.
  const writer = Wallet.createRandom().address;
  await chain.send('anvil_setCode', [writer, '0x6001600055']);
  const starved = w.requests.request(SITE, { method: 'eth_sendTransaction', params: [{ to: writer, data: '0x01', gas: '0x61a8' }] });
  await until(() => w.requests.getState().requests.length === 1);
  await until(() => (w.requests.getState().requests[0] as { preview: { status: string } }).preview.status === 'done');
  expect((w.requests.getState().requests[0] as { preview: unknown }).preview).toMatchObject({ simulated: true, ok: false });
  w.requests.reject(w.requests.getState().requests[0]!.id);
  await starved.catch(() => {});

  // And its own fees: a contract that reverts when GASPRICE is not 0 (GASPRICE, ISZERO, JUMPI to STOP, else REVERT)
  // passes the estimate, which runs at no price, and the preview says that it would fail.
  const priceful = Wallet.createRandom().address;
  await chain.send('anvil_setCode', [priceful, '0x3a15600a5760006000fd5b00']);
  const priced = w.requests.request(SITE, { method: 'eth_sendTransaction', params: [{ to: priceful, data: '0x01' }] });
  await until(() => w.requests.getState().requests.length === 1);
  await until(() => (w.requests.getState().requests[0] as { preview: { status: string } }).preview.status === 'done');
  expect((w.requests.getState().requests[0] as { preview: unknown }).preview).toMatchObject({ simulated: true, ok: false });
  w.requests.reject(w.requests.getState().requests[0]!.id);
  await priced.catch(() => {});

  // Two calls, the second of which fails: the first one's change stays, and the failure is named.
  const two = await previewCalls(ANVIL_NET, site.address, [{ to, value: 10n ** 16n }, { to: bad, data: '0x01', gasLimit: 100_000n }]);
  expect(two).toMatchObject({ simulated: true, ok: false, changes: [{ text: '−0.01 ETH', in: false }], warnings: [{ text: expect.stringMatching(/^Call 2 would fail/), danger: true }] });
  // An approve on a contract with no decimals: an NFT's approval, by its ID.
  const approveNft = new Interface(['function approve(address,uint256)']).encodeFunctionData('approve', [to, 42n]);
  const nft = await previewCalls(ANVIL_NET, site.address, [{ to: bad, data: approveNft }]);
  expect(nft.calls[0]).toBe(`Allow ${to.slice(0, 6)}…${to.slice(-4)} to move token (unverified ${bad.slice(0, 6)}…${bad.slice(-4)}) #42`);

  // With its own gas, there is no estimate: the question shows, and its preview says that it would fail.
  const failing = w.requests.request(SITE, { method: 'eth_sendTransaction', params: [{ to: bad, gas: '0x30000' }] });
  await until(() => w.requests.getState().requests.length === 1);
  await until(() => (w.requests.getState().requests[0] as { preview: { status: string } }).preview.status === 'done');
  expect((w.requests.getState().requests[0] as { preview: unknown }).preview).toMatchObject({ simulated: true, ok: false, warnings: [{ danger: true }] });
  w.requests.reject(w.requests.getState().requests[0]!.id);
  await failing.catch(() => {});
  const estimate = (await w.requests.request(SITE, { method: 'eth_sendTransaction', params: [{ to: bad }] }).catch((e: ProviderError) => e)) as ProviderError;
  expect([estimate.code, estimate.data]).toEqual([3, '0xdeadbeef']);
  expect(w.requests.getState().requests).toEqual([]);
  // A read's revert, the same way; and another RPC error keeps its code.
  const call = await w.requests.request(SITE, { method: 'eth_call', params: [{ to: bad }, 'latest'] }).catch((e: ProviderError) => e);
  expect([(call as ProviderError).code, (call as ProviderError).data]).toEqual([3, '0xdeadbeef']);
  const odd = (await w.requests.request(SITE, { method: 'eth_getBalance', params: ['not an address', 'latest'] }).catch((e: ProviderError) => e)) as ProviderError;
  expect(odd.code).not.toBe(-32603);
  expect(typeof odd.code).toBe('number');
});

it("site requests: a site's calls (EIP-5792) in one transaction through its address's EIP-7702 account, and their status", async () => {
  const w = await setup();
  const site = await w.sites.connect(SITE, { verification: 'BROWSER' });
  await chain.send('anvil_setBalance', [site.address, `0x${parseEther('1').toString(16)}`]);
  const a = Wallet.createRandom().address;
  const b = Wallet.createRandom().address;
  const body = (calls: unknown[], extra: Record<string, unknown> = {}) => ({ version: '2.0.0', chainId: '0x7a69', from: site.address, atomicRequired: true, calls, ...extra });
  // 0.01 and 0.02 ETH.
  const two = [{ to: a, value: '0x2386f26fc10000' }, { to: b, value: '0x470de4df820000' }];
  const ask = (params: unknown[], url = SITE) => refused(w.requests.request(url, { method: 'wallet_sendCalls', params }));
  // Refused with no question: another version, another network, a capability that is not optional
  // (on the request or a call), too many calls, none, a new contract, a call to the address itself,
  // another sender, a site that is not connected.
  expect((await ask([body(two, { version: '1.0' })]))?.code).toBe(-32602);
  expect((await ask([body(two, { chainId: '0x9' })]))?.code).toBe(5710);
  expect((await ask([body(two, { capabilities: { paymasterService: { url: 'https://pay.example' } } })]))?.code).toBe(5700);
  expect((await ask([body([{ to: a, capabilities: { auxiliaryFunds: {} } }])]))?.code).toBe(5700);
  expect((await ask([body(Array.from({ length: 21 }, () => ({ to: a })))]))?.code).toBe(5740);
  expect((await ask([body([])]))?.code).toBe(-32602);
  expect((await ask([body([{ data: '0x00' }])]))?.code).toBe(-32602);
  expect((await ask([body([{ to: site.address, data: '0x' }])]))?.code).toBe(-32602);
  expect((await ask([body(two, { from: a })]))?.code).toBe(-32602);
  expect((await ask([body(two)], 'https://other.example'))?.code).toBe(4100);
  expect(w.requests.getState().requests).toEqual([]);
  // Two payments in one transaction (an optional capability is left out): the question, its preview, the user's yes.
  const sending = w.requests.request(SITE, { method: 'wallet_sendCalls', params: [body(two, { capabilities: { extra: { optional: true } } })] });
  await until(() => w.requests.getState().requests.length === 1);
  const shown = w.requests.getState().requests[0]!;
  expect(shown).toMatchObject({ kind: 'calls', chainId: 31337, address: site.address, delegates: true, calls: [{ to: a.toLowerCase(), value: '10000000000000000', data: '0x' }, { to: b.toLowerCase(), value: '20000000000000000', data: '0x' }] });
  await until(() => (w.requests.getState().requests[0] as { preview: TxPreview }).preview.status === 'done');
  await w.requests.approve(shown.id);
  const { id } = (await sending) as { id: string };
  expect(id).toMatch(/^0x[0-9a-f]{64}$/);
  type Status = { status: number; receipts: Array<{ transactionHash: string; status: string }> };
  const readStatus = async () => (await w.requests.request(SITE, { method: 'wallet_getCallsStatus', params: [id] })) as Status;
  let status = await readStatus();
  for (let i = 0; i < 100 && status.status === 100; i++) (await Bun.sleep(20), (status = await readStatus()));
  expect(status).toMatchObject({ version: '2.0.0', id, chainId: '0x7a69', atomic: true, status: 200, receipts: [{ status: '0x1' }] });
  const hash = status.receipts[0]!.transactionHash;
  const tx = (await chain.getTransaction(hash))!;
  expect(tx.type).toBe(4);
  expect(tx.to!.toLowerCase()).toBe(site.address);
  expect(await chain.getBalance(a)).toBe(parseEther('0.01'));
  expect(await chain.getBalance(b)).toBe(parseEther('0.02'));
  expect(delegationOf(await chain.getCode(site.address))).toBe('ours');
  // In the history as the site's.
  await until(() => w.send.getState().transactions.some((t) => t.hash === hash && t.status === 'confirmed'));
  expect(w.send.getState().transactions.find((t) => t.hash === hash)).toMatchObject({ kind: 'site', account: site.address, amount: '30000000000000000' });
  // Another site does not see them; an unknown ID is 5730; a taken ID is 5720.
  expect((await refused(w.requests.request('https://other.example', { method: 'wallet_getCallsStatus', params: [id] })))?.code).toBe(5730);
  expect((await refused(w.requests.request(SITE, { method: 'wallet_getCallsStatus', params: ['0x01'] })))?.code).toBe(5730);
  expect((await ask([body(two, { id })]))?.code).toBe(5720);
  // The next calls, with the site's own ID: the address delegates already. The user's no: 4001.
  const again = w.requests.request(SITE, { method: 'wallet_sendCalls', params: [body([{ to: a, value: '0x1' }], { id: 'mine-1' })] });
  await until(() => w.requests.getState().requests.length === 1);
  expect(w.requests.getState().requests[0]).toMatchObject({ kind: 'calls', delegates: false });
  await w.requests.approve(w.requests.getState().requests[0]!.id);
  expect(await again).toEqual({ id: 'mine-1' });
  // A question with no delegation, then the delegation cleared (other software): the approval does
  // not set it again with no warning. Nothing is sent.
  const cleared = w.requests.request(SITE, { method: 'wallet_sendCalls', params: [body([{ to: a, value: '0x1' }])] });
  await until(() => w.requests.getState().requests.length === 1);
  expect(w.requests.getState().requests[0]).toMatchObject({ kind: 'calls', delegates: false });
  await chain.send('anvil_setCode', [site.address, '0x']);
  const before = await chain.getTransactionCount(site.address);
  await w.requests.approve(w.requests.getState().requests[0]!.id);
  expect((await refused(cleared))?.code).toBe(5760);
  expect(await chain.getTransactionCount(site.address)).toBe(before);
  expect(await chain.getCode(site.address)).toBe('0x');
  // Each site has its own IDs: another one may use 'mine-1', and does not see this site's.
  const other = await w.sites.connect('https://other.example', { verification: 'BROWSER' });
  await chain.send('anvil_setBalance', [other.address, `0x${parseEther('1').toString(16)}`]);
  const theirs = w.requests.request('https://other.example', { method: 'wallet_sendCalls', params: [{ ...body([{ to: a, value: '0x1' }], { id: 'mine-1' }), from: other.address }] });
  await until(() => w.requests.getState().requests.length === 1);
  expect(w.requests.getState().requests[0]).toMatchObject({ kind: 'calls', origin: 'other.example' });
  w.requests.reject(w.requests.getState().requests[0]!.id);
  expect((await refused(theirs))?.code).toBe(4001);
  expect((await refused(w.requests.request('https://other.example', { method: 'wallet_getCallsStatus', params: ['mine-1'] })))?.code).toBe(5730);
  const no = w.requests.request(SITE, { method: 'wallet_sendCalls', params: [body([{ to: a, value: '0x1' }])] });
  await until(() => w.requests.getState().requests.length === 1);
  w.requests.reject(w.requests.getState().requests[0]!.id);
  expect((await refused(no))?.code).toBe(4001);
  // A call that reverts: no question, and the RPC's own error.
  const bad = Wallet.createRandom().address;
  await chain.send('anvil_setCode', [bad, REVERTS]);
  expect((await ask([body([{ to: a, value: '0x1' }, { to: bad }])]))?.code).toBe(3);
  expect(await chain.getBalance(a)).toBe(parseEther('0.01') + 1n);
  // Another delegation at the address: no batch (5760).
  await chain.send('anvil_setCode', [site.address, `0xef0100${Wallet.createRandom().address.slice(2)}`]);
  expect((await ask([body(two)]))?.code).toBe(5760);
  // After a lock and an unlock, the calls are not known (for the unlock only).
  w.requests.close();
  await w.requests.open(w.db, w.words);
  expect((await refused(w.requests.request(SITE, { method: 'wallet_getCallsStatus', params: [id] })))?.code).toBe(5730);
});

it('site requests: a lock stops an approval that has not sent, and a site keeps its network', async () => {
  const w = await setup();
  const site = await w.sites.connect(SITE, { verification: 'BROWSER' });
  await chain.send('anvil_setBalance', [site.address, `0x${parseEther('1').toString(16)}`]);
  const to = Wallet.createRandom().address;
  const sending = w.requests.request(SITE, { method: 'eth_sendTransaction', params: [{ to, value: '0x1' }] });
  await until(() => w.requests.getState().requests.length === 1);
  const approving = w.requests.approve(w.requests.getState().requests[0]!.id);
  w.requests.close();
  // The host gets the error that the site got, to tell the user.
  expect(await approving).toMatchObject({ code: 4100, message: 'Ender locked.' });
  expect(await refused(sending)).toEqual({ code: 4100, message: 'Ender locked.' });
  expect(await chain.getTransactionCount(site.address)).toBe(0);
  expect(w.send.getState().transactions).toEqual([]);

  // A lock while a signature is made: the site does not get it.
  await w.requests.open(w.db, w.words);
  const typed = { types: { Mail: [{ name: 'contents', type: 'string' }] }, primaryType: 'Mail', domain: { name: 'Example' }, message: { contents: 'Hi' } };
  const signing = w.requests.request(SITE, { method: 'eth_signTypedData_v4', params: [site.address, JSON.stringify(typed)] });
  await until(() => w.requests.getState().requests.length === 1);
  const approved = w.requests.approve(w.requests.getState().requests[0]!.id);
  w.requests.close();
  await approved;
  expect(await refused(signing)).toEqual({ code: 4100, message: 'Ender locked.' });

  // A lock and a new unlock while a transaction is priced: it does not wait in the new unlock.
  await w.requests.open(w.db, w.words);
  const priced = w.requests.request(SITE, { method: 'eth_sendTransaction', params: [{ to, value: '0x1' }] });
  w.requests.close();
  await w.requests.open(w.db, w.words);
  expect(await refused(priced)).toEqual({ code: 4100, message: 'Ender locked.' });
  expect(w.requests.getState().requests).toEqual([]);

  // Two approvals at once: one nonce each, and both are mined.
  const both = [1, 2].map((v) => w.requests.request(SITE, { method: 'eth_sendTransaction', params: [{ to, value: `0x${v}` }] }));
  await until(() => w.requests.getState().requests.length === 2);
  await Promise.all(w.requests.getState().requests.map((r) => w.requests.approve(r.id)));
  const hashes = (await Promise.all(both)) as string[];
  const nonces = await Promise.all(hashes.map(async (h) => (await chain.getTransaction(h))!.nonce));
  expect(nonces.sort()).toEqual([0, 1]);
  expect(await chain.getBalance(to)).toBe(3n);

  // The site's network is the active one when it first asks, and stays when the active one changes.
  await w.requests.open(w.db, w.words);
  expect(await w.requests.request(SITE, { method: 'eth_chainId' })).toBe('0x7a69');
  w.setActive(OTHER);
  expect(await w.requests.request(SITE, { method: 'eth_chainId' })).toBe('0x7a69');
  expect(await w.requests.request('https://new.example', { method: 'eth_chainId' })).toBe('0x9');
});

it('site requests: refusals, a network switch, and a lock', async () => {
  const w = await setup();
  const site = await w.sites.connect(SITE, { verification: 'BROWSER' });
  // EIP-5792: atomic batches `ready` on the built-in networks, not on the site's own (31337), the
  // same for every user: not the user's other network (0x9). Another address or no site: 4100.
  const none = { atomic: { status: 'unsupported' } };
  const ready = { atomic: { status: 'ready' } };
  expect(await w.requests.request(SITE, { method: 'wallet_getCapabilities', params: [site.address] })).toEqual({ '0x1': ready, '0xa4b1': ready, '0x89': ready, '0x38': ready, '0xaa36a7': ready, '0x7a69': none });
  expect(await w.requests.request(SITE, { method: 'wallet_getCapabilities', params: [site.address, ['0x7A69', '0x1', '0x9', '0x7a69']] })).toEqual({ '0x7a69': none, '0x1': ready });
  // A chain ID that is not hex with 0x and no leading zero: -32602.
  for (const bad of ['junk', '1', '0x01', '0x', 1]) expect((await refused(w.requests.request(SITE, { method: 'wallet_getCapabilities', params: [site.address, [bad]] })))?.code).toBe(-32602);
  expect((await refused(w.requests.request(SITE, { method: 'wallet_getCapabilities', params: [Wallet.createRandom().address] })))?.code).toBe(4100);
  expect((await refused(w.requests.request(SITE, { method: 'wallet_getCapabilities', params: ['0x12'] })))?.code).toBe(-32602);
  expect((await refused(w.requests.request(SITE, { method: 'wallet_getCapabilities', params: [site.address, '0x1'] })))?.code).toBe(-32602);
  expect((await refused(w.requests.request('https://other.example', { method: 'wallet_getCapabilities', params: [site.address] })))?.code).toBe(4100);

  // Never: a blind digest, an account delegation, a transaction from another address or network, an unknown method.
  expect((await refused(w.requests.request(SITE, { method: 'eth_sign', params: [site.address, '0x00'] })))?.code).toBe(4200);
  expect((await refused(w.requests.request(SITE, { method: 'eth_sendTransaction', params: [{ to: site.address, authorizationList: [] }] })))?.code).toBe(4001);
  expect((await refused(w.requests.request(SITE, { method: 'eth_sendTransaction', params: [{ from: Wallet.createRandom().address, to: site.address }] })))?.code).toBe(-32602);
  expect((await refused(w.requests.request(SITE, { method: 'eth_sendTransaction', params: [{ to: site.address, chainId: '0x1' }] })))?.code).toBe(-32602);
  // Bad fields: -32602, not an exception of the parser.
  for (const bad of [{ to: site.address, value: 'lots' }, { to: site.address, value: '-1' }, { to: 'nowhere' }, { to: site.address, data: 'hi' }, { to: site.address, gas: 1.5 }])
    expect((await refused(w.requests.request(SITE, { method: 'eth_sendTransaction', params: [bad] })))?.code).toBe(-32602);
  expect((await refused(w.requests.request(SITE, { method: 'eth_signTypedData_v4', params: [site.address, '{'] })))?.code).toBe(-32602);
  expect((await refused(w.requests.request(SITE, { method: 'wallet_fooBar' })))?.code).toBe(4200);
  expect((await refused(w.requests.request('not a url', { method: 'eth_chainId' })))?.code).toBe(-32602);
  expect(w.requests.getState().requests).toEqual([]);

  // A switch to a network in the list: no question. Another: 4902.
  expect(await w.requests.request(SITE, { method: 'wallet_switchEthereumChain', params: [{ chainId: '0x9' }] })).toBeNull();
  expect(await w.requests.request(SITE, { method: 'eth_chainId' })).toBe('0x9');
  expect(w.requests.chainOf(SITE)).toBe(9);
  expect((await refused(w.requests.request(SITE, { method: 'wallet_switchEthereumChain', params: [{ chainId: '0x1' }] })))?.code).toBe(4902);
  // Another site stays on the active network.
  expect(await w.requests.request('https://b.example', { method: 'eth_chainId' })).toBe('0x7a69');

  // The request's end (WalletConnect's expiry): the waiting question goes, and the request fails.
  const ending = new AbortController();
  const expiring = w.requests.request(SITE, { method: 'personal_sign', params: ['0x00', site.address] }, { signal: ending.signal });
  await until(() => w.requests.getState().requests.length === 1);
  ending.abort();
  expect(await refused(expiring)).toEqual({ code: -32603, message: 'The request expired.' });
  expect(w.requests.getState().requests).toEqual([]);
  // Already ended: no question.
  expect(await refused(w.requests.request(SITE, { method: 'personal_sign', params: ['0x00', site.address] }, { signal: ending.signal }))).toEqual({ code: -32603, message: 'The request expired.' });
  expect(w.requests.getState().requests).toEqual([]);

  // A lock ends every waiting request, and a locked wallet asks for an unlock.
  const waiting = w.requests.request(SITE, { method: 'personal_sign', params: ['0x00', site.address] });
  await until(() => w.requests.getState().requests.length === 1);
  w.requests.close();
  expect(await refused(waiting)).toEqual({ code: 4100, message: 'Ender locked.' });
  expect(w.requests.getState()).toEqual({ phase: 'locked', requests: [], sending: 0 });
  expect((await refused(w.requests.request('https://c.example', { method: 'eth_requestAccounts' })))?.code).toBe(4100);
  expect(await w.requests.request(SITE, { method: 'eth_accounts' })).toEqual([]);
});

it("site requests: an RPC whose pending count is late does not give a nonce that a broadcast took", async () => {
  // A proxy whose pending count is `count` (0: it counts no transaction at all); every other call goes to anvil.
  let count = '0x0';
  const late = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const call = (await req.json()) as { id: number; method: string };
      if (call.method === 'eth_getTransactionCount') return Response.json({ jsonrpc: '2.0', id: call.id, result: count });
      return fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(call) });
    },
  });
  try {
    const w = await setup([{ ...ANVIL_NET, key: 'late', rpcUrls: [`http://127.0.0.1:${late.port}`] }]);
    const site = await w.sites.connect(SITE, { verification: 'BROWSER' });
    await chain.send('anvil_setBalance', [site.address, `0x${parseEther('1').toString(16)}`]);
    const to = Wallet.createRandom().address;
    const sendOne = async (tx: Record<string, unknown>) => {
      const sending = w.requests.request(SITE, { method: 'eth_sendTransaction', params: [{ to, ...tx }] });
      await until(() => w.requests.getState().requests.length === 1);
      await w.requests.approve(w.requests.getState().requests[0]!.id);
      return (await chain.getTransaction((await sending) as string))!.nonce;
    };
    // The site's own nonce 0, then two automatic ones: 1 and 2, though the RPC says 0 each time.
    expect(await sendOne({ value: '0x1', nonce: '0x0' })).toBe(0);
    expect(await sendOne({ value: '0x2' })).toBe(1);
    expect(await sendOne({ value: '0x3' })).toBe(2);
    // Across a lock and an unlock too.
    w.requests.close();
    await w.requests.open(w.db, w.words);
    expect(await sendOne({ value: '0x4' })).toBe(3);
    // A count that goes up, then down again (another RPC's view): no nonce is taken twice.
    count = '0x4';
    expect(await sendOne({ value: '0x5' })).toBe(4);
    count = '0x0';
    expect(await sendOne({ value: '0x6' })).toBe(5);
    expect(await chain.getBalance(to)).toBe(21n);
    // A batch takes two nonces, 6 and its authorization's 7: the next transaction is 8, though the RPC says 0.
    const calls = w.requests.request(SITE, { method: 'wallet_sendCalls', params: [{ version: '2.0.0', chainId: '0x7a69', from: site.address, atomicRequired: true, calls: [{ to, value: '0x1' }] }] });
    await until(() => w.requests.getState().requests.length === 1);
    await w.requests.approve(w.requests.getState().requests[0]!.id);
    await calls;
    expect(await chain.getTransactionCount(site.address)).toBe(8);
    expect(await sendOne({ value: '0x7' })).toBe(8);
    expect(await chain.getBalance(to)).toBe(29n);
  } finally {
    late.stop(true);
  }
});

it("site requests: an approval of calls that fails after a lock does not remove the next unlock's calls of the same ID", async () => {
  // A proxy that holds the first broadcast until `release`, then refuses it.
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let held = false;
  const proxy = Bun.serve({
    port: 0,
    fetch: async (req) => {
      // A batch too (ethers sends up to 3 calls in one).
      type Call = { id: number; method: string };
      const body = (await req.json()) as Call | Call[];
      const one = async (call: Call): Promise<unknown> => {
        const forward = async () => (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(call) })).json();
        if (call.method === 'eth_sendRawTransaction' && !held) {
          held = true;
          await gate;
          return { jsonrpc: '2.0', id: call.id, error: { code: -32000, message: 'transaction underpriced' } };
        }
        return forward();
      };
      return Response.json(Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body));
    },
  });
  try {
    const w = await setup([{ ...ANVIL_NET, key: 'gated', rpcUrls: [`http://127.0.0.1:${proxy.port}`] }]);
    const site = await w.sites.connect(SITE, { verification: 'BROWSER' });
    await chain.send('anvil_setBalance', [site.address, `0x${parseEther('1').toString(16)}`]);
    const to = Wallet.createRandom().address;
    const calls = () => w.requests.request(SITE, { method: 'wallet_sendCalls', params: [{ version: '2.0.0', chainId: '0x7a69', from: site.address, atomicRequired: true, id: 'same', calls: [{ to, value: '0x1' }] }] });
    const old = calls();
    await until(() => w.requests.getState().requests.length === 1);
    const approving = w.requests.approve(w.requests.getState().requests[0]!.id);
    await until(() => held);
    // A lock and an unlock while the old one waits on its broadcast; the same ID in the new unlock.
    w.requests.close();
    await w.requests.open(w.db, w.words);
    const fresh = calls();
    await until(() => w.requests.getState().requests.length === 1);
    await w.requests.approve(w.requests.getState().requests[0]!.id);
    expect(await fresh).toEqual({ id: 'same' });
    // The old one fails now: the new unlock still knows its own calls.
    release();
    await approving;
    const failed = await refused(old);
    expect(failed?.code).toBe(-32603);
    expect(failed?.message).toContain('underpriced');
    // The new one took the nonce 2, as the old one (0, its authorization 1) was still on its way: it waits in anvil's pool.
    expect(await chain.getTransactionCount(site.address)).toBe(0);
    expect(await chain.getBalance(to)).toBe(0n);
    const status = (await w.requests.request(SITE, { method: 'wallet_getCallsStatus', params: ['same'] })) as { status: number };
    expect(status.status).toBe(100);
  } finally {
    release();
    proxy.stop(true);
  }
}, 60_000);

it('preview: every run on one block, reads that change nothing, and an NFT that leaves or burns', async () => {
  const deployer = new Wallet('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', chain);
  const holder = new Wallet('0x59c6995e998f97a5a0044966f0945389dc9c86dae88c7a7d8f2b0d6c06ad04e9', chain);
  await chain.send('anvil_setBalance', [holder.address, `0x${parseEther('1').toString(16)}`]);
  const other = Wallet.createRandom().address;
  const erc20 = new Interface(['function transfer(address,uint256)']);
  // Not at the deployer's first address (public.test.ts lists a token there).
  await (await deployer.sendTransaction({ to: deployer.address })).wait();
  const token = (await (await deployer.sendTransaction({ data: TOKEN_CODE })).wait())!.contractAddress!;
  await (await deployer.sendTransaction({ to: token, data: erc20.encodeFunctionData('transfer', [holder.address, 500_000_000n]) })).wait();
  // A proxy that mines a block before each simulation after the first (one at a time): 100 TST to the sender from another holder.
  const credit = async () => void (await (await holder.sendTransaction({ to: token, data: erc20.encodeFunctionData('transfer', [deployer.address, 100_000_000n]) })).wait());
  let sims = 0;
  let queue: Promise<unknown> = Promise.resolve();
  const proxy = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const body = await req.text();
      const forward = async () => (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).text();
      if ((JSON.parse(body) as { method: string }).method !== 'eth_simulateV1') return new Response(await forward(), { headers: { 'content-type': 'application/json' } });
      const turn = queue.then(async () => {
        if (sims++ > 0) await credit();
        return forward();
      });
      queue = turn.catch(() => {});
      return new Response(await turn, { headers: { 'content-type': 'application/json' } });
    },
  });
  try {
    const net = { ...ANVIL_NET, key: 'mining', rpcUrls: [`http://127.0.0.1:${proxy.port}`] };
    const tag = `TST (unverified ${token.slice(0, 6)}…${token.slice(-4)})`;
    // The blocks that come between the runs are in none of them: −1, not +99.
    const debit = await previewCalls(net, deployer.address, [{ to: token, data: erc20.encodeFunctionData('transfer', [other, 1_000_000n]) }]);
    expect(sims).toBeGreaterThan(1);
    expect(debit).toMatchObject({ simulated: true, ok: true, changes: [{ text: `−1 ${tag}`, in: false }], warnings: [] });
  } finally {
    proxy.stop(true);
  }

  const nft = (await (await deployer.sendTransaction({ data: NFT_CODE + AbiCoder.defaultAbiCoder().encode(['address'], [deployer.address]).slice(2) })).wait())!.contractAddress!;
  const nfts = new Interface(['function transferFrom(address,address,uint256)', 'function burn(uint256)', 'function approve(address,uint256)']);
  const tag = `token (unverified ${nft.slice(0, 6)}…${nft.slice(-4)})`;
  const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
  // Its balanceOf gives #7 back to the sender if it runs as a call: as a read, it changes nothing.
  const moved = await previewCalls(ANVIL_NET, deployer.address, [{ to: nft, data: nfts.encodeFunctionData('transferFrom', [deployer.address, other, 7n]) }]);
  expect(moved).toMatchObject({ simulated: true, ok: true, calls: [`Move ${tag} #7 from ${short(deployer.address)} to ${short(other)}`], changes: [{ text: `−${tag} #7`, in: false }], warnings: [] });
  // A burn: ownerOf reverts after it, and the sender had it before.
  const burned = await previewCalls(ANVIL_NET, deployer.address, [{ to: nft, data: nfts.encodeFunctionData('burn', [7n]) }]);
  expect(burned).toMatchObject({ simulated: true, ok: true, changes: [{ text: `−${tag} #7`, in: false }], warnings: [] });
  // An approval of one NFT: its event, as a danger.
  const approved = await previewCalls(ANVIL_NET, deployer.address, [{ to: nft, data: nfts.encodeFunctionData('approve', [other, 7n]) }]);
  expect(approved).toMatchObject({ simulated: true, ok: true, changes: [], warnings: [{ text: `${short(other)} can move ${tag} #7`, danger: true }] });
  // Nothing was sent: #7 is still the deployer's.
  expect((await chain.call({ to: nft, data: new Interface(['function ownerOf(uint256)']).encodeFunctionData('ownerOf', [7n]) })).slice(26)).toBe(deployer.address.slice(2).toLowerCase());
});

it('preview: a probe address of its own for each preview, empty on the chain, and a replay that differs is refused', async () => {
  const deployer = new Wallet('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', chain);
  const other = Wallet.createRandom().address;
  // A proxy that records the probe (the override's address and the code check), and can change the second simulation's answer.
  const probes: string[] = [];
  const checked: unknown[][] = [];
  let tamper = false;
  let sims = 0;
  const proxy = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const call = (await req.json()) as { method: string; params: unknown[] };
      if (call.method === 'eth_getCode') checked.push(call.params);
      if (call.method === 'eth_simulateV1') {
        sims++;
        const overrides = (call.params[0] as { blockStateCalls: { stateOverrides?: Record<string, unknown> }[] }).blockStateCalls[0]!.stateOverrides;
        if (overrides) probes.push(...Object.keys(overrides));
      }
      const res = (await (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(call) })).json()) as { result?: { calls: { logs?: unknown[] }[] }[] };
      // The replay's calls without their logs: not what the first run did.
      if (tamper && call.method === 'eth_simulateV1' && sims % 2 === 0) for (const c of res.result?.[0]?.calls ?? []) c.logs = [];
      return Response.json(res);
    },
  });
  try {
    const net = { ...ANVIL_NET, key: 'probe', rpcUrls: [`http://127.0.0.1:${proxy.port}`] };
    const send = [{ to: other, value: 10n ** 16n }];
    const one = await previewCalls(net, deployer.address, send);
    const two = await previewCalls(net, deployer.address, send);
    expect([one.changes, two.changes]).toEqual([[{ text: '−0.01 ETH', in: false }], [{ text: '−0.01 ETH', in: false }]]);
    // Two random probes, each checked for code at the block of its preview.
    expect(probes.length).toBe(2);
    expect(probes[0]).not.toBe(probes[1]);
    expect(checked.map((p) => p[0])).toEqual(probes);
    expect(checked.every((p) => /^0x[0-9a-f]+$/.test(String(p[1])))).toBe(true);
    // A replay whose calls do not do what the first run did: no claim.
    tamper = true;
    const refused = await previewCalls(net, deployer.address, send);
    expect(refused).toMatchObject({ simulated: false, ok: null, changes: [], warnings: [{ text: 'Could not simulate: the simulations do not agree', danger: false }] });
  } finally {
    proxy.stop(true);
  }
});

it('site requests: the approval of a transaction that the network refuses gives its error to the host too', async () => {
  const w = await setup();
  const site = await w.sites.connect(SITE, { verification: 'BROWSER' });
  await chain.send('anvil_setBalance', [site.address, `0x${parseEther('1').toString(16)}`]);
  const sending = w.requests.request(SITE, { method: 'eth_sendTransaction', params: [{ to: Wallet.createRandom().address, value: '0x1' }] });
  await until(() => w.requests.getState().requests.length === 1);
  // The address loses its funds while the question waits: the network refuses the broadcast.
  await chain.send('anvil_setBalance', [site.address, '0x0']);
  const error = await w.requests.approve(w.requests.getState().requests[0]!.id);
  const got = await refused(sending);
  expect(error).toBeInstanceOf(ProviderError);
  expect({ code: error!.code, message: error!.message }).toEqual(got!);
  expect(await chain.getTransactionCount(site.address)).toBe(0);
  // A yes that the site gets: null.
  const signing = w.requests.request(SITE, { method: 'personal_sign', params: ['0x68656c6c6f', site.address] });
  await until(() => w.requests.getState().requests.length === 1);
  expect(await w.requests.approve(w.requests.getState().requests[0]!.id)).toBeNull();
  await signing;
});

it('site requests: with two RPCs, one refusal does not hide what the other accepts, and no answer is not a refusal', async () => {
  type Call = { id: number; method: string };
  /** An RPC that passes everything on, but for a broadcast that `hook` answers. */
  const rpc = (hook: (b: Call) => Promise<Response | null>) =>
    Bun.serve({
      port: 0,
      fetch: async (req) => {
        // The priced calls can come in a batch; a broadcast is alone.
        const body = (await req.json()) as Call | Call[];
        const own = !Array.isArray(body) && body.method === 'eth_sendRawTransaction' ? await hook(body) : null;
        return own ?? Response.json(await (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json());
      },
    });
  const refuses = rpc(async (b) => Response.json({ jsonrpc: '2.0', id: b.id, error: { code: -32000, message: 'insufficient funds for gas * price + value' } }));
  const slow = rpc(async () => (await Bun.sleep(300), null));
  const silent = rpc(async () => new Response('', { status: 502 }));
  const url = (s: { port?: number }) => `http://127.0.0.1:${s.port}`;
  /** A site's payment of 1 wei, approved, on a network with these RPCs: what the host and the site got, and the history. */
  const pay = async (rpcUrls: string[]) => {
    const w = await setup([{ ...ANVIL_NET, rpcUrls }]);
    const site = await w.sites.connect(SITE, { verification: 'BROWSER' });
    await chain.send('anvil_setBalance', [site.address, `0x${parseEther('1').toString(16)}`]);
    const to = Wallet.createRandom().address;
    const sending = w.requests.request(SITE, { method: 'eth_sendTransaction', params: [{ to, value: '0x1' }] }).then(
      (hash) => ({ hash: hash as string }),
      (e: ProviderError) => ({ error: e.message }),
    );
    await until(() => w.requests.getState().requests.length === 1);
    const error = await w.requests.approve(w.requests.getState().requests[0]!.id);
    return { error, got: await sending, history: w.send.getState().transactions.map((t) => t.hash), paid: await chain.getBalance(to) };
  };
  try {
    const accepted = await pay([url(refuses), url(slow)]);
    expect(accepted).toMatchObject({ error: null, got: { hash: expect.any(String) }, paid: 1n });
    expect(accepted.history).toEqual([(accepted.got as { hash: string }).hash]);
    // One refuses and one does not answer: it can still arrive, so the site gets its hash, and the history has it.
    const unknown = await pay([url(refuses), url(silent)]);
    expect(unknown).toMatchObject({ error: null, got: { hash: expect.any(String) }, paid: 0n });
    expect(unknown.history).toEqual([(unknown.got as { hash: string }).hash]);
    // Both refuse: an error, and no history.
    const none = await pay([url(refuses), url(refuses)]);
    expect(none).toMatchObject({ error: expect.any(ProviderError), got: { error: expect.stringContaining('insufficient funds') }, history: [], paid: 0n });
  } finally {
    for (const s of [refuses, slow, silent]) s.stop(true);
  }
});

it('site requests: a broadcast that an RPC lost takes no nonce, and the status of its calls ends', async () => {
  // Answers the first two broadcasts with no hash and with another one, and passes neither on.
  const answers: unknown[] = [null, `0x${'0'.repeat(64)}`];
  const proxy = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const body = (await req.json()) as { id: number; method: string };
      if (body.method === 'eth_sendRawTransaction' && answers.length) return Response.json({ jsonrpc: '2.0', id: body.id, result: answers.shift() });
      return Response.json(await (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json());
    },
  });
  try {
    const w = await setup([{ ...ANVIL_NET, rpcUrls: [`http://127.0.0.1:${proxy.port}`] }], 500);
    const site = await w.sites.connect(SITE, { verification: 'BROWSER' });
    await chain.send('anvil_setBalance', [site.address, `0x${parseEther('1').toString(16)}`]);
    const to = Wallet.createRandom().address;
    const approved = async (method: string, param: unknown) => {
      const sending = w.requests.request(SITE, { method, params: [param] });
      await until(() => w.requests.getState().requests.length === 1);
      expect(await w.requests.approve(w.requests.getState().requests[0]!.id)).toBeNull();
      return sending;
    };
    const { id } = (await approved('wallet_sendCalls', { version: '2.0.0', chainId: '0x7a69', from: site.address, atomicRequired: true, calls: [{ to, value: '0x1' }] })) as { id: string };
    const status = async () => ((await w.requests.request(SITE, { method: 'wallet_getCallsStatus', params: [id] })) as { status: number }).status;
    expect(await status()).toBe(100);
    await approved('eth_sendTransaction', { to, value: '0x1' });
    expect(await chain.getBalance(to)).toBe(0n);
    // The nonces are free again: the next payment takes the first one, and is mined.
    await approved('eth_sendTransaction', { to, value: '0x1' });
    for (let i = 0; i < 100 && (await chain.getBalance(to)) === 0n; i++) await Bun.sleep(20);
    expect(await chain.getBalance(to)).toBe(1n);
    for (let i = 0; i < 100 && (await status()) === 100; i++) await Bun.sleep(50);
    expect(await status()).toBe(400);
    // A lost private spend has no hash, as a batch that the user just approved: it says nothing of that batch.
    const lost = await w.send.expect({ chainId: 31337, kind: 'transfer', to, token: null, symbol: 'ETH', decimals: 18, amount: '1' }, { nullifiers: ['0x0a'], commitments: ['0x0b'] }, '0zk', 'sponsor');
    await w.send.settle(lost, 'lost');
    const asks = w.requests.request(SITE, { method: 'wallet_sendCalls', params: [{ version: '2.0.0', id: 'on-its-way', chainId: '0x7a69', from: site.address, atomicRequired: true, calls: [{ to, value: '0x1' }] }] });
    await until(() => w.requests.getState().requests.length === 1);
    const approving = w.requests.approve(w.requests.getState().requests[0]!.id);
    expect(((await w.requests.request(SITE, { method: 'wallet_getCallsStatus', params: ['on-its-way'] })) as { status: number }).status).toBe(100);
    await approving;
    await asks;
  } finally {
    proxy.stop(true);
  }
});

it('site requests: a lock during the broadcast of a transaction leaves it in the history', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let held = 0;
  const proxy = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const body = await req.text();
      if (body.includes('eth_sendRawTransaction')) {
        held += 1;
        await gate;
      }
      return Response.json(await (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).json());
    },
  });
  try {
    const w = await setup([{ ...ANVIL_NET, rpcUrls: [`http://127.0.0.1:${proxy.port}`] }]);
    const site = await w.sites.connect(SITE, { verification: 'BROWSER' });
    await chain.send('anvil_setBalance', [site.address, `0x${parseEther('1').toString(16)}`]);
    const to = Wallet.createRandom().address;
    const sending = w.requests.request(SITE, { method: 'eth_sendTransaction', params: [{ to, value: '0x1' }] });
    await until(() => w.requests.getState().requests.length === 1);
    expect(w.requests.getState().sending).toBe(0);
    const approving = w.requests.approve(w.requests.getState().requests[0]!.id);
    await until(() => held === 1);
    // A host asks before a lock while this is not 0.
    expect(w.requests.getState().sending).toBe(1);
    // The lock waits for the broadcast's end before the session closes the database.
    w.requests.close();
    const closed = w.send.close();
    expect(w.requests.getState().sending).toBe(0);
    await w.requests.open(w.db, w.words);
    release();
    await closed;
    expect(await approving).toBeNull();
    const hash = (await sending) as string;
    expect(w.requests.getState().sending).toBe(0);
    await w.send.open(w.db, w.words);
    expect(w.send.getState().transactions).toMatchObject([{ hash, kind: 'site', to: to.toLowerCase(), account: site.address.toLowerCase(), amount: '1' }]);
    await until(() => w.send.getState().transactions[0]?.status === 'confirmed');
    expect(await chain.getBalance(to)).toBe(1n);
  } finally {
    proxy.stop(true);
  }
});

it('send: the same signed transaction again keeps its row, also when every RPC refuses it', async () => {
  const w = await setup();
  const signer = Wallet.createRandom().connect(chain);
  await chain.send('anvil_setBalance', [signer.address, `0x${parseEther('1').toString(16)}`]);
  const to = Wallet.createRandom().address;
  const signed = await signer.signTransaction({ to, value: 1n, nonce: 0, gasLimit: 21_000n, gasPrice: 10n ** 10n, chainId: 31337 });
  const entry = { chainId: 31337, kind: 'site', to, token: null, symbol: 'ETH', decimals: 18, amount: '1' };
  const { hash } = await w.send.submit(ANVIL_NET, signed, entry, signer.address, 'site');
  await until(() => w.send.getState().transactions[0]?.status === 'confirmed');
  const [row] = w.send.getState().transactions;
  // Its nonce is used: refused, and the history does not lose the payment that went through.
  await expect(w.send.submit(ANVIL_NET, signed, entry, signer.address, 'site')).rejects.toBeDefined();
  expect(w.send.getState().transactions).toEqual([row!]);
  expect(await w.db.all<{ hash: string; status: string; amount: string }>('SELECT t.hash, t.status, a.amount FROM transactions t JOIN transaction_assets a ON a.tx_id = t.id')).toEqual([{ hash, status: 'confirmed', amount: '1' }]);
});

it('send: a dropped transaction that was mined after all is not failed: after a refusal of the same one again, and after an unlock', async () => {
  for (const again of [true, false]) {
    const w = await droppedRow();
    await w.send.open(w.db, w.words);
    // Not on the chain: the look at the unlock changes nothing.
    await Bun.sleep(300);
    expect(w.row()).toMatchObject({ status: 'failed', blockNumber: null });
    await w.mine();
    if (again) await expect(w.again()).rejects.toBeDefined();
    else {
      await w.send.close();
      await w.send.open(w.db, w.words);
    }
    await until(() => w.row()?.status === 'confirmed');
    expect(await w.db.all<{ status: string }>('SELECT status FROM transactions WHERE id = ? AND block_number IS NOT NULL', [w.id])).toEqual([{ status: 'confirmed' }]);
  }
});

/** An RPC in front of anvil's that holds the first answer to `method` until `release`: the answer is from before. */
const lateRpc = (method: string) => {
  let asks = 0;
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const body = await req.text();
      const answer = await (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).text();
      if (body.includes(method) && ++asks === 1) await gate;
      return new Response(answer, { headers: { 'content-type': 'application/json' } });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    release,
    /** The held answer is made. */
    held: async () => {
      await until(() => asks === 1);
      await Bun.sleep(100);
    },
    stop: () => (release(), server.stop(true)),
  };
};

/** A signed transaction whose row is `failed` with no block (dropped), and the send service open on it, through `rpc`. */
const droppedRow = async (rpc = RPC, watchMs?: number) => {
  const net = { ...ANVIL_NET, rpcUrls: [rpc] };
  const w = await setup([net], watchMs);
  const signer = Wallet.createRandom().connect(chain);
  await chain.send('anvil_setBalance', [signer.address, `0x${parseEther('1').toString(16)}`]);
  const to = Wallet.createRandom().address;
  const signed = await signer.signTransaction({ to, value: 1n, nonce: 0, gasLimit: 21_000n, gasPrice: 10n ** 10n, chainId: 31337 });
  const hash = Transaction.from(signed).hash!;
  const id = `31337:${hash}`;
  await w.db.run(
    `INSERT INTO transactions (id, chain_id, hash, wallet_address, kind, status, to_address, submitted_at, confirmed_at, source, metadata) VALUES (?, 31337, ?, ?, 'site', 'failed', ?, ?, ?, 'site', '{}')`,
    [id, hash, signer.address.toLowerCase(), to, Date.now(), Date.now()],
  );
  return {
    ...w,
    id,
    row: () => w.send.getState().transactions.find((t) => t.id === id),
    mine: async () => {
      await chain.send('eth_sendRawTransaction', [signed]);
      await chain.waitForTransaction(hash);
    },
    again: () => w.send.submit(net, signed, { chainId: 31337, kind: 'site', to, token: null, symbol: 'ETH', decimals: 18, amount: '1' }, signer.address, 'site'),
  };
};

it('send: a look at a dropped transaction that started before it was mined does not hide a later one', async () => {
  const rpc = lateRpc('eth_getTransactionReceipt');
  try {
    const w = await droppedRow(rpc.url);
    await w.send.open(w.db, w.words);
    await rpc.held();
    await w.mine();
    await expect(w.again()).rejects.toBeDefined();
    rpc.release();
    await until(() => w.row()?.status === 'confirmed');
  } finally {
    rpc.stop();
  }
});

it('send: an old receipt does not end a row that has another hash now', async () => {
  const rpc = lateRpc('eth_getTransactionReceipt');
  try {
    const w = await droppedRow(rpc.url);
    await w.mine();
    await w.send.open(w.db, w.words);
    await rpc.held();
    const other = (await (await (await chain.getSigner(0)).sendTransaction({ to: Wallet.createRandom().address, value: 1n })).wait())!;
    await w.send.settle(w.id, { hash: other.hash });
    rpc.release();
    await until(() => w.row()?.status === 'confirmed');
    expect(w.row()).toMatchObject({ hash: other.hash, blockNumber: other.blockNumber });
    expect(await w.db.all<{ hash: string; block_number: number }>('SELECT hash, block_number FROM transactions')).toEqual([{ hash: other.hash, block_number: other.blockNumber }]);
  } finally {
    rpc.stop();
  }
});

it('send: a transaction that is sent again while its watch ends is not dropped, and is watched again', async () => {
  const rpc = lateRpc('eth_getTransactionByHash');
  await chain.send('evm_setAutomine', [false]);
  try {
    const w = await droppedRow(rpc.url, 2_000);
    await w.db.run("UPDATE transactions SET status = 'pending', confirmed_at = NULL");
    await w.send.open(w.db, w.words);
    await rpc.held();
    expect((await w.again()).answered).toBe(true);
    rpc.release();
    await Bun.sleep(300);
    expect(w.row()?.status).toBe('pending');
    await chain.send('evm_mine', []);
    await until(() => w.row()?.status === 'confirmed');
  } finally {
    rpc.stop();
    await chain.send('evm_setAutomine', [true]);
  }
});

it('send: a receipt whose write is slow stays when the same transaction is refused in the meantime', async () => {
  const w = await droppedRow();
  await w.mine();
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  let writing = false;
  const run: typeof w.db.run = async (sql, p) => {
    // The end of the watch: it has a block.
    if (sql.startsWith('UPDATE transactions SET hash') && p?.[2] != null) {
      writing = true;
      await gate;
    }
    return w.db.run(sql, p);
  };
  await w.send.open({ ...w.db, run }, w.words);
  await until(() => writing);
  const again = w.again().then(() => null, (e: unknown) => e);
  await Bun.sleep(100);
  release();
  expect(await again).not.toBeNull();
  expect(w.row()?.status).toBe('confirmed');
  expect(await w.db.all<{ status: string }>('SELECT status FROM transactions WHERE block_number IS NOT NULL')).toEqual([{ status: 'confirmed' }]);
});

it('send: a refusal that comes late does not take the row of the same transaction sent again, also with a lock', async () => {
  for (const lock of [false, true]) {
    const rpc = lateRpc('eth_sendRawTransaction');
    try {
      const net = { ...ANVIL_NET, rpcUrls: [rpc.url] };
      const w = await setup([net]);
      const signer = Wallet.createRandom().connect(chain);
      const to = Wallet.createRandom().address;
      const signed = await signer.signTransaction({ to, value: 1n, nonce: 0, gasLimit: 21_000n, gasPrice: 10n ** 10n, chainId: 31337 });
      const submit = () => w.send.submit(net, signed, { chainId: 31337, kind: 'site', to, token: null, symbol: 'ETH', decimals: 18, amount: '1' }, signer.address, 'site');
      // The address has no funds: refused, and the answer comes late.
      const first = submit().then(() => null, (e: unknown) => e);
      await rpc.held();
      await chain.send('anvil_setBalance', [signer.address, `0x${parseEther('1').toString(16)}`]);
      const second = submit();
      await Bun.sleep(200);
      const closed = lock ? w.send.close() : null;
      rpc.release();
      expect(await first).not.toBeNull();
      const { hash } = await second;
      await closed;
      if (lock) await w.send.open(w.db, w.words);
      await until(() => w.send.getState().transactions[0]?.status === 'confirmed');
      expect(await w.db.all<{ hash: string; status: string }>('SELECT hash, status FROM transactions')).toEqual([{ hash, status: 'confirmed' }]);
    } finally {
      rpc.stop();
    }
  }
});

it('send: a dropped transaction does not go out again when a lock comes before its row waits again', async () => {
  const w = await droppedRow();
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const transaction: typeof w.db.transaction = async (go) => {
    await gate;
    return w.db.transaction(go);
  };
  await w.send.open({ ...w.db, transaction }, w.words);
  const again = w.again().then(() => null, (e: Error) => e.message);
  const closed = w.send.close();
  release();
  expect(await again).toBe('The wallet was locked. Nothing was sent.');
  await closed;
  expect(await chain.getTransaction(w.id.split(':')[1]!)).toBeNull();
  // After the unlock it goes, and its row gets its end.
  await w.send.open(w.db, w.words);
  await w.again();
  await until(() => w.row()?.status === 'confirmed');
});

test('site requests: a network that does not show is not a site network', async () => {
  const words = Wallet.createRandom().mnemonic!.phrase;
  const db = await openWalletDb(memorySql(), words);
  const main = { ...OTHER, isTestnet: false };
  let state: NetworksState = { phase: 'ready', networks: [ANVIL_NET, main], active: ANVIL_NET, showTestnets: true, error: null };
  const networks: Store<NetworksState> = { getState: () => state, subscribe: () => () => {} };
  const tokens: Store<TokensState> = { getState: () => ({ phase: 'ready', tokens: [], error: null }), subscribe: () => () => {} };
  const accounts = createAccounts();
  await accounts.open(db, words);
  const sites = createSites();
  await sites.open(db, words);
  const send = createSend({ networks, accounts, tokens, pollMs: 50 });
  await send.open(db, words);
  const requests = createSiteRequests({ sites, networks, send });
  await requests.open(db, words);
  expect(await requests.request(SITE, { method: 'eth_chainId' })).toBe('0x7a69');
  // The user turns test networks off: the networks service gives a shown network as the active one.
  state = { ...state, showTestnets: false, active: main };
  // The site's network is the active one now (the host tells the site `chainChanged`), and it cannot switch back.
  expect(requests.chainOf(SITE)).toBe(9);
  expect(await requests.request(SITE, { method: 'eth_chainId' })).toBe('0x9');
  expect((await refused(requests.request(SITE, { method: 'wallet_switchEthereumChain', params: [{ chainId: '0x7a69' }] })))?.code).toBe(4902);
  // A request that names the hidden network (a WalletConnect session from before): 4902.
  expect((await refused(requests.request(SITE, { method: 'eth_chainId' }, { chainId: 31337 })))?.code).toBe(4902);
});
