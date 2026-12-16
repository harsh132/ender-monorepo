/**
 * Where a swap runs best: KyberSwap, Velora (ParaSwap) and LI.FI behind the SDK's one interface
 * (`SwapRouter`). KyberSwap and Velora give a price with no address, at the same time; only the best
 * one gets the address, for its transaction. LI.FI needs the address for its price and takes 0.25%,
 * so it is asked only when the other two fail. No service needs a key. No prices that a market maker
 * signs (RFQ): they end in seconds, and a review or a proof takes longer.
 *
 * Each service has one contract, the same on each network, and its transaction is decoded here: the
 * contract, the two tokens, the amount, the receiver and the least result must be the asked ones.
 */
import type { HttpFetch, SwapAsk, SwapRoute, SwapRouter } from '@ender/sdk';
import { Interface, getAddress } from 'ethers';

/** The contract that a service's swaps call, and that takes the sold token. Each was read on the three networks on 2026-12-16. */
export const CONTRACTS = {
  KyberSwap: '0x6131b5fae19ea4f9d964eac0408e4408b66337b5',
  Velora: '0x6a000f20005980200259b80c5102003040001068',
  'LI.FI': '0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae',
} as const;
type Service = keyof typeof CONTRACTS;

/** KyberSwap's names of the networks: Ender's mainnets. */
const CHAINS: Readonly<Record<number, string>> = { 1: 'ethereum', 137: 'polygon', 42161: 'arbitrum' };

/** How KyberSwap and Velora write the native currency; LI.FI writes the zero address. */
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const ZERO = '0x0000000000000000000000000000000000000000';

/** One answer takes this long at most. */
const TIMEOUT_MS = 20_000;

const DESC =
  '(address srcToken,address dstToken,address[] srcReceivers,uint256[] srcAmounts,address[] feeReceivers,uint256[] feeAmounts,address dstReceiver,uint256 amount,uint256 minReturnAmount,uint256 flags,bytes permit) desc';
const KYBER = new Interface([
  `function swap((address callTarget,address approveTarget,bytes targetData,${DESC},bytes clientData) execution) payable`,
  `function swapSimpleMode(address caller,${DESC},bytes executorData,bytes clientData) payable`,
]);
/** KyberSwap's flag for a swap that may sell less than the amount. */
const PARTIAL_FILL = 1n;
const VELORA = new Interface([
  'function swapExactAmountIn(address executor,(address srcToken,address destToken,uint256 fromAmount,uint256 toAmount,uint256 quotedAmount,bytes32 metadata,address beneficiary) swapData,uint256 partnerAndFee,bytes permit,bytes executorData) payable',
]);
/** The part of `partnerAndFee` that is the fee, in parts of 10 000. */
const VELORA_FEE = 0x3fffn;
const STEP = '(address callTo,address approveTo,address sendingAssetId,address receivingAssetId,uint256 fromAmount,bytes callData,bool requiresDeposit)';
const LIFI_HEAD = 'bytes32 transactionId,string integrator,string referrer,address receiver,uint256 minAmountOut';
const LIFI = new Interface(
  ['ERC20ToERC20', 'ERC20ToNative', 'NativeToERC20'].flatMap((pair) => [`function swapTokensSingleV3${pair}(${LIFI_HEAD},${STEP} step) payable`, `function swapTokensMultipleV3${pair}(${LIFI_HEAD},${STEP}[] steps) payable`]),
);

/** A service's price, and its transaction for the address. */
type Offer = { service: Service; out: bigint; build(): Promise<SwapRoute> };

const same = (a: unknown, b: string): boolean => String(a).toLowerCase() === b.toLowerCase();

/** A transaction that does not do what the wallet asked is not used. */
const must = (ok: boolean, service: Service, what: string): void => {
  if (!ok) throw new Error(`${service} gave a transaction with another ${what}.`);
};

