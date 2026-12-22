// `bun test` in packages/sdk: batches through the address's own EIP-7702 account, on a local anvil chain.
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { JsonRpcProvider, Wallet, parseEther, verifyAuthorization } from 'ethers';

import {
  BUILT_IN_NETWORKS,
  SIMPLE_7702_ACCOUNT,
  createAccounts,
  createBatch,
  createSend,
  delegationOf,
  openWalletDb,
  type NetworkInfo,
  type NetworksState,
  type OpenSql,
  type Sql,
  type Store,
  type TokensState,
} from '../src';
import { ACCOUNT_CODE } from './simple-7702';

const ANVIL = Bun.which('anvil');
const PORT = 23_545 + Math.floor(Math.random() * 1000);
const RPC = `http://127.0.0.1:${PORT}`;
let anvil: ReturnType<typeof Bun.spawn> | null = null;
let chain: JsonRpcProvider;

/** Code that reverts: PUSH1 0, PUSH1 0, REVERT. */
const REVERTS = '0x60006000fd';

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
const store = <S>(state: S): Store<S> => ({ getState: () => state, subscribe: () => () => {} });
const LOCAL: NetworkInfo = { ...BUILT_IN_NETWORKS[0]!, key: 'custom-31337', chainId: 31337, name: 'Local', shortName: 'Local', rpcUrls: [RPC], builtIn: false };
const refused = (p: Promise<unknown>) => p.then(() => null, (e: Error) => e.message);

const setup = async () => {
  const words = Wallet.createRandom().mnemonic!.phrase;
  const db = await openWalletDb(memorySql(), words);
  const accounts = createAccounts();
  await accounts.open(db, words);
  const address = accounts.signer(0).address;
  await chain.send('anvil_setBalance', [address, `0x${parseEther('1').toString(16)}`]);
  const networks = store<NetworksState>({ phase: 'ready', networks: [LOCAL], active: LOCAL, showTestnets: true, error: null });
  const tokens = store<TokensState>({ phase: 'ready', tokens: [], error: null });
  const send = createSend({ networks, accounts, tokens, pollMs: 50 });
  await send.open(db, words);
  return { address, accounts, send, batch: createBatch({ networks, accounts }) };
};

const it = ANVIL ? test : test.skip;

it('batch: a chain with a base fee of 0 (BNB Smart Chain) has EIP-1559 fees at its gas price', async () => {
  const w = await setup();
  await chain.send('anvil_setNextBlockBaseFeePerGas', ['0x0']);
  await chain.send('anvil_mine', ['0x1']);
  try {
    // ethers says that such a chain has no EIP-1559 fees.
    expect((await chain.getFeeData()).maxFeePerGas).toBeNull();
    const p = await w.batch.preview({ network: 'custom-31337', from: 0, calls: [{ to: Wallet.createRandom().address, value: 1n }] });
    expect(p.gasPrice).toBeNull();
    expect(BigInt(p.maxFeePerGas!)).toBeGreaterThan(0n);
    expect(p.maxPriorityFeePerGas).toBe(p.maxFeePerGas);
    const receipt = (await chain.waitForTransaction(await w.send.send(p)))!;
    expect([receipt.type, receipt.status]).toEqual([4, 1]);
  } finally {
    await chain.send('anvil_setNextBlockBaseFeePerGas', ['0x3b9aca00']);
    await chain.send('anvil_mine', ['0x1']);
  }
});

