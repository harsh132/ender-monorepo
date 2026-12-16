import { Contract, Interface, getAddress, isError } from 'ethers';

import type { AccountsService } from './accounts';
import type { BatchService } from './batch';
import { RAILGUN_WRAPPED, type NetworksState } from './networks';
import type { Store } from './ports';
import { providerFor } from './rpc';
import { SendError, checksummed, fees, mapError, parseAmount, type SendPreview, type SendService, type SwapDetails } from './send';
import type { ShieldService } from './shield';
import { checkedRoute, takesNative, type SwapRouter } from './swap-router';
import type { TokensState } from './tokens';
import { DEADLINE_S, ERC20, FRESH_S, NATIVE, PERMIT, PERMIT2, POOLS, QUOTER, ROUTER, SLIPPAGE_BPS, SWAPS, abi, v4Swap } from './uniswap';

/**
 * A public swap from a public address of the wallet, with 1% slippage and a 20-minute deadline; a
 * preview older than 15 minutes is not sent. The best route of the host's swap services (`SwapRouter`)
 * runs it: an `approve` of the service's contract for exactly the amount, then the swap. A contract that
 * has the exact allowance already (the step before) is asked first, so that no second approve comes.
 *
 * Where no service runs (Sepolia), and when none has a route, the native currency and USDC swap on
 * Uniswap v4 (`SWAPS`: the private swap's pools), quoted by the V4Quoter contract on the network's
 * RPC. The best of the 0.05% and the 0.3% pools. USDC goes through Permit2: an `approve` of Permit2 and
 * a Permit2 `approve` of the router, then the swap. The native currency that a partial fill leaves in
 * the router comes back to the address (SWEEP).
 *
 * Each approve is a transaction of its own (`kind: 'approve'`); the next preview gives the next step,
 * as a shield's approve does. With `oneTransaction`, the approves and the swap are one batch (`batch`):
 * one transaction, all or none, whose calls use the allowances whole. The address delegates to
 * Simple7702Account for it, and stays delegated. `into: 'private'` is such a batch too, with RAILGUN's
 * shield at its end, from the address itself: through RAILGUN's shared relay contract, a deposit that
 * RAILGUN refuses could not go back to the address.
 *
 * A bridge (`arrives`) is the same with a service that pays out on another network: the approve, then the
 * service's contract takes the token. What cannot arrive comes back to the address.
 */

export type PublicSwapDraft = {
  network: string;
  /** The HD index of the address that sells, gets what it buys, and pays the gas. */
  from: number;
  /** What is sold and bought: null for the native currency. No `buy`: USDC for the native currency, else the native currency. */
  sell: string | null;
  buy?: string | null;
  amount: string;
  /**
   * `private`: what the swap gives goes into the wallet's own private balance, in the same transaction
   * (a batch): exactly the least result, as RAILGUN's contract takes an amount that is signed now. What
   * the swap gives above it stays at the address. The native currency arrives as its wrapped token.
   */
  into?: 'private';
  /** A bridge: the result arrives on another network (its key), at this 0x address. `buy` is then a token of that network. */
  arrives?: { network: string; to: string };
  /** A token: its approves and the swap in one transaction, through the address's EIP-7702 account (it delegates, and stays delegated). */
  oneTransaction?: boolean;
};

export type PublicSwapService = {
  /** The next transaction of the swap: an approve while the token is not yet allowed, else the swap. Throws a `SendError`. */
  preview(draft: PublicSwapDraft): Promise<SendPreview>;
  /** Signs, records and broadcasts the preview through `send`; a swap's preview must be fresh. Gives the hash. */
  send(preview: SendPreview): Promise<string>;
};

const ALLOWANCE = new Interface([
  'function allowance(address owner, address spender) view returns (uint256)',
  'function balanceOf(address owner) view returns (uint256)',
]);
const PERMIT2_ALLOWANCE = new Interface(['function allowance(address user, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)']);

