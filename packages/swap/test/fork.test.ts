// With ROUTES_FORK_RPC (an Arbitrum RPC): the real routes of each swap service, run on an anvil fork
// with no real funds. A private swap's calls at a one-time address (all but RAILGUN's proof: the
// money is put there), and the SDK's public swap with its approve, and in one transaction.
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { NETWORK_CONFIG, NetworkName } from '@railgun-community/shared-models';
import { BUILT_IN_NETWORKS, BUILT_IN_TOKENS, createAccounts, createBatch, createPublicSwap, createSend, openWalletDb, type NetworkInfo, type NetworksState, type PublicSwapDraft, type Sql, type Store, type TokensState } from '@ender/sdk';
import { Interface, JsonRpcProvider, Wallet, parseEther } from 'ethers';

import { buildRun, oneTimeKeys } from '../../engine/src/one-time';
import { CONTRACTS, createSwapRouter } from '../src';

const ANVIL = Bun.which('anvil');
const FORK = process.env.ROUTES_FORK_RPC ?? '';
const on = ANVIL && FORK ? test : test.skip;
const PORT = 22_545 + Math.floor(Math.random() * 1000);
const CHAIN = 42161;
const OWN = '0zk1qyk9nn28x0u3rwn5pknglda68wrn7gw6anjw8gg94mcj6eq5u48tlrv7j6fe3z53lama02nutwtcqc979wnce0qwly4y7w4rls5cq040g7z8eagshxrw5ajy990';
const WETH = '0x82af49447d8a07e3bd95bd0d56f35241523fbab1';
const USDC = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';
const ERC20 = new Interface(['function deposit() payable', 'function approve(address,uint256)', 'function transfer(address,uint256)', 'function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)']);
const PROXY = NETWORK_CONFIG[NetworkName.Arbitrum].proxyContract;
const router = createSwapRouter((url, init) => fetch(url, init));
const SERVICES = Object.keys(CONTRACTS);

let anvil: ReturnType<typeof Bun.spawn> | null = null;
let chain: JsonRpcProvider;
/** An account of the fork that has ETH. */
const funder = Wallet.createRandom();
const num = async (to: string, name: string, args: unknown[]) => BigInt(await chain.call({ to, data: ERC20.encodeFunctionData(name, args) }));
const held = (token: string, at: string) => num(token, 'balanceOf', [at]);
/** Not ethers' wait: it misses a transaction whose block comes between its first look and its first poll, and no other block follows here. */
const mined = async (hash: string) => {
  for (;;) {
    const receipt = await chain.getTransactionReceipt(hash);
    if (receipt) return receipt;
    await Bun.sleep(100);
  }
};

beforeAll(async () => {
  if (!ANVIL || !FORK) return;
  anvil = Bun.spawn([ANVIL, '--port', String(PORT), '--chain-id', String(CHAIN), '--fork-url', FORK, '--silent'], { stdout: 'ignore', stderr: 'ignore' });
  chain = new JsonRpcProvider(`http://127.0.0.1:${PORT}`, CHAIN, { staticNetwork: true, cacheTimeout: -1 });
  for (let i = 0; i < 300; i++) if (await chain.getBlockNumber().then(() => true, () => false)) break;
    else await Bun.sleep(100);
  // The clock stands still: the price of some pools comes from a feed on the chain, which no one writes on a fork, so it is too old in seconds.
  await chain.send('anvil_setBlockTimestampInterval', [0]);
  await chain.send('anvil_setBalance', [funder.address, `0x${parseEther('10').toString(16)}`]);
}, 60_000);
afterAll(() => {
  chain?.destroy();
  anvil?.kill();
});

on('a private swap at a one-time address: the approve, the route, the least result on chain, the shield; nothing stays', async () => {
  const payer = funder.connect(chain);
  const amount = parseEther('0.02');
  await mined((await payer.sendTransaction({ to: WETH, data: ERC20.encodeFunctionData('deposit'), value: amount * 8n })).hash);
  for (const [i, service] of SERVICES.entries()) {
    const signer = oneTimeKeys(Wallet.createRandom().mnemonic!.phrase, CHAIN)(i);
    const from = signer.address.toLowerCase();
    await mined((await payer.sendTransaction({ to: WETH, data: ERC20.encodeFunctionData('transfer', [from, amount]) })).hash);
    const r = await router.route({ chainId: CHAIN, sell: { token: WETH, decimals: 18 }, buy: { token: USDC, decimals: 6 }, amount, taker: from, slippageBps: 100n, deadline: Math.floor(Date.now() / 1000) + 1200, services: [service] });
    expect(r.service).toBe(service);
    const run = (least: bigint, pay: { token: string; to: string; amount: null } | null) => ({
      networkName: 'Arbitrum',
      walletId: 'w',
      from,
      unshield: null,
      calls: [
        { to: WETH, data: ERC20.encodeFunctionData('approve', [r.to, amount]), value: 0n },
        { to: r.to, data: r.data, value: 0n },
        { to: USDC, data: ERC20.encodeFunctionData('transfer', [from, least]), value: 0n },
      ],
      pay,
      shield: [...(pay ? [] : [{ token: USDC, amount: null }]), { token: WETH, amount: null }],
    });
    const send = async (least: bigint, pay: { token: string; to: string; amount: null } | null = null) => {
      const { call } = await buildRun(NetworkName.Arbitrum, chain, signer, run(least, pay), [], OWN);
      const tx = { to: call.to, data: call.data, type: 4, gasLimit: 8_000_000n, authorizationList: call.authorizationList.map(({ address, nonce, chainId, r, s, yParity }) => ({ address, nonce, chainId, signature: { r, s, yParity: yParity as 0 | 1 } })) };
      const { hash } = await payer.sendTransaction(tx);
      return mined(hash);
    };
    const before = await held(USDC, PROXY);
    // More than the swap gives: the transfer to itself fails, and with it the whole transaction.
    expect((await send(r.quote * 2n)).status).toBe(0);
    expect([await held(WETH, from), await held(USDC, from)]).toEqual([amount, 0n]);
    const least = (r.quote * 99n) / 100n;
    const receipt = await send(least);
    expect(receipt.status).toBe(1);
    const got = (await held(USDC, PROXY)) - before;
    // RAILGUN keeps 0.25% on the way in.
    expect(got >= (least * 9975n) / 10_000n).toBe(true);
    expect([await held(WETH, from), await held(USDC, from), await num(WETH, 'allowance', [from, r.to])]).toEqual([0n, 0n, 0n]);
    // The same to a 0x address: all that the swap gave, and nothing of the sold token is left to shield.
    await mined((await payer.sendTransaction({ to: WETH, data: ERC20.encodeFunctionData('transfer', [from, amount]) })).hash);
    const receiver = Wallet.createRandom().address;
    expect((await send(least, { token: USDC, to: receiver, amount: null })).status).toBe(1);
    expect((await held(USDC, receiver)) >= least).toBe(true);
    expect([await held(WETH, from), await held(USDC, from)]).toEqual([0n, 0n]);
    console.log(`${service}: 0.02 WETH gave ${got} USDC units after RAILGUN's fee (quote ${r.quote}), ${receipt.gasUsed} gas`);
  }
}, 560_000);