it('batch: an address with no code delegates in the same transaction; the next batch needs no authorization', async () => {
  const w = await setup();
  const [a, b] = [Wallet.createRandom().address, Wallet.createRandom().address];
  expect(await w.batch.delegation('custom-31337', 0)).toBe('none');
  const first = await w.batch.preview({ network: 'custom-31337', from: 0, calls: [{ to: a, value: parseEther('0.1') }, { to: b, value: parseEther('0.2') }] });
  expect(first).toMatchObject({ kind: 'batch', to: w.address, amount: parseEther('0.3').toString(), gasPrice: null, call: { to: w.address, value: '0', delegateTo: SIMPLE_7702_ACCOUNT } });
  const hash = await w.send.send(first);
  const tx = (await chain.getTransaction(hash))!;
  const receipt = (await chain.waitForTransaction(hash))!;
  // Type 4, with one authorization to Simple7702Account at the nonce after the transaction's.
  expect([tx.type, receipt.status, tx.authorizationList?.length, tx.authorizationList?.[0]?.address, tx.authorizationList?.[0]?.nonce]).toEqual([4, 1, 1, SIMPLE_7702_ACCOUNT, BigInt(tx.nonce) + 1n]);
  expect([await chain.getBalance(a), await chain.getBalance(b)]).toEqual([parseEther('0.1'), parseEther('0.2')]);
  expect(delegationOf(await chain.getCode(w.address))).toBe('ours');
  expect(await w.batch.delegation('custom-31337', 0)).toBe('ours');
  // Delegated: still a new authorization each time, so that the calls run on Simple7702Account's code
  // whatever happened to the address since the preview.
  const second = await w.batch.preview({ network: 'custom-31337', from: 0, calls: [{ to: a, value: 1n }] });
  expect(second.call).toMatchObject({ to: w.address, value: '0', delegateTo: SIMPLE_7702_ACCOUNT });
  // Cleared after the preview (another wallet set the code back to none): the authorization sets it again, and the calls run.
  await chain.send('anvil_setCode', [w.address, '0x']);
  const again = (await chain.getTransaction(await w.send.send(second)))!;
  expect(again.type).toBe(4);
  expect((await chain.waitForTransaction(again.hash))!.status).toBe(1);
  expect(await chain.getBalance(a)).toBe(parseEther('0.1') + 1n);
  expect(delegationOf(await chain.getCode(w.address))).toBe('ours');
  // Another delegation set after the preview: the send refuses, and nothing is sent.
  const third = await w.batch.preview({ network: 'custom-31337', from: 0, calls: [{ to: a, value: 1n }] });
  await chain.send('anvil_setCode', [w.address, `0xef0100${Wallet.createRandom().address.slice(2)}`]);
  const nonce = await chain.getTransactionCount(w.address);
  expect(await refused(w.send.send(third))).toBe("This address's code changed since the preview (another delegation, or a contract). Nothing was sent.");
  expect(await chain.getTransactionCount(w.address)).toBe(nonce);
  expect(w.send.getState().transactions.map((t) => t.kind)).toEqual(['batch', 'batch']);
});

it('batch: no Simple7702Account on the chain, and an RPC that ignores the state override, are refused', async () => {
  const w = await setup();
  const ok = Wallet.createRandom().address;
  const draft = { network: 'custom-31337', from: 0, calls: [{ to: ok, value: 1n }] };
  // No code at its address (a chain where it is not deployed): a delegation would do nothing.
  await chain.send('anvil_setCode', [SIMPLE_7702_ACCOUNT, '0x']);
  try {
    expect(await refused(w.batch.preview(draft))).toBe('Simple7702Account is not on Local: no batch runs there.');
  } finally {
    await chain.send('anvil_setCode', [SIMPLE_7702_ACCOUNT, ACCOUNT_CODE]);
  }
  // An RPC that drops the override (the third parameter): skipped for the next one; alone, refused.
  const strip = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const call = (await req.json()) as { method: string; params: unknown[] };
      if (call.method === 'eth_call' || call.method === 'eth_estimateGas') call.params = call.params.slice(0, 2);
      return fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(call) });
    },
  });
  try {
    const both: NetworkInfo = { ...LOCAL, key: 'both', rpcUrls: [`http://127.0.0.1:${strip.port}`, RPC] };
    const alone: NetworkInfo = { ...LOCAL, key: 'alone', rpcUrls: [`http://127.0.0.1:${strip.port}`] };
    const batch = createBatch({ networks: store<NetworksState>({ phase: 'ready', networks: [both, alone], active: both, showTestnets: true, error: null }), accounts: w.accounts });
    const p = await batch.preview({ ...draft, network: 'both' });
    // The estimate of the account's calls (more than a call to an address with no code, 21,000 + calldata).
    expect(BigInt(p.gasLimit) > ((21_000n + 25_000n) * 120n) / 100n + 5_000n).toBe(true);
    expect(await refused(batch.preview({ ...draft, network: 'alone' }))).toBe('No RPC of this network takes a state override, which a batch needs for its estimate.');
    // One that takes it for a call but drops it for an estimate: skipped too (its estimate would be for an empty address).
    const half = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const call = (await req.json()) as { method: string; params: unknown[] };
        if (call.method === 'eth_estimateGas') call.params = call.params.slice(0, 2);
        return fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(call) });
      },
    });
    try {
      const both2: NetworkInfo = { ...LOCAL, key: 'both2', rpcUrls: [`http://127.0.0.1:${half.port}`, RPC] };
      const alone2: NetworkInfo = { ...LOCAL, key: 'alone2', rpcUrls: [`http://127.0.0.1:${half.port}`] };
      const batch2 = createBatch({ networks: store<NetworksState>({ phase: 'ready', networks: [both2, alone2], active: both2, showTestnets: true, error: null }), accounts: w.accounts });
      expect((await batch2.preview({ ...draft, network: 'both2' })).gasLimit).toBe(p.gasLimit);
      expect(await refused(batch2.preview({ ...draft, network: 'alone2' }))).toBe('No RPC of this network takes a state override, which a batch needs for its estimate.');
    } finally {
      half.stop(true);
    }
  } finally {
    strip.stop(true);
  }
});

