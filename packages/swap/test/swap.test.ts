// `bun test` in packages/swap: the choice between the services and the checks of their transactions,
// on scripted answers. The real services, on a fork: `fork.test.ts`.
import { expect, test } from 'bun:test';
import type { HttpFetch, SwapAsk } from '@ender/sdk';
import { Interface, ZeroHash } from 'ethers';

import { CONTRACTS, createSwapRouter } from '../src';

const ME = '0x1111111111111111111111111111111111111111';
const THEM = '0x2222222222222222222222222222222222222222';
const WETH = '0x82af49447d8a07e3bd95bd0d56f35241523fbab1';
const USDC = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

const KYBER = new Interface([
  'function swapSimpleMode(address caller,(address srcToken,address dstToken,address[] srcReceivers,uint256[] srcAmounts,address[] feeReceivers,uint256[] feeAmounts,address dstReceiver,uint256 amount,uint256 minReturnAmount,uint256 flags,bytes permit) desc,bytes executorData,bytes clientData) payable',
]);
const VELORA = new Interface([
  'function swapExactAmountIn(address executor,(address srcToken,address destToken,uint256 fromAmount,uint256 toAmount,uint256 quotedAmount,bytes32 metadata,address beneficiary) swapData,uint256 partnerAndFee,bytes permit,bytes executorData) payable',
]);
const LIFI = new Interface([
  ...['ERC20', 'Native'].map((out) => `function swapTokensMultipleV3ERC20To${out}(bytes32 transactionId,string integrator,string referrer,address receiver,uint256 minAmountOut,(address callTo,address approveTo,address sendingAssetId,address receivingAssetId,uint256 fromAmount,bytes callData,bool requiresDeposit)[] steps) payable`),
]);

type Made = { sell: string; buy: string; amount: bigint; receiver: string; least: bigint; to: string; value: string; flags?: bigint; quoted?: bigint; fee?: bigint; permit?: string; pays?: 'Native'; deposits?: boolean };
const good = (service: keyof typeof CONTRACTS, out: bigint): Made => ({ sell: WETH, buy: USDC, amount: 1000n, receiver: ME, least: (out * 99n) / 100n, to: CONTRACTS[service], value: '0' });
/** The services as a script: what each one pays (null: no route), and its transaction, changed by `bad`. */
const services = (pays: { kyber?: bigint | null; velora?: bigint | null; lifi?: bigint | null }, bad: Partial<Made> = {}, builds = true) => {
  const asked: { url: string; body: string }[] = [];
  const no = () => new Response('{}', { status: 404 });
  const answer = (url: string): Response => {
    const { host, pathname } = new URL(url);
    if (host === 'aggregator-api.kyberswap.com') {
      if (pays.kyber == null) return no();
      if (pathname.endsWith('/routes')) return Response.json({ data: { routeSummary: { amountOut: String(pays.kyber) } } });
      if (!builds) return no();
      const m = { ...good('KyberSwap', pays.kyber), ...bad };
      const data = KYBER.encodeFunctionData('swapSimpleMode', [ME, [m.sell, m.buy, [], [], [], [], m.receiver, m.amount, m.least, m.flags ?? 0n, '0x'], '0x', '0x']);
      return Response.json({ data: { data, routerAddress: m.to, transactionValue: m.value, amountOut: String(pays.kyber) } });
    }
    if (host === 'api.paraswap.io') {
      if (pays.velora == null) return no();
      // 0.01% of its own fee: what arrives is less than `destAmount`.
      const before = (pays.velora * 10_000n) / 9_999n;
      if (pathname === '/prices') return Response.json({ priceRoute: { destAmount: String(before), destAmountAfterFee: String(pays.velora) } });
      const m = { ...good('Velora', before), ...bad };
      return Response.json({ to: m.to, value: m.value, data: VELORA.encodeFunctionData('swapExactAmountIn', [THEM, [m.sell, m.buy, m.amount, m.least, m.quoted ?? before, ZeroHash, m.receiver], (BigInt(THEM) << 96n) | (1n << 95n) | (m.fee ?? 1n), m.permit ?? '0x', '0x']) });
    }
    if (pays.lifi == null) return no();
    const m = { ...good('LI.FI', pays.lifi), ...bad };
    const data = LIFI.encodeFunctionData(`swapTokensMultipleV3ERC20To${m.pays ?? 'ERC20'}`, [ZeroHash, 'x', '', m.receiver, m.least, [[THEM, THEM, m.sell, m.sell, m.amount, '0x', true], [THEM, THEM, m.sell, m.buy, m.amount, '0x', m.deposits ?? false]]]);
    return Response.json({ estimate: { toAmount: String(pays.lifi) }, transactionRequest: { to: m.to, value: m.value, data } });
  };
  const fetch: HttpFetch = async (url, init) => (asked.push({ url, body: init.body ?? '' }), answer(url));
  return { router: createSwapRouter(fetch, { timeoutMs: 50 }), asked, fetch };
};
const ask = (patch: Partial<SwapAsk> = {}): SwapAsk => ({ chainId: 42161, sell: { token: WETH, decimals: 18 }, buy: { token: USDC, decimals: 6 }, amount: 1000n, taker: ME, slippageBps: 100n, deadline: 2_000_000_000, services: Object.keys(CONTRACTS), ...patch });
/** The services that learned the address. */
const told = (asked: { url: string; body: string }[]) => asked.filter((a) => (a.url + a.body).includes(ME)).map((a) => new URL(a.url).host);

