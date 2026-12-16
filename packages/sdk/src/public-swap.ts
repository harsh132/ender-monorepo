import { Contract, Interface, getAddress } from 'ethers';

import type { AccountsService } from './accounts';
import type { BatchService } from './batch';
import type { NetworksState } from './networks';
import type { Store } from './ports';
import { providerFor } from './rpc';
import { SendError, fees, mapError, parseAmount, type SendPreview, type SendService, type SwapDetails } from './send';
import type { TokensState } from './tokens';
import { DEADLINE_S, ERC20, FRESH_S, NATIVE, PERMIT, PERMIT2, POOLS, QUOTER, ROUTER, SLIPPAGE_BPS, SWAPS, abi, v4Swap } from './uniswap';

/**
 * A public swap of a network's native currency and USDC, from a public address of the wallet, on
 * Uniswap v4 (`SWAPS`: the private swap's pools). The quote is the V4Quoter contract's, read on the
 * network's RPC: no quote service learns the trade (Ender's swap asked Symbiosis's API). The best of
 * the 0.05% and the 0.3% pools, with 1% slippage and a 20-minute deadline; a preview older than 15
 * minutes is not sent. USDC goes through Permit2: an `approve` of Permit2 and a Permit2 `approve`
 * of the router, each for exactly the amount and each a transaction of its own (`kind: 'approve'`),
 * then the swap; the next preview gives the next step, as a shield's approve does. The native
 * currency that a partial fill leaves in the router comes back to the address (SWEEP).
 *
 * With `oneTransaction`, USDC's two approves and the swap are one batch (`batch`): one transaction,
 * all or none, whose calls use both allowances whole. The address delegates to Simple7702Account
 * for it, and stays delegated.
 */

export type PublicSwapDraft = {
  network: string;
  /** The HD index of the address that sells, gets what it buys, and pays the gas. */
  from: number;
  /** USDC's address to sell USDC; null to sell the native currency. */
  sell: string | null;
  amount: string;
  /** USDC: both approves and the swap in one transaction, through the address's EIP-7702 account (it delegates, and stays delegated). */
  oneTransaction?: boolean;
};

