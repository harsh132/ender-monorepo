// With ROUTES_FORK_RPC (an Arbitrum RPC): the real routes of each swap service, run on an anvil fork
// with no real funds. A private swap's calls at a one-time address (all but RAILGUN's proof: the
// money is put there), and the SDK's public swap with its approve, and in one transaction. Of a bridge,
// the side where the money leaves: no fork can show the other one.
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { NETWORK_CONFIG, NetworkName } from '@railgun-community/shared-models';
import { BUILT_IN_NETWORKS, BUILT_IN_TOKENS, createAccounts, createBatch, createPublicSwap, createSend, openWalletDb, type NetworkInfo, type NetworksState, type PublicSwapDraft, type Sql, type Store, type TokensState } from '@ender/sdk';
import { Interface, JsonRpcProvider, Wallet, parseEther, zeroPadValue, type TransactionReceipt } from 'ethers';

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
}, 60_000);
/**
 * A route can need a state of the chain that is newer than the fork, and then it fails here only. On
 * 2026-12-16, 2 of 28 routes failed on a fork that was some seconds old, and none of them on the live
 * network, also not 7 minutes later. So a test that fails runs again, on a new fork.
 */
const AGAIN = { timeout: 560_000, retry: 3 };
/** The fork at the newest block. */
const renew = async () => {
  await chain.send('anvil_reset', [{ forking: { jsonRpcUrl: FORK } }]);
  // The clock stands still: the price of some pools comes from a feed on the chain, which no one writes on a fork, so it is too old in seconds.
  await chain.send('anvil_setBlockTimestampInterval', [0]);
  await chain.send('anvil_setBalance', [funder.address, `0x${parseEther('10').toString(16)}`]);
};
afterAll(() => {
  chain?.destroy();
  anvil?.kill();
});

on('a private swap at a one-time address: the approve, the route, the least result on chain, the shield; nothing stays', async () => {
  const payer = funder.connect(chain);
  const amount = parseEther('0.02');
  for (const [i, service] of SERVICES.entries()) {
    await renew();
    await mined((await payer.sendTransaction({ to: WETH, data: ERC20.encodeFunctionData('deposit'), value: amount * 2n })).hash);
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
}, AGAIN);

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
  const arbitrum: NetworkInfo = { ...BUILT_IN_NETWORKS.find((n) => n.key === 'arbitrum')!, rpcUrls: [`http://127.0.0.1:${PORT}`] };
  const networks = store<NetworksState>({ phase: 'ready', networks: [arbitrum, ...BUILT_IN_NETWORKS.filter((n) => n.key === 'ethereum')], active: arbitrum, showTestnets: false, error: null });
  const tokens = store<TokensState>({ phase: 'ready', tokens: [CHAIN, 1].flatMap((chainId) => BUILT_IN_TOKENS[chainId]!.map((t) => ({ ...t, chainId, builtIn: true }))), error: null });
  const send = createSend({ networks, accounts, tokens, pollMs: 50 });
  await send.open(db, words);
  const batch = createBatch({ networks, accounts });
  for (const service of SERVICES) {
    await renew();
    await chain.send('anvil_setBalance', [me, `0x${parseEther('1').toString(16)}`]);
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

  // To another network: ETH, then USDC with its approve in the same transaction. The address is where a refund goes.
  await renew();
  await chain.send('anvil_setBalance', [me, `0x${parseEther('1').toString(16)}`]);
  const there = Wallet.createRandom().address;
  const swap = createPublicSwap({ networks, tokens, accounts, send, batch, swaps: router });
  await mined(await swap.send(await swap.preview({ network: 'arbitrum', from: 0, sell: null, buy: USDC, amount: '0.02' })));
  for (const draft of [{ sell: null, buy: null, amount: '0.01' }, { sell: USDC, buy: MAINNET_USDC, amount: '20', oneTransaction: true }]) {
    const p = await swap.preview({ network: 'arbitrum', from: 0, ...draft, arrives: { network: 'ethereum', to: there } });
    expect(p).toMatchObject({ kind: 'public-swap', receiver: there.toLowerCase(), toChainId: 1, swap: { service: 'LI.FI', toNetwork: 'ethereum' } });
    const receipt = await mined(await swap.send(p));
    expect(receipt.status).toBe(1);
    const out = leaves(receipt);
    expect(out).toMatchObject({ to: there.toLowerCase(), token: draft.buy ?? MAINNET_WETH, refund: out.by === 'CCTP' ? null : me.toLowerCase() });
    expect(out.least >= BigInt(p.swap!.minOut)).toBe(true);
    expect(await num(USDC, 'allowance', [me, p.to])).toBe(0n);
    console.log(`${out.by}: ${draft.amount} ${p.symbol} to Ethereum gives ${out.least} or more (quote ${p.swap!.quote}), ${p.swap!.seconds} s, ${receipt.gasUsed} gas`);
  }
}, AGAIN);

