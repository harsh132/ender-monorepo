// `bun test` in packages/sdk: a site's provider requests on its own address, on a local anvil chain.
// Without anvil (Foundry) on the PATH, these tests are skipped.
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { JsonRpcProvider, TypedDataEncoder, Wallet, parseEther, recoverAddress, verifyMessage, verifyTypedData } from 'ethers';

import {
  ProviderError,
  createAccounts,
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
} from '../src';

const ANVIL = Bun.which('anvil');
const PORT = 24_545 + Math.floor(Math.random() * 1000);
const RPC = `http://127.0.0.1:${PORT}`;
const SITE = 'https://app.example.org/swap';
const ORIGIN = 'app.example.org';
let anvil: ReturnType<typeof Bun.spawn> | null = null;
let chain: JsonRpcProvider;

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

const setup = async (list = [ANVIL_NET, OTHER]) => {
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
  const send = createSend({ networks, accounts, tokens, pollMs: 50 });
  await send.open(db, words);
  const requests = createSiteRequests({ sites, networks, send });
  await requests.open(db, words);
  return { words, db, sites, send, requests, setActive: (n: NetworkInfo) => void (active = n) };
};

/** Code that reverts with the data 0xdeadbeef: PUSH4 deadbeef, PUSH1 0, MSTORE, PUSH1 4, PUSH1 28, REVERT. */
const REVERTS = '0x63deadbeef6000526004601cfd';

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

it('site requests: a lock stops an approval that has not sent, and a site keeps its network', async () => {
  const w = await setup();
  const site = await w.sites.connect(SITE, { verification: 'BROWSER' });
  await chain.send('anvil_setBalance', [site.address, `0x${parseEther('1').toString(16)}`]);
  const to = Wallet.createRandom().address;
  const sending = w.requests.request(SITE, { method: 'eth_sendTransaction', params: [{ to, value: '0x1' }] });
  await until(() => w.requests.getState().requests.length === 1);
  const approving = w.requests.approve(w.requests.getState().requests[0]!.id);
  w.requests.close();
  await approving;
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
  // EIP-5792: no atomic batches, for the built-in networks and the site's own (31337), the same for
  // every user: not the user's other network (0x9). Another address or no site: 4100.
  const none = { atomic: { status: 'unsupported' } };
  expect(await w.requests.request(SITE, { method: 'wallet_getCapabilities', params: [site.address] })).toEqual({ '0x1': none, '0xa4b1': none, '0x89': none, '0xaa36a7': none, '0x7a69': none });
  expect(await w.requests.request(SITE, { method: 'wallet_getCapabilities', params: [site.address, ['0x7A69', '0x1', '0x9', '0x7a69']] })).toEqual({ '0x7a69': none, '0x1': none });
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
  expect(w.requests.getState()).toEqual({ phase: 'locked', requests: [] });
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
  } finally {
    late.stop(true);
  }
});
