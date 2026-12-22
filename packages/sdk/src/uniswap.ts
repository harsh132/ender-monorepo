import { AbiCoder, Interface, solidityPacked } from 'ethers';

/**
 * Uniswap v4's contracts and the router's calls, for the private swap (`spend`) and the public one
 * (`publicSwap`): where no swap service runs (Sepolia), and when none answers (`SwapRouter`).
 */

/**
 * Uniswap v4 on each RAILGUN network. The pools trade the native currency and USDC; a quote asks each
 * pool and takes the best. Each address was read on chain on 2026-11-14 (code, and a quote of 0.01 of
 * the native currency).
 */
export const SWAPS: Readonly<Record<string, { router: string; quoter: string; usdc: string }>> = {
  ethereum: {
    router: '0x66a9893cc07d91d95644aedd05d03f95e1dba8af',
    quoter: '0x52f0e24d1c21c8a0cb1e5a5dd6198556bd9e1203',
    usdc: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
  },
  arbitrum: {
    router: '0xa51afafe0263b40edaef0df8781ea9aa03e381a3',
    quoter: '0x3972c00f7ed4885e145823eb7c655375d275a1c5',
    usdc: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
  },
  polygon: {
    router: '0x1095692a6237d83c6a72f3f5efedb9a670c49223',
    quoter: '0xb3d5c3dfc3a7aebff71895a7191796bffc2c81b9',
    usdc: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359',
  },
  // Read on 2026-12-22, with a quote of 0.01 BNB.
  bsc: {
    router: '0x1906c1d672b88cd1b9ac7593301ca990f94eae07',
    quoter: '0x9f75dd27d6664c475b90e105573e550ff69437b0',
    usdc: '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d',
  },
  sepolia: {
    router: '0x3a9d48ab9751398bbfa63ad67599bb04e4bdf98b',
    quoter: '0x61b3f2011a92d183c7dbadbda940a7555ccf9227',
    usdc: '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238',
  },
};
/** The fee tiers that a quote asks, with their tick spacing: 0.05% and 0.3%. */
export const POOLS = [
  [500, 10],
  [3000, 60],
] as const;
export const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
export const NATIVE = '0x0000000000000000000000000000000000000000';
/** The least that a swap may give, below its quote. */
export const SLIPPAGE_BPS = 100n;
/** The router refuses the swap after this. The time is in the calls, and the address that swaps signs them: no one can change it. */
export const DEADLINE_S = 20 * 60;
/** A preview older than this is not sent: its deadline is too near. */
export const FRESH_S = 15 * 60;

export const abi = AbiCoder.defaultAbiCoder();
export const QUOTER = ['function quoteExactInputSingle(((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey,bool zeroForOne,uint128 exactAmount,bytes hookData)) returns (uint256 amountOut, uint256 gasEstimate)'];
export const ROUTER = new Interface(['function execute(bytes commands, bytes[] inputs, uint256 deadline) payable']);
export const ERC20 = new Interface(['function approve(address spender, uint256 amount) returns (bool)', 'function transfer(address to, uint256 amount) returns (bool)']);
export const PERMIT = new Interface(['function approve(address token, address spender, uint160 amount, uint48 expiration)']);

/**
 * The router's V4_SWAP (0x10) input: SWAP_EXACT_IN_SINGLE (0x06), SETTLE_ALL (0x0c) and TAKE_ALL
 * (0x0f), on the pool of the native currency and USDC (Canon's `src/core/swap.ts`). SETTLE_ALL pays
 * only what the pool takes: after a partial fill, the rest of a native input stays in the router, so
 * the native swap ends with a SWEEP (0x04) of the router's native balance back to the address that swaps.
 */
export const v4Swap = (usdc: string, pool: readonly [number, number], zeroForOne: boolean, amountIn: bigint, minOut: bigint): string => {
  const actions = solidityPacked(['uint8', 'uint8', 'uint8'], [0x06, 0x0c, 0x0f]);
  const swap = abi.encode(
    ['tuple(tuple(address,address,uint24,int24,address),bool,uint128,uint128,bytes)'],
    [[[NATIVE, usdc, pool[0], pool[1], NATIVE], zeroForOne, amountIn, minOut, '0x']],
  );
  const settle = abi.encode(['address', 'uint256'], [zeroForOne ? NATIVE : usdc, amountIn]);
  const take = abi.encode(['address', 'uint256'], [zeroForOne ? usdc : NATIVE, minOut]);
  return abi.encode(['bytes', 'bytes[]'], [actions, [swap, settle, take]]);
};
