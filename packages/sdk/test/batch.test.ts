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

const ANVIL = Bun.which('anvil');
const PORT = 23_545 + Math.floor(Math.random() * 1000);
const RPC = `http://127.0.0.1:${PORT}`;
let anvil: ReturnType<typeof Bun.spawn> | null = null;
let chain: JsonRpcProvider;

/** Simple7702Account v0.9's runtime code, as it is at its address on Sepolia and Ethereum (read on 2026-11-14). */
const ACCOUNT_CODE = '0x6080806040526004361015610011575b005b5f3560e01c90816301ffc9a71461088057508063150b7a02146107f45780631626ba7e1461070557806319822f7c146105a957806334fcd5be146103fb578063b0d691fe1461038d578063b61d27f6146102da578063bc197c811461020c578063d087d288146101175763f23a6e611461008757005b346101135760a07ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffc360112610113576100be6109cf565b506100c76109f2565b5060843567ffffffffffffffff8111610113576100e8903690600401610af3565b5060206040517ff23a6e61000000000000000000000000000000000000000000000000000000008152f35b5f80fd5b34610113575f7ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffc360112610113576040517f35567e1a0000000000000000000000000000000000000000000000000000000081523060048201525f602482015260208160448173ffffffffffffffffffffffffffffffffffffffff7f000000000000000000000000433709009b8330fda32311df1c2afa402ed8d009165afa8015610201575f906101ce575b602090604051908152f35b506020813d6020116101f9575b816101e860209383610a15565b8101031261011357602090516101c3565b3d91506101db565b6040513d5f823e3d90fd5b346101135760a07ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffc360112610113576102436109cf565b5061024c6109f2565b5060443567ffffffffffffffff81116101135761026d903690600401610b11565b5060643567ffffffffffffffff81116101135761028e903690600401610b11565b5060843567ffffffffffffffff8111610113576102af903690600401610af3565b5060206040517fbc197c81000000000000000000000000000000000000000000000000000000008152f35b346101135760607ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffc360112610113576103116109cf565b60443567ffffffffffffffff8111610113573660238201121561011357806004013567ffffffffffffffff8111610113573660248284010111610113575f92610369849361035d610c22565b5a936024369201610abd565b916020835193019160243591f11561037d57005b610385610cb2565b602081519101fd5b34610113575f7ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffc36011261011357602060405173ffffffffffffffffffffffffffffffffffffffff7f000000000000000000000000433709009b8330fda32311df1c2afa402ed8d009168152f35b346101135760207ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffc3601126101135760043567ffffffffffffffff8111610113573660238201121561011357806004013567ffffffffffffffff8111610113573660248260051b8401011161011357610472610c22565b5f7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7d83360301905b8281101561000f5760248160051b850101358281121561011357840160248101803573ffffffffffffffffffffffffffffffffffffffff8116810361011357826104f96104ee5f9594606487960190610b79565b91905a923691610abd565b92604460208551950193013591f1156105145760010161049a565b6001830361052457610385610cb2565b606461052e610cb2565b917fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe0601f60206040519586947f5a1546750000000000000000000000000000000000000000000000000000000086526004860152604060248601528051918291826044880152018686015e5f85828601015201168101030190fd5b346101135760607ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffc3601126101135760043567ffffffffffffffff8111610113576101207ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffc82360301126101135760209061069461068b61068361067c6044359461066e73ffffffffffffffffffffffffffffffffffffffff7f000000000000000000000000433709009b8330fda32311df1c2afa402ed8d009163033823314610bca565b610104810190600401610b79565b3691610abd565b602435610ccc565b90929192610d06565b73ffffffffffffffffffffffffffffffffffffffff1630036106fd575f905b806106c2575b50604051908152f35b5f80808093335af1503d156106f8573d6106db81610a83565b906106e96040519283610a15565b81525f833d92013e5b826106b9565b6106f2565b6001906106b3565b346101135760407ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffc3601126101135760243567ffffffffffffffff81116101135761068b61075a610762923690600401610af3565b600435610ccc565b73ffffffffffffffffffffffffffffffffffffffff1630036107cc5760207f1626ba7e000000000000000000000000000000000000000000000000000000005b7fffffffff0000000000000000000000000000000000000000000000000000000060405191168152f35b60207fffffffff000000000000000000000000000000000000000000000000000000006107a2565b346101135760807ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffc3601126101135761082b6109cf565b506108346109f2565b5060643567ffffffffffffffff811161011357610855903690600401610af3565b5060206040517f150b7a02000000000000000000000000000000000000000000000000000000008152f35b346101135760207ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffc36011261011357600435907fffffffff00000000000000000000000000000000000000000000000000000000821680920361011357817f01ffc9a700000000000000000000000000000000000000000000000000000000602093149081156109a5575b811561097b575b8115610951575b8115610927575b5015158152f35b7f150b7a020000000000000000000000000000000000000000000000000000000091501483610920565b7f4e2312e00000000000000000000000000000000000000000000000000000000081149150610919565b7f1626ba7e0000000000000000000000000000000000000000000000000000000081149150610912565b7f19822f7c000000000000000000000000000000000000000000000000000000008114915061090b565b6004359073ffffffffffffffffffffffffffffffffffffffff8216820361011357565b6024359073ffffffffffffffffffffffffffffffffffffffff8216820361011357565b90601f7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe0910116810190811067ffffffffffffffff821117610a5657604052565b7f4e487b71000000000000000000000000000000000000000000000000000000005f52604160045260245ffd5b67ffffffffffffffff8111610a5657601f017fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe01660200190565b929192610ac982610a83565b91610ad76040519384610a15565b829481845281830111610113578281602093845f960137010152565b9080601f8301121561011357816020610b0e93359101610abd565b90565b9080601f830112156101135781359167ffffffffffffffff8311610a56578260051b9060405193610b456020840186610a15565b845260208085019282010192831161011357602001905b828210610b695750505090565b8135815260209182019101610b5c565b9035907fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe181360301821215610113570180359067ffffffffffffffff82116101135760200191813603831361011357565b15610bd457505050565b73ffffffffffffffffffffffffffffffffffffffff92918380927ffe34a6d3000000000000000000000000000000000000000000000000000000005f5216600452166024521660445260645ffd5b3033148015610c73575b610c719073ffffffffffffffffffffffffffffffffffffffff7f000000000000000000000000433709009b8330fda32311df1c2afa402ed8d009169030903390610bca565b565b50337f000000000000000000000000433709009b8330fda32311df1c2afa402ed8d00973ffffffffffffffffffffffffffffffffffffffff1614610c2c565b3d604051906020818301016040528082525f602083013e90565b8151919060418303610cfc57610cf59250602082015190606060408401519301515f1a90610dde565b9192909190565b50505f9160029190565b6004811015610db15780610d18575050565b60018103610d48577ff645eedf000000000000000000000000000000000000000000000000000000005f5260045ffd5b60028103610d7c57507ffce698f7000000000000000000000000000000000000000000000000000000005f5260045260245ffd5b600314610d865750565b7fd78bce0c000000000000000000000000000000000000000000000000000000005f5260045260245ffd5b7f4e487b71000000000000000000000000000000000000000000000000000000005f52602160045260245ffd5b91907f7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a08411610e62579160209360809260ff5f9560405194855216868401526040830152606082015282805260015afa15610201575f5173ffffffffffffffffffffffffffffffffffffffff811615610e5857905f905f90565b505f906001905f90565b5050505f916003919056fea264697066735822122058b4ed6026723b91c0e25d4f8afe218e1e94dfbc28bf6c24505a2d1f71e12a9864736f6c634300081c0033';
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