export const createSwapRouter = (fetch: HttpFetch, { timeoutMs = TIMEOUT_MS }: { timeoutMs?: number } = {}): SwapRouter => {
  const json = async <T>(service: Service, url: string, body?: unknown): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error(`${service} did not answer.`)), timeoutMs)));
    const asked = async (): Promise<T> => {
      const res = await fetch(url, body === undefined ? { method: 'GET', headers: {} } : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (!res.ok) throw new Error(`${service} has no route for this swap (${res.status}).`);
      return (await res.json()) as T;
    };
    try {
      return await Promise.race([asked(), late]);
    } finally {
      clearTimeout(timer);
    }
  };

  /** A route from its decoded parts, after the checks that are the same for each service. */
  const routeOf = (ask: SwapAsk, service: Service, tx: { to: string; data: string; value: unknown }, quote: bigint, d: { sell: unknown; buy: unknown; amount: bigint; receiver: unknown; least: bigint }, native: string): SwapRoute => {
    must(same(tx.to, CONTRACTS[service]), service, 'contract');
    must(same(d.sell, ask.sell.token ?? native) && same(d.buy, ask.buy.token ?? native), service, 'token');
    must(d.amount === ask.amount && BigInt(String(tx.value)) === (ask.sell.token === null ? ask.amount : 0n), service, 'amount');
    must(same(d.receiver, ask.taker), service, 'receiver');
    // One part in 1000 of room: each service rounds, and takes its fee, in its own way.
    const floor = (quote * (10_000n - ask.slippageBps) * 999n) / 10_000_000n;
    must(quote > 0n && d.least > 0n && d.least >= floor, service, 'least result');
    return { service, to: getAddress(CONTRACTS[service]), data: tx.data, value: BigInt(String(tx.value)), quote, least: d.least };
  };

  const kyber = async (ask: SwapAsk): Promise<Offer> => {
    const base = `https://aggregator-api.kyberswap.com/${CHAINS[ask.chainId]}/api/v1`;
    const [sell, buy] = [ask.sell.token ?? NATIVE, ask.buy.token ?? NATIVE];
    const { data } = await json<{ data: { routeSummary: { amountOut: string } } }>('KyberSwap', `${base}/routes?tokenIn=${sell}&tokenOut=${buy}&amountIn=${ask.amount}&excludeRFQSources=true`);
    return {
      service: 'KyberSwap',
      out: BigInt(data.routeSummary.amountOut),
      build: async () => {
        const body = { routeSummary: data.routeSummary, sender: ask.taker, recipient: ask.taker, slippageTolerance: Number(ask.slippageBps), deadline: ask.deadline };
        const { data: made } = await json<{ data: { data: string; routerAddress: string; transactionValue: string; amountOut: string } }>('KyberSwap', `${base}/route/build`, body);
        const call = KYBER.parseTransaction({ data: made.data });
        const desc = call?.name === 'swap' ? call.args.execution.desc : call?.args.desc;
        must(!!desc && desc.feeReceivers.length === 0 && (desc.flags & PARTIAL_FILL) === 0n, 'KyberSwap', 'kind of call');
        return routeOf(ask, 'KyberSwap', { to: made.routerAddress, data: made.data, value: made.transactionValue }, BigInt(made.amountOut), { sell: desc.srcToken, buy: desc.dstToken, amount: desc.amount, receiver: desc.dstReceiver, least: desc.minReturnAmount }, NATIVE);
      },
    };
  };

  const velora = async (ask: SwapAsk): Promise<Offer> => {
    const pair = { srcToken: ask.sell.token ?? NATIVE, destToken: ask.buy.token ?? NATIVE, srcDecimals: ask.sell.decimals, destDecimals: ask.buy.decimals };
    const query = new URLSearchParams({ ...pair, srcDecimals: String(pair.srcDecimals), destDecimals: String(pair.destDecimals), amount: String(ask.amount), side: 'SELL', network: String(ask.chainId), version: '6.2', includeContractMethods: 'swapExactAmountIn', excludeRFQ: 'true' });
    const { priceRoute } = await json<{ priceRoute: { destAmount: string; destAmountAfterFee?: string } }>('Velora', `https://api.paraswap.io/prices?${query}`);
    const after = BigInt(priceRoute.destAmountAfterFee ?? priceRoute.destAmount);
    return {
      service: 'Velora',
      out: after,
      build: async () => {
        const body = { ...pair, srcAmount: String(ask.amount), slippage: Number(ask.slippageBps), priceRoute, userAddress: ask.taker, receiver: ask.taker, deadline: ask.deadline };
        // With no checks of the balance and the allowance: the address has neither yet.
        const tx = await json<{ to: string; data: string; value: string }>('Velora', `https://api.paraswap.io/transactions/${ask.chainId}?ignoreChecks=true`, body);
        const call = VELORA.parseTransaction({ data: tx.data })?.args;
        must(!!call && call.permit === '0x', 'Velora', 'kind of call');
        const d = call!.swapData;
        // Its contract compares the result with the least before its own fee, then keeps the fee, or what is above the quote in the call, and one unit.
        must(d.quotedAmount >= d.toAmount, 'Velora', 'quote');
        const fee = call!.partnerAndFee & VELORA_FEE;
        return routeOf(ask, 'Velora', tx, after, { sell: d.srcToken, buy: d.destToken, amount: d.fromAmount, receiver: d.beneficiary, least: (d.toAmount * (10_000n - fee)) / 10_000n - 1n }, NATIVE);
      },
    };
  };

  /** Its price is its transaction: one request, with the address. */
  const lifi = async (ask: SwapAsk): Promise<SwapRoute> => {
    const query = new URLSearchParams({
      fromChain: String(ask.chainId),
      toChain: String(ask.chainId),
      fromToken: ask.sell.token ?? ZERO,
      toToken: ask.buy.token ?? ZERO,
      fromAmount: String(ask.amount),
      fromAddress: ask.taker,
      slippage: String(Number(ask.slippageBps) / 10_000),
    });
    const { estimate, transactionRequest: tx } = await json<{ estimate: { toAmount: string }; transactionRequest: { to: string; data: string; value: string } }>('LI.FI', `https://li.quest/v1/quote?${query}`);
    const call = LIFI.parseTransaction({ data: tx.data });
    must(!!call, 'LI.FI', 'kind of call');
    // The contract pays out the native currency or a token by the function's name, not by the steps.
    must(call!.name.endsWith(`${ask.sell.token ? 'ERC20' : 'Native'}To${ask.buy.token ? 'ERC20' : 'Native'}`), 'LI.FI', 'kind of call');
    const { receiver, minAmountOut, step, steps: list } = call!.args.toObject();
    const steps = step ? [step] : [...list];
    // Each step with a deposit takes a token from the address: only the first one, which is the sold token.
    must(steps.slice(1).every((s) => !s.requiresDeposit), 'LI.FI', 'deposit');
    return routeOf(ask, 'LI.FI', tx, BigInt(estimate.toAmount), { sell: steps[0].sendingAssetId, buy: steps.at(-1).receivingAssetId, amount: steps[0].fromAmount, receiver, least: minAmountOut }, ZERO);
  };

  return {
    services: (chainId) => (CHAINS[chainId] ? Object.entries(CONTRACTS).map(([name, contract]) => ({ name, contract })) : []),
    route: async (ask) => {
      if (!CHAINS[ask.chainId]) throw new Error('No swap service runs on this network.');
      const errors: unknown[] = [];
      const prices = [...(ask.services.includes('KyberSwap') ? [kyber(ask)] : []), ...(ask.services.includes('Velora') ? [velora(ask)] : [])];
      const offers = (await Promise.allSettled(prices)).flatMap((p) => (p.status === 'fulfilled' ? [p.value] : (errors.push(p.reason), [])));
      // ponytail: by what arrives, without the gas of the two routes; take it off when the prices of the network fee are at hand here.
      for (const offer of offers.sort((a, b) => (b.out > a.out ? 1 : b.out < a.out ? -1 : 0))) {
        try {
          return await offer.build();
        } catch (e) {
          errors.push(e);
        }
      }
      if (ask.services.includes('LI.FI')) {
        try {
          return await lifi(ask);
        } catch (e) {
          errors.push(e);
        }
      }
      throw errors[0] ?? new Error('No swap service was asked.');
    },
  };
};