it("batch: the authorization's gas is the network's own: the transaction is estimated as it is sent, with an authorization at a nonce that the chain cannot reach", async () => {
  const w = await setup();
  const draft = { network: 'custom-31337', from: 0, calls: [{ to: Wallet.createRandom().address, value: 1n }] };
  // anvil prices the authorization as EIP-7702 does: the estimate with the override and 25,000 is the larger.
  const plain = await w.batch.preview(draft);
  // A network whose authorization costs far more (as Sepolia's on 2026-11-14): its estimate of the type 4 transaction is taken.
  type Call = { id: number; method: string; params: unknown[] };
  const seen: Array<{ tx: { from: string; type?: string; authorizationList?: Array<Record<string, string>> }; override: Record<string, { nonce?: string }> }> = [];
  const pricey = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const call = (await req.json()) as Call;
      const tx = call.params?.[0] as (typeof seen)[number]['tx'] | undefined;
      if (call.method === 'eth_estimateGas' && tx?.authorizationList) {
        const override = call.params[2] as (typeof seen)[number]['override'];
        // The probe (a call to code that reverts, set by the override): it fails, as on the account's code.
        if (Object.keys(override).length > 1) return Response.json({ jsonrpc: '2.0', id: call.id, error: { code: 3, message: 'execution reverted' } });
        seen.push({ tx, override });
        return Response.json({ jsonrpc: '2.0', id: call.id, result: '0x989680' });
      }
      return fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(call) });
    },
  });
  try {
    const net: NetworkInfo = { ...LOCAL, key: 'pricey', rpcUrls: [`http://127.0.0.1:${pricey.port}`] };
    const batch = createBatch({ networks: store<NetworksState>({ phase: 'ready', networks: [net], active: net, showTestnets: true, error: null }), accounts: w.accounts });
    const p = await batch.preview({ ...draft, network: 'pricey' });
    expect(p.gasLimit).toBe(((10_000_000n * 120n) / 100n).toString());
    expect(BigInt(p.gasLimit) > BigInt(plain.gasLimit)).toBe(true);
    // The authorization: the address's own, to Simple7702Account on this chain, at the nonce after the
    // estimate's nonce for the address, which is above 2^62.
    expect(seen.length).toBe(1);
    const { tx, override } = seen[0]!;
    const a = tx.authorizationList![0]!;
    expect(tx.type).toBe('0x4');
    expect(tx.from.toLowerCase()).toBe(w.address.toLowerCase());
    expect(a.address!.toLowerCase()).toBe(SIMPLE_7702_ACCOUNT.toLowerCase());
    expect(BigInt(a.chainId!)).toBe(31337n);
    const nonce = BigInt(Object.values(override)[0]!.nonce!);
    expect(nonce >= 1n << 62n).toBe(true);
    expect(BigInt(a.nonce!)).toBe(nonce + 1n);
    expect(verifyAuthorization({ address: a.address!, nonce: BigInt(a.nonce!), chainId: BigInt(a.chainId!) }, { r: a.r!, s: a.s!, yParity: Number(a.yParity) as 0 | 1 })).toBe(w.address);
  } finally {
    pricey.stop(true);
  }
  // An RPC that refuses the type 4 estimate, and one that drops its nonce override (so that the
  // authorization is not applied, and the estimate is of a call to an address with no code): each
  // gives way to the next RPC; alone, no batch (a fixed price of the authorization ran out of gas).
  const proxy = (change: (call: Call) => Response | null) =>
    Bun.serve({
      port: 0,
      fetch: async (req) => {
        const call = (await req.json()) as Call;
        const tx = call.params?.[0] as { authorizationList?: unknown } | undefined;
        const answer = call.method === 'eth_estimateGas' && tx?.authorizationList ? change(call) : null;
        return answer ?? fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(call) });
      },
    });
  const refuses = proxy((call) => Response.json({ jsonrpc: '2.0', id: call.id, error: { code: -32602, message: 'authorizationList is not supported' } }));
  const drops = proxy((call) => {
    call.params = call.params.slice(0, 2);
    return null;
  });
  try {
    // Cheap batches too: there, a type 4 estimate that skipped the authorization still costs more
    // than the call with the override (its own base gas), so only the probe shows it.
    const existing = Wallet.createRandom().address;
    await chain.send('anvil_setBalance', [existing, '0x1']);
    const drafts = [draft, { ...draft, calls: [{ to: existing, value: 1n }] }, { ...draft, calls: [{ to: existing }] }];
    for (const d of drafts) {
      const good = (await w.batch.preview(d)).gasLimit;
      for (const bad of [refuses, drops]) {
        const net = (key: string, urls: string[]): NetworkInfo => ({ ...LOCAL, key, rpcUrls: urls });
        const both = net('both', [`http://127.0.0.1:${bad.port}`, RPC]);
        const alone = net('alone', [`http://127.0.0.1:${bad.port}`]);
        const batch = createBatch({ networks: store<NetworksState>({ phase: 'ready', networks: [both, alone], active: both, showTestnets: true, error: null }), accounts: w.accounts });
        expect((await batch.preview({ ...d, network: 'both' })).gasLimit).toBe(good);
        expect(await refused(batch.preview({ ...d, network: 'alone' }))).toBe('No RPC of this network estimates a batch with its authorization (type 4), which its gas needs.');
      }
    }
  } finally {
    refuses.stop(true);
    drops.stop(true);
  }
});