export const createPublicSwap = ({
  networks,
  tokens,
  accounts,
  send,
  batch,
  swaps,
  shield,
}: {
  networks: Store<NetworksState>;
  tokens: Store<TokensState>;
  accounts: Pick<AccountsService, 'signer'>;
  send: Pick<SendService, 'send'>;
  /** For `oneTransaction` and `into`. */
  batch?: Pick<BatchService, 'preview'>;
  /** The swap services. */
  swaps?: SwapRouter;
  /** For `into`. */
  shield?: Pick<ShieldService, 'callOf'>;
}): PublicSwapService => ({
  preview: async (draft) => {
    if (networks.getState().phase !== 'ready') throw new SendError('The network list is not open yet.', 'invalid');
    if (tokens.getState().phase !== 'ready') throw new SendError('The token list is not open yet.', 'invalid');
    const n = networks.getState().networks.find((m) => m.key === draft.network);
    if (!n) throw new SendError('That network is not in the list.', 'invalid');
    const venue = n.builtIn ? SWAPS[n.key] : undefined;
    const far = draft.arrives ? networks.getState().networks.find((m) => m.key === draft.arrives!.network) : undefined;
    if (draft.arrives && (!far || draft.into)) throw new SendError('That network is not in the list.', 'invalid');
    const services = swaps?.services(n.chainId, far?.chainId) ?? [];
    if (far ? !services.length : !venue && !services.length) throw new SendError(far ? `Money cannot go from ${n.shortName} to ${far.shortName} yet.` : 'A swap does not run on that network.', 'invalid');
    const receiver = draft.arrives ? checksummed(draft.arrives.to).toLowerCase() : draft.into;
    const sell = draft.sell?.toLowerCase() ?? null;
    const buy = draft.buy === undefined ? (sell === null && venue ? venue.usdc : null) : (draft.buy?.toLowerCase() ?? null);
    const into = draft.into === 'private';
    // Into the private balance, the native currency is its wrapped token.
    const got = into ? (buy ?? RAILGUN_WRAPPED[n.key] ?? null) : buy;
    // The pools give ETH, not WETH: they serve USDC only into the private balance.
    const pool = !!venue && !far && ((sell === null && buy === venue.usdc) || (!into && sell === venue.usdc && buy === null));
    if (!services.length && !pool) throw new SendError(`Only ${n.nativeCurrency.symbol} and USDC can be swapped on ${n.shortName}.`, 'invalid');
    if (!far && (sell === buy || (into && (sell ?? RAILGUN_WRAPPED[n.key]) === got))) throw new SendError('A swap needs two different tokens.', 'invalid');
    if (into && (!got || !shield)) throw new SendError('RAILGUN does not run on that network.', 'invalid');
    const assetOf = (token: string | null, on = n) => {
      const asset = token ? tokens.getState().tokens.find((t) => t.chainId === on.chainId && t.address === token) : { ...on.nativeCurrency, builtIn: true };
      if (!asset) throw new SendError('That token is not in the list of this network.', 'invalid');
      return asset;
    };
    const sold = assetOf(sell);
    const bought = assetOf(buy, far);
    const amount = parseAmount(draft.amount, sold.decimals);
    const fromAddress = accounts.signer(draft.from).address;
    if (far && buy === null) await takesNative(far, receiver!);
    const batched = into || (sell !== null && draft.oneTransaction === true);
    if (batched && !batch) throw new SendError('A swap in one transaction needs batches, which this wallet does not have.', 'invalid');

    const provider = providerFor(n);
    /** One transaction of the swap. `to`: an approve's spender, or the contract of the swap. `allowed`: what an approve allows; `left`: the transactions that are left, this one too. */
    type Step = { to: string; tx: { to: string; data: string; value: bigint }; allowed?: bigint; left?: number; details?: SwapDetails };
    const detailsOf = (service: string, quote: bigint, minOut: bigint, deadline: number, calls: SwapDetails['calls']): SwapDetails => ({
      service,
      buy,
      buySymbol: bought.symbol,
      buyDecimals: bought.decimals,
      quote: quote.toString(),
      minOut: minOut.toString(),
      deadline,
      calls,
      shield: [],
    });
    /** Exactly `amount` of what the swap gave, from the address itself into the private balance. */
    const shielded = async (amount: bigint): Promise<SwapDetails['calls']> => {
      if (!into) return [];
      const c = await shield!.callOf({ network: n.key, from: draft.from, token: got!, amount });
      return [...(await approves(got!, c.to, amount)), c].map(callOf);
    };
    const callOf = (tx: Step['tx']) => ({ to: tx.to, data: tx.data, value: tx.value.toString() });
    // No code at the address answers '0x': nothing held, nothing allowed.
    const read = async (data: string, token = sell!) => BigInt((await provider.call({ to: token, data })).replace(/^0x$/, '0x0'));
    const allowance = (spender: string, token = sell!) => read(ALLOWANCE.encodeFunctionData('allowance', [fromAddress, spender]), token);
    const approve = (spender: string, value: bigint, token = sell!) => ({ to: getAddress(token), data: ERC20.encodeFunctionData('approve', [spender, value]), value: 0n });
    /** In one transaction: exactly `amount`. USDT and some others refuse a change from one non-zero allowance to another: 0 first. */
    const approves = async (token: string, spender: string, amount: bigint) => [...((await allowance(spender, token)) > 0n ? [approve(spender, 0n, token)] : []), approve(spender, amount, token)];

    /** The next step by the best route of these services. */
    const routed = async (names: string[]): Promise<Step> => {
      const deadline = Math.floor(Date.now() / 1000) + DEADLINE_S;
      const r = await checkedRoute(swaps!, { chainId: n.chainId, sell: { token: sell, decimals: sold.decimals }, buy: { token: got, decimals: bought.decimals }, amount, taker: fromAddress.toLowerCase(), slippageBps: SLIPPAGE_BPS, deadline, services: names, ...(far ? { arrives: { chainId: far.chainId, receiver: receiver! } } : {}) });
      const tx = { to: getAddress(r.to), data: r.data, value: r.value };
      if (sell && !batched) {
        const allowed = await allowance(r.to);
        // Exactly the amount, so that nothing stays approved after this swap.
        if (allowed !== amount) {
          const step = { to: tx.to, tx: approve(tx.to, amount), allowed: amount, left: 2 };
          if (allowed === 0n) return step;
          // USDT and some others refuse a change from one non-zero allowance to another: 0 first.
          const refused = await provider.estimateGas({ from: fromAddress, ...step.tx }).then(
            () => false,
            (e: unknown) => {
              if (isError(e, 'CALL_EXCEPTION')) return true;
              throw e;
            },
          );
          return refused ? { to: tx.to, tx: approve(tx.to, 0n), allowed: 0n, left: 3 } : step;
        }
      }
      const calls = [...(batched && sell ? [...(await approves(sell, tx.to, amount)), tx, approve(tx.to, 0n)] : [tx]).map(callOf), ...(await shielded(r.least))];
      return { to: tx.to, tx, details: { ...detailsOf(r.service, r.quote, r.least, deadline, calls), ...(far ? { toNetwork: far.key, ...(r.seconds ? { seconds: r.seconds } : {}) } : {}) } };
    };

    /** The next step on Uniswap's pools of the native currency and USDC. */
    const pooled = async (): Promise<Step> => {
      const { router, quoter: at, usdc } = venue!;
      let deadline = Math.floor(Date.now() / 1000) + DEADLINE_S;
      const permit = (value: bigint, until: number) => ({ to: getAddress(PERMIT2), data: PERMIT.encodeFunctionData('approve', [usdc, router, value, until]), value: 0n });
      // One transaction: its own approves, below.
      if (sell && !batched) {
        const toPermit2 = await allowance(PERMIT2);
        const held = await provider.call({ to: PERMIT2, data: PERMIT2_ALLOWANCE.encodeFunctionData('allowance', [fromAddress, usdc, router]) });
        const [allowed, expiration] = held === '0x' ? [0n, 0n] : (PERMIT2_ALLOWANCE.decodeFunctionResult('allowance', held) as unknown as [bigint, bigint]);
        // Exactly the amount, each: a larger one (an earlier, bigger swap's) is set again to the amount,
        // so that nothing stays approved after this swap.
        const ready = allowed === amount && Number(expiration) >= Math.floor(Date.now() / 1000) + FRESH_S;
        if (toPermit2 !== amount) return { to: getAddress(PERMIT2), tx: approve(PERMIT2, amount), allowed: amount, left: ready ? 2 : 3 };
        // Permit2's allowance for the router, until this preview's deadline: none stays after it. An
        // earlier one serves while it outlasts the time in which a swap's preview may be sent (an
        // earlier preview's deadline is a little before this one's).
        if (!ready) return { to: getAddress(router), tx: permit(amount, deadline), allowed: amount, left: 2 };
        // Permit2 refuses the swap after its allowance ends: the swap's deadline is no later, so the
        // send's freshness check keeps its margin before the allowance's end too.
        deadline = Math.min(deadline, Number(expiration));
      }
      const zeroForOne = sell === null;
      const quoter = new Contract(at, QUOTER, provider);
      const quotes = await Promise.all(
        POOLS.map(async (pool) => {
          const key = { currency0: NATIVE, currency1: usdc, fee: pool[0], tickSpacing: pool[1], hooks: NATIVE };
          const [out] = (await quoter.quoteExactInputSingle!.staticCall({ poolKey: key, zeroForOne, exactAmount: amount, hookData: '0x' }).catch(() => [0n])) as [bigint];
          return { pool, out };
        }),
      );
      const best = quotes.reduce((a, b) => (b.out > a.out ? b : a));
      if (best.out === 0n) throw new SendError('No Uniswap pool gave a quote for this swap.', 'invalid');
      const minOut = (best.out * (10_000n - SLIPPAGE_BPS)) / 10_000n;
      const input = v4Swap(usdc, best.pool, zeroForOne, amount, minOut);
      // The native currency that a partial fill leaves in the router: back to the address.
      const sweep = abi.encode(['address', 'address', 'uint256'], [NATIVE, fromAddress, 0n]);
      const tx = {
        to: getAddress(router),
        data: zeroForOne ? ROUTER.encodeFunctionData('execute', ['0x1004', [input, sweep], deadline]) : ROUTER.encodeFunctionData('execute', ['0x10', [input], deadline]),
        value: zeroForOne ? amount : 0n,
      };
      // Each allowance exactly the amount, and both set to 0 after the swap: a partial fill takes
      // less than the amount (SETTLE_ALL pays what the swap owes), and nothing may stay allowed.
      // Permit2's expiration 0 is the block's time.
      const calls = [...(batched && sell ? [approve(PERMIT2, amount), permit(amount, deadline), tx, approve(PERMIT2, 0n), permit(0n, 0)] : [tx]).map(callOf), ...(await shielded(minOut))];
      return { to: tx.to, tx, details: detailsOf('Uniswap', best.out, minOut, deadline, calls) };
    };

    const common = { to: '', token: sell, symbol: sold.symbol, builtIn: sold.builtIn, decimals: sold.decimals, buy, ...(receiver ? { receiver } : {}), ...(far ? { toChainId: far.chainId } : {}) };
    /** A step, estimated and priced. */
    const priced = async (step: Step): Promise<SendPreview> => {
      const { tx, details } = step;
      if (batched) {
        const p = await batch!.preview({ network: n.key, from: draft.from, calls: details!.calls });
        return { ...p, ...common, kind: 'public-swap', to: step.to, amount: amount.toString(), swap: details };
      }
      const [{ maxFeePerGas, maxPriorityFeePerGas, gasPrice }, estimate, balance] = await Promise.all([fees(provider), provider.estimateGas({ from: fromAddress, ...tx }), provider.getBalance(fromAddress)]);
      // 20% more, as for a payment: too low a limit fails and still costs the fee.
      const gasLimit = (estimate * 120n) / 100n;
      const maxFee = gasLimit * (maxFeePerGas ?? gasPrice!);
      if (balance < tx.value + maxFee) {
        const sym = n.nativeCurrency.symbol;
        throw new SendError(sell ? `There is not enough ${sym} to pay the network fee.` : `There is not enough ${sym} for the amount and the network fee.`, 'insufficient-funds');
      }
      return {
        ...common,
        kind: details ? 'public-swap' : 'approve',
        network: n.key,
        chainId: n.chainId,
        from: draft.from,
        fromAddress: fromAddress.toLowerCase(),
        to: step.to,
        // An approve's amount is its allowance: 0 for a reset.
        amount: (step.allowed ?? amount).toString(),
        ...(step.left ? { left: step.left } : {}),
        gasLimit: gasLimit.toString(),
        maxFeePerGas: maxFeePerGas?.toString() ?? null,
        maxPriorityFeePerGas: maxPriorityFeePerGas?.toString() ?? null,
        gasPrice: gasPrice?.toString() ?? null,
        maxFee: maxFee.toString(),
        call: callOf(tx),
        railgunFee: null,
        spend: null,
        ...(details ? { swap: details } : {}),
      };
    };
    /** The services, then without the one that fails, then the pools. */
    const next = async (names: string[]): Promise<SendPreview> => {
      if (!names.length) return priced(await pooled());
      let service = '';
      try {
        const step = await routed(names);
        service = services.find((x) => x.contract.toLowerCase() === step.to.toLowerCase())!.name;
        return await priced(step);
      } catch (e) {
        const others = service ? names.filter((x) => x !== service) : [];
        // Too little for the amount or for the network fee is so with each service.
        if ((e instanceof SendError && e.kind === 'insufficient-funds') || (!others.length && !pool)) throw e;
        return next(others);
      }
    };
    try {
      if (sell && (await read(ALLOWANCE.encodeFunctionData('balanceOf', [fromAddress]))) < amount) throw new SendError(`There is not enough ${sold.symbol} at this address.`, 'insufficient-funds');
      const names = services.map((x) => x.name);
      if (sell && !batched) {
        const ready = await Promise.all(services.map(async (x) => ((await allowance(x.contract)) === amount ? [x.name] : [])));
        // The one that the last step approved. When it has no route any more, each one is asked again.
        const first = ready.flat();
        if (first.length) {
          const p = await routed(first).then(priced).catch(() => null);
          if (p) return p;
        }
      }
      return await next(names);
    } catch (e) {
      throw mapError(e);
    } finally {
      provider.destroy();
    }
  },
  send: async (p) => {
    if (p.kind !== 'approve' && p.kind !== 'public-swap') throw new SendError('That preview is no public swap.', 'invalid');
    // The router refuses the swap after its deadline: an old preview is quoted again first.
    if (p.kind === 'public-swap' && (!p.swap || Date.now() / 1000 > p.swap.deadline - (DEADLINE_S - FRESH_S))) throw new SendError('The quote is too old. Preview the swap again.', 'invalid');
    return send.send(p);
  },
});