export type PublicSwapService = {
  /** The next transaction of the swap: an approve while USDC is not yet allowed, else the swap. Throws a `SendError`. */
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
}: {
  networks: Store<NetworksState>;
  tokens: Store<TokensState>;
  accounts: Pick<AccountsService, 'signer'>;
  send: Pick<SendService, 'send'>;
  /** For `oneTransaction`. */
  batch?: Pick<BatchService, 'preview'>;
}): PublicSwapService => ({
  preview: async (draft) => {
    if (networks.getState().phase !== 'ready') throw new SendError('The network list is not open yet.', 'invalid');
    if (tokens.getState().phase !== 'ready') throw new SendError('The token list is not open yet.', 'invalid');
    const n = networks.getState().networks.find((m) => m.key === draft.network);
    if (!n) throw new SendError('That network is not in the list.', 'invalid');
    const venue = n.builtIn ? SWAPS[n.key] : undefined;
    if (!venue) throw new SendError('A swap does not run on that network.', 'invalid');
    const sell = draft.sell?.toLowerCase() ?? null;
    if (sell !== null && sell !== venue.usdc) throw new SendError(`Only ${n.nativeCurrency.symbol} and USDC can be swapped on ${n.shortName}.`, 'invalid');
    const usdc = tokens.getState().tokens.find((t) => t.chainId === n.chainId && t.address === venue.usdc);
    if (!usdc) throw new SendError('USDC is not in the list of this network.', 'invalid');
    const native = { ...n.nativeCurrency, builtIn: true };
    const sold = sell ? usdc : native;
    const bought = sell ? native : usdc;
    const amount = parseAmount(draft.amount, sold.decimals);
    const fromAddress = accounts.signer(draft.from).address;
    const zeroForOne = sell === null;
    const batched = sell !== null && draft.oneTransaction === true;
    if (batched && !batch) throw new SendError('A swap in one transaction needs batches, which this wallet does not have.', 'invalid');

    const provider = providerFor(n);
    try {
      let deadline = Math.floor(Date.now() / 1000) + DEADLINE_S;
      let kind: 'approve' | 'public-swap' = 'public-swap';
      let spender = getAddress(venue.router);
      let tx: { to: string; data: string; value: bigint };
      let details: SwapDetails | undefined;
      let left = 1;
      // No code at the address answers '0x': nothing held, nothing allowed.
      const read = async (data: string) => BigInt((await provider.call({ to: venue.usdc, data })).replace(/^0x$/, '0x0'));
      if (sell) {
        const held = await read(ALLOWANCE.encodeFunctionData('balanceOf', [fromAddress]));
        if (held < amount) throw new SendError(`There is not enough ${usdc.symbol} at this address.`, 'insufficient-funds');
      }
      // One transaction: its own approves, below.
      if (sell && !batched) {
        const toPermit2 = await read(ALLOWANCE.encodeFunctionData('allowance', [fromAddress, PERMIT2]));
        const permit = await provider.call({ to: PERMIT2, data: PERMIT2_ALLOWANCE.encodeFunctionData('allowance', [fromAddress, venue.usdc, venue.router]) });
        const [allowed, expiration] = permit === '0x' ? [0n, 0n] : (PERMIT2_ALLOWANCE.decodeFunctionResult('allowance', permit) as unknown as [bigint, bigint]);
        // Exactly the amount, each: a larger one (an earlier, bigger swap's) is set again to the amount,
        // so that nothing stays approved after this swap.
        const ready = allowed === amount && Number(expiration) >= Math.floor(Date.now() / 1000) + FRESH_S;
        if (toPermit2 !== amount) {
          kind = 'approve';
          left = ready ? 2 : 3;
          spender = getAddress(PERMIT2);
          tx = { to: getAddress(venue.usdc), data: ERC20.encodeFunctionData('approve', [PERMIT2, amount]), value: 0n };
        } else if (!ready) {
          // Permit2's allowance for the router, until this preview's deadline: none stays after it. An
          // earlier one serves while it outlasts the time in which a swap's preview may be sent (an
          // earlier preview's deadline is a little before this one's).
          kind = 'approve';
          left = 2;
          tx = { to: getAddress(PERMIT2), data: PERMIT.encodeFunctionData('approve', [venue.usdc, venue.router, amount, deadline]), value: 0n };
        } else {
          // Permit2 refuses the swap after its allowance ends: the swap's deadline is no later, so the
          // send's freshness check keeps its margin before the allowance's end too.
          deadline = Math.min(deadline, Number(expiration));
        }
      }
      if (kind === 'public-swap') {
        const quoter = new Contract(venue.quoter, QUOTER, provider);
        const quotes = await Promise.all(
          POOLS.map(async (pool) => {
            const key = { currency0: NATIVE, currency1: venue.usdc, fee: pool[0], tickSpacing: pool[1], hooks: NATIVE };
            const [out] = (await quoter.quoteExactInputSingle!.staticCall({ poolKey: key, zeroForOne, exactAmount: amount, hookData: '0x' }).catch(() => [0n])) as [bigint];
            return { pool, out };
          }),
        );
        const best = quotes.reduce((a, b) => (b.out > a.out ? b : a));
        if (best.out === 0n) throw new SendError('No Uniswap pool gave a quote for this swap.', 'invalid');
        const minOut = (best.out * (10_000n - SLIPPAGE_BPS)) / 10_000n;
        const input = v4Swap(venue.usdc, best.pool, zeroForOne, amount, minOut);
        // The native currency that a partial fill leaves in the router: back to the address.
        const sweep = abi.encode(['address', 'address', 'uint256'], [NATIVE, fromAddress, 0n]);
        tx = {
          to: getAddress(venue.router),
          data: zeroForOne ? ROUTER.encodeFunctionData('execute', ['0x1004', [input, sweep], deadline]) : ROUTER.encodeFunctionData('execute', ['0x10', [input], deadline]),
          value: zeroForOne ? amount : 0n,
        };
        details = { buy: sell ? null : venue.usdc, buySymbol: bought.symbol, buyDecimals: bought.decimals, quote: best.out.toString(), minOut: minOut.toString(), deadline, calls: [{ to: tx.to, data: tx.data, value: tx.value.toString() }], shield: [] };
      }
      if (batched) {
        // Each allowance exactly the amount, and both set to 0 after the swap: a partial fill takes
        // less than the amount (SETTLE_ALL pays what the swap owes), and nothing may stay allowed.
        // Permit2's expiration 0 is the block's time.
        const calls = [
          { to: getAddress(venue.usdc), data: ERC20.encodeFunctionData('approve', [PERMIT2, amount]), value: '0' },
          { to: getAddress(PERMIT2), data: PERMIT.encodeFunctionData('approve', [venue.usdc, venue.router, amount, deadline]), value: '0' },
          ...details!.calls,
          { to: getAddress(venue.usdc), data: ERC20.encodeFunctionData('approve', [PERMIT2, 0n]), value: '0' },
          { to: getAddress(PERMIT2), data: PERMIT.encodeFunctionData('approve', [venue.usdc, venue.router, 0n, 0]), value: '0' },
        ];
        const p = await batch!.preview({ network: n.key, from: draft.from, calls });
        return { ...p, kind: 'public-swap', to: getAddress(venue.router), token: sell, symbol: sold.symbol, builtIn: true, decimals: sold.decimals, amount: amount.toString(), swap: { ...details!, calls } };
      }
      const [{ maxFeePerGas, maxPriorityFeePerGas, gasPrice }, estimate, balance] = await Promise.all([fees(provider), provider.estimateGas({ from: fromAddress, ...tx! }), provider.getBalance(fromAddress)]);
      // 20% more, as for a payment: too low a limit fails and still costs the fee.
      const gasLimit = (estimate * 120n) / 100n;
      const maxFee = gasLimit * (maxFeePerGas ?? gasPrice!);
      if (balance < tx!.value + maxFee) {
        const sym = n.nativeCurrency.symbol;
        throw new SendError(sell ? `There is not enough ${sym} to pay the network fee.` : `There is not enough ${sym} for the amount and the network fee.`, 'insufficient-funds');
      }
      return {
        kind,
        network: n.key,
        chainId: n.chainId,
        from: draft.from,
        fromAddress: fromAddress.toLowerCase(),
        // An approve's spender (Permit2, or the router in Permit2); the router of the swap.
        to: spender,
        token: sell,
        symbol: sold.symbol,
        builtIn: true,
        decimals: sold.decimals,
        amount: amount.toString(),
        ...(kind === 'approve' ? { left } : {}),
        gasLimit: gasLimit.toString(),
        maxFeePerGas: maxFeePerGas?.toString() ?? null,
        maxPriorityFeePerGas: maxPriorityFeePerGas?.toString() ?? null,
        gasPrice: gasPrice?.toString() ?? null,
        maxFee: maxFee.toString(),
        call: { to: tx!.to, data: tx!.data, value: tx!.value.toString() },
        railgunFee: null,
        spend: null,
        ...(details ? { swap: details } : {}),
      };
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