test('the service that gives the most makes the transaction, and only it learns the address', async () => {
  const a = services({ kyber: 50_000n, velora: 51_000n, lifi: 90_000n });
  expect(await a.router.route(ask())).toMatchObject({ service: 'Velora', quote: 51_000n, value: 0n });
  expect(told(a.asked)).toEqual(['api.paraswap.io']);
  const b = services({ kyber: 52_000n, velora: 51_000n, lifi: 90_000n });
  expect(await b.router.route(ask())).toMatchObject({ service: 'KyberSwap', quote: 52_000n, least: 51_480n });
  expect(told(b.asked)).toEqual(['aggregator-api.kyberswap.com']);
  // No prices that a market maker signs: they end in seconds.
  expect(b.asked.filter((a) => /excludeRFQ(Sources)?=true/.test(a.url)).length).toBe(2);
});

test('one that has no route, does not answer or makes no transaction does not stop the others; LI.FI is last', async () => {
  expect((await services({ kyber: null, velora: 1_000_000n }).router.route(ask())).service).toBe('Velora');
  expect((await services({ kyber: 52_000n, velora: 51_000n }, {}, false).router.route(ask())).service).toBe('Velora');
  const last = services({ lifi: 40_000n });
  expect(await last.router.route(ask())).toMatchObject({ service: 'LI.FI', quote: 40_000n, least: 39_600n });
  const { fetch } = services({ velora: 51_000n });
  const hung = createSwapRouter((url, init) => (url.includes('kyberswap') ? new Promise(() => {}) : fetch(url, init)), { timeoutMs: 50 });
  expect((await hung.route(ask())).service).toBe('Velora');
  await expect(services({}).router.route(ask())).rejects.toThrow('KyberSwap has no route for this swap (404).');
  // Only the asked ones.
  const only = services({ kyber: 52_000n, velora: 51_000n, lifi: 40_000n });
  expect((await only.router.route(ask({ services: ['LI.FI'] }))).service).toBe('LI.FI');
  expect(only.asked.length).toBe(1);
  expect(only.router.services(11155111)).toEqual([]);
  await expect(only.router.route(ask({ chainId: 11155111 }))).rejects.toThrow('No swap service runs on this network.');
});

test('a transaction that is not the asked swap is refused, from each service', async () => {
  const wrong: [Partial<Made>, string][] = [
    [{ to: THEM }, 'contract'],
    [{ sell: THEM }, 'token'],
    [{ buy: WETH }, 'token'],
    [{ amount: 1001n }, 'amount'],
    [{ value: '1' }, 'amount'],
    [{ receiver: THEM }, 'receiver'],
    [{ least: 1n }, 'least result'],
  ];
  for (const [pays, name] of [[{ kyber: 50_000n }, 'KyberSwap'], [{ velora: 50_000n }, 'Velora'], [{ lifi: 50_000n }, 'LI.FI']] as const) {
    expect((await services(pays).router.route(ask({ services: [name] }))).service).toBe(name);
    for (const [bad, what] of wrong) await expect(services(pays, bad).router.route(ask({ services: [name] }))).rejects.toThrow(`${name} gave a transaction with another ${what}.`);
  }
  // Velora takes its fee after its contract compared the result: 2% of it, or all above a low quote in the call.
  for (const [bad, what] of [[{ fee: 200n }, 'least result'], [{ quoted: 1n }, 'quote'], [{ permit: '0x01' }, 'kind of call']] as const) {
    await expect(services({ velora: 50_000n }, bad).router.route(ask({ services: ['Velora'] }))).rejects.toThrow(`Velora gave a transaction with another ${what}.`);
  }
  // LI.FI: the function that pays the native currency out, and a step that takes one more token from the address.
  for (const [bad, what] of [[{ pays: 'Native' }, 'kind of call'], [{ deposits: true }, 'deposit']] as const) {
    await expect(services({ lifi: 50_000n }, bad).router.route(ask({ services: ['LI.FI'] }))).rejects.toThrow(`LI.FI gave a transaction with another ${what}.`);
  }
  // A swap that may sell less than the amount.
  await expect(services({ kyber: 50_000n }, { flags: 1n }).router.route(ask({ services: ['KyberSwap'] }))).rejects.toThrow('another kind of call');
});

test('the native currency is sold as the value of the transaction', async () => {
  const native = { ...ask({ services: ['KyberSwap'] }), sell: { token: null, decimals: 18 } };
  expect(await services({ kyber: 50_000n }, { sell: NATIVE, value: '1000' }).router.route(native)).toMatchObject({ value: 1000n });
  await expect(services({ kyber: 50_000n }, { sell: NATIVE, value: '0' }).router.route(native)).rejects.toThrow('another amount');
});