const MAINNET_USDC = BUILT_IN_TOKENS[1]!.find((t) => t.symbol === 'USDC')!.address;
const MAINNET_WETH = BUILT_IN_TOKENS[1]!.find((t) => t.symbol === 'WETH')!.address;
const EVENTS = new Interface([
  'event FundsDeposited(bytes32 inputToken,bytes32 outputToken,uint256 inputAmount,uint256 outputAmount,uint256 indexed destinationChainId,uint256 indexed depositId,uint32 quoteTimestamp,uint32 fillDeadline,uint32 exclusivityDeadline,bytes32 indexed depositor,bytes32 recipient,bytes32 exclusiveRelayer,bytes message)',
  'event DepositForBurn(address indexed burnToken,uint256 amount,address indexed depositor,bytes32 mintRecipient,uint32 destinationDomain,bytes32 destinationTokenMessenger,bytes32 destinationCaller,uint256 maxFee,uint32 indexed minFinalityThreshold,bytes hookData)',
]);
/** What the bridge's own contract (Across's pool, Circle's messenger) wrote of what must arrive on Ethereum, not LI.FI's. */
const leaves = (receipt: TransactionReceipt) => {
  const event = receipt.logs.flatMap((l) => EVENTS.parseLog(l) ?? [])[0]!;
  const a = event.args;
  const short = (word: string) => (expect(word).toBe(zeroPadValue(`0x${word.slice(26)}`, 32)), `0x${word.slice(26)}`);
  if (event.name === 'FundsDeposited') {
    expect([a.destinationChainId, a.message]).toEqual([1n, '0x']);
    return { by: 'Across', to: short(a.recipient), token: short(a.outputToken), refund: short(a.depositor), least: a.outputAmount as bigint };
  }
  // Circle's number of Ethereum is 0.
  expect([a.burnToken.toLowerCase(), a.destinationDomain, a.hookData]).toEqual([USDC, 0n, '0x']);
  return { by: 'CCTP', to: short(a.mintRecipient), token: MAINNET_USDC, refund: null, least: (a.amount - a.maxFee) as bigint };
};

on('a private bridge at a one-time address, by each of the two bridges: what its contract must pay, to whom, and where a refund goes', async () => {
  const payer = funder.connect(chain);
  const receiver = Wallet.createRandom().address.toLowerCase();
  for (const [i, [name, sell, buy, amount]] of ([['across', WETH, null, parseEther('0.02')], ['polymer', USDC, MAINNET_USDC, 20_000_000n]] as const).entries()) {
    await renew();
    // Of the two, only this one.
    const one = createSwapRouter((url, init) => fetch(url.replace(name === 'across' ? '&allowBridges=polymer' : '&allowBridges=across', ''), init));
    const signer = oneTimeKeys(Wallet.createRandom().mnemonic!.phrase, CHAIN)(i);
    const from = signer.address.toLowerCase();
    if (sell === WETH) await mined((await payer.sendTransaction({ to: WETH, data: ERC20.encodeFunctionData('deposit'), value: amount })).hash);
    else {
      const r = await router.route({ chainId: CHAIN, sell: { token: null, decimals: 18 }, buy: { token: USDC, decimals: 6 }, amount: parseEther('0.02'), taker: funder.address.toLowerCase(), slippageBps: 100n, deadline: Math.floor(Date.now() / 1000) + 1200, services: SERVICES });
      expect((await mined((await payer.sendTransaction({ to: r.to, data: r.data, value: r.value })).hash)).status).toBe(1);
    }
    await mined((await payer.sendTransaction({ to: sell, data: ERC20.encodeFunctionData('transfer', [from, amount]) })).hash);
    const r = await one.route({ chainId: CHAIN, sell: { token: sell, decimals: sell === WETH ? 18 : 6 }, buy: { token: buy, decimals: buy ? 6 : 18 }, amount, taker: from, slippageBps: 100n, deadline: 0, services: ['LI.FI'], arrives: { chainId: 1, receiver } });
    const run = {
      networkName: 'Arbitrum',
      walletId: 'w',
      from,
      unshield: null,
      calls: [{ to: sell, data: ERC20.encodeFunctionData('approve', [r.to, amount]), value: 0n }, { to: r.to, data: r.data, value: 0n }],
      pay: null,
      shield: [{ token: sell, amount: null }],
    };
    const { call } = await buildRun(NetworkName.Arbitrum, chain, signer, run, [], OWN);
    const authorizationList = call.authorizationList.map(({ address, nonce, chainId, r, s, yParity }) => ({ address, nonce, chainId, signature: { r, s, yParity: yParity as 0 | 1 } }));
    const receipt = await mined((await payer.sendTransaction({ to: call.to, data: call.data, type: 4, gasLimit: 8_000_000n, authorizationList })).hash);
    expect(receipt.status).toBe(1);
    const out = leaves(receipt);
    expect(out).toMatchObject(name === 'across' ? { by: 'Across', to: receiver, token: MAINNET_WETH, refund: from } : { by: 'CCTP', to: receiver, token: MAINNET_USDC });
    expect(out.least >= r.least).toBe(true);
    expect([await held(sell, from), await num(sell, 'allowance', [from, r.to])]).toEqual([0n, 0n]);
    console.log(`${out.by}, private: ${amount} units to Ethereum give ${out.least} or more (quote ${r.quote}), ${r.seconds} s, ${receipt.gasUsed} gas`);
  }
}, AGAIN);