it("batch: an authorization whose signature starts with a zero byte is sent in its minimal form (ethers 6.14.3 sent it whole, and a node refused the transaction)", async () => {
  const w = await setup();
  // The nonce at which the address's authorization (signed for the next nonce, as the send does) has an r or s that starts with 0x00.
  const leadingZero = (hex: string) => hex.startsWith('0x00');
  let nonce = 0;
  for (; nonce < 5_000; nonce++) {
    const a = await w.accounts.signer(0).authorize({ address: SIMPLE_7702_ACCOUNT, nonce: BigInt(nonce) + 1n, chainId: 31337n });
    if (leadingZero(a.signature.r) || leadingZero(a.signature.s)) break;
  }
  expect(nonce).toBeLessThan(5_000);
  await chain.send('anvil_setNonce', [w.address, `0x${nonce.toString(16)}`]);
  const to = Wallet.createRandom().address;
  const p = await w.batch.preview({ network: 'custom-31337', from: 0, calls: [{ to, value: 1n }] });
  const hash = await w.send.send(p);
  expect((await chain.waitForTransaction(hash))!.status).toBe(1);
  expect(await chain.getBalance(to)).toBe(1n);
  expect(delegationOf(await chain.getCode(w.address))).toBe('ours');
});

it('batch: all or none, and the refusals', async () => {
  const w = await setup();
  const bad = Wallet.createRandom().address;
  await chain.send('anvil_setCode', [bad, REVERTS]);
  const ok = Wallet.createRandom().address;
  // One call fails: the estimate fails, so no preview, and nothing moves.
  expect(await refused(w.batch.preview({ network: 'custom-31337', from: 0, calls: [{ to: ok, value: 1n }, { to: bad, data: '0x01' }] }))).not.toBeNull();
  expect(await chain.getBalance(ok)).toBe(0n);
  expect(await refused(w.batch.preview({ network: 'custom-31337', from: 0, calls: [] }))).toBe('A batch needs at least one call.');
  expect(await refused(w.batch.preview({ network: 'custom-31337', from: 0, calls: [{ to: 'nowhere' }] }))).toBe('Not an address: nowhere');
  expect(await refused(w.batch.preview({ network: 'custom-31337', from: 0, calls: [{ to: ok, value: parseEther('2') }] }))).toBe('There is not enough ETH for the calls and the network fee.');
  // Code that this wallet did not set: refused.
  await chain.send('anvil_setCode', [w.address, `0xef0100${Wallet.createRandom().address.slice(2)}`]);
  expect(await refused(w.batch.preview({ network: 'custom-31337', from: 0, calls: [{ to: ok, value: 1n }] }))).toBe('This address delegates to a contract that this wallet did not set. Clear that delegation first.');
  await chain.send('anvil_setCode', [w.address, REVERTS]);
  expect(await refused(w.batch.preview({ network: 'custom-31337', from: 0, calls: [{ to: ok, value: 1n }] }))).toBe('This address has contract code: nothing can be signed for it safely.');
  expect(delegationOf('0x')).toBe('none');
});