const store = <S>(state: S): Store<S> => ({ getState: () => state, subscribe: () => () => {} });

on('a public swap: ETH for a token; the token back with an approve of exactly the amount, or in one transaction', async () => {
  const words = Wallet.createRandom().mnemonic!.phrase;
  const file = new Database(':memory:');
  const sql: Sql = {
    exec: async (s) => void file.exec(s),
    run: async (s, p = []) => void file.query(s).run(...(p as never[])),
    all: async (s, p = []) => file.query(s).all(...(p as never[])) as never,
    close: async () => {},
  };
  const db = await openWalletDb(async () => sql, words);
  const accounts = createAccounts();
  await accounts.open(db, words);
  const me = accounts.signer(0).address;
  await chain.send('anvil_setBalance', [me, `0x${parseEther('1').toString(16)}`]);
  const arbitrum: NetworkInfo = { ...BUILT_IN_NETWORKS.find((n) => n.key === 'arbitrum')!, rpcUrls: [`http://127.0.0.1:${PORT}`] };
  const networks = store<NetworksState>({ phase: 'ready', networks: [arbitrum], active: arbitrum, showTestnets: false, error: null });
  const tokens = store<TokensState>({ phase: 'ready', tokens: BUILT_IN_TOKENS[CHAIN]!.map((t) => ({ ...t, chainId: CHAIN, builtIn: true })), error: null });
  const send = createSend({ networks, accounts, tokens, pollMs: 50 });
  await send.open(db, words);
  const batch = createBatch({ networks, accounts });
  for (const service of SERVICES) {
    const only = { ...router, services: (id: number) => router.services(id).filter((s) => s.name === service) };
    const swap = createPublicSwap({ networks, tokens, accounts, send, batch, swaps: only });
    const go = async (draft: Partial<PublicSwapDraft>) => {
      const p = await swap.preview({ network: 'arbitrum', from: 0, sell: null, buy: USDC, amount: '0.01', ...draft });
      const receipt = await mined(await swap.send(p));
      expect(receipt.status).toBe(1);
      return p;
    };
    const start = await held(USDC, me);
    const buy = await go({});
    expect(buy).toMatchObject({ kind: 'public-swap', token: null, buy: USDC, swap: { service, buy: USDC } });
    expect((await held(USDC, me)) - start >= BigInt(buy.swap!.minOut)).toBe(true);

    // A token for a token: the approve, then the swap, which uses it whole.
    const back = { sell: USDC, buy: WETH, amount: '8' };
    const approve = await go(back);
    expect(approve).toMatchObject({ kind: 'approve', amount: '8000000', buy: WETH });
    expect(approve.to.toLowerCase()).toBe(CONTRACTS[service as keyof typeof CONTRACTS]);
    const weth = await held(WETH, me);
    const sold = await go(back);
    expect(sold).toMatchObject({ kind: 'public-swap', token: USDC, swap: { service, buy: WETH } });
    expect((await held(WETH, me)) - weth >= BigInt(sold.swap!.minOut)).toBe(true);
    expect(await num(USDC, 'allowance', [me, approve.to])).toBe(0n);

    // One transaction, to the native currency.
    const one = await go({ sell: USDC, buy: null, amount: '5', oneTransaction: true });
    expect(one).toMatchObject({ kind: 'public-swap', amount: '5000000', swap: { service, buy: null } });
    expect(one.swap!.calls.length).toBe(3);
    expect(await num(USDC, 'allowance', [me, approve.to])).toBe(0n);
    console.log(`${service}: 0.01 ETH gave ${buy.swap!.quote} USDC units; 8 USDC gave ${sold.swap!.quote} WETH wei; 5 USDC in one transaction gave ${one.swap!.quote} wei`);
  }
}, 560_000);
