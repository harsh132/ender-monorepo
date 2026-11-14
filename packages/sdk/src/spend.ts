import { AbiCoder, Contract, Interface, getAddress, isError, solidityPacked, type AbstractProvider } from 'ethers';

import type { AccountsService } from './accounts';
import type { BalancesService } from './balances';
import type { SharedSql } from './db';
import type { Broadcaster, PrivateSpend, PrivateSwap, SpendCall, SpendEstimate, SpendFees } from './engine/protocol';
import { engineKey, normaliseMnemonic } from './keys';
import { RAILGUN_NETWORKS, RAILGUN_WRAPPED, type NetworkInfo, type NetworksState } from './networks';
import type { Engine, Store } from './ports';
import { RAILGUN_ADDRESS } from './recipients';
import { providerFor } from './rpc';
import { SendError, authorization, fees, mapError, parseAmount, type SendPreview, type SendService, type SwapDetails } from './send';
import type { WalletService } from './session';
import type { HttpFetch } from './transport';
import type { TokensState } from './tokens';

/** A spend of the private balance: make public (`unshield`) or a private send (`transfer`). */
export type SpendDraft = {
  kind: 'unshield' | 'transfer';
  /** The network's key: a network that RAILGUN runs on. */
  network: string;
  /**
   * The HD index of the public address that pays the gas; `sponsor`: Ender's sponsor sends it and pays
   * the gas; `broadcaster`: a RAILGUN broadcaster sends it, for a fee from the private balance in the
   * wrapped native token (not a make public as the native currency).
   */
  from: number | 'sponsor' | 'broadcaster';
  /**
   * Lower case; null for the native currency: its wrapped token leaves the private balance, and an
   * unshield pays out the native currency.
   */
  token: string | null;
  /** In whole tokens, as the user types it. */
  amount: string;
  /** A 0x address for an unshield; a 0zk address for a transfer. */
  to: string;
};

/** A private swap between the native currency and USDC of one network. */
export type SwapDraft = {
  network: string;
  /** The HD index of the public address that pays the gas, or `sponsor`. */
  from: number | 'sponsor';
  /** What leaves the private balance: null for the native currency (its wrapped token), or the network's USDC. The other one is bought. */
  sell: string | null;
  /** In whole tokens of what is sold. */
  amount: string;
};

/**
 * Uniswap v4 on each RAILGUN network, and RAILGUN's relay contract there. The pools trade the
 * native currency and USDC; a quote asks each pool and takes the best. Each address was read on
 * chain on 2026-11-14 (code, and a quote of 0.01 of the native currency); the relay contracts are
 * RAILGUN's `relayAdaptContract`.
 */
export const SWAPS: Readonly<Record<string, { router: string; quoter: string; usdc: string; relayAdapt: string }>> = {
  ethereum: {
    router: '0x66a9893cc07d91d95644aedd05d03f95e1dba8af',
    quoter: '0x52f0e24d1c21c8a0cb1e5a5dd6198556bd9e1203',
    usdc: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    relayAdapt: '0xac9f360ae85469b27aeddeafc579ef2d052ad405',
  },
  arbitrum: {
    router: '0xa51afafe0263b40edaef0df8781ea9aa03e381a3',
    quoter: '0x3972c00f7ed4885e145823eb7c655375d275a1c5',
    usdc: '0xaf88d065e77c8cc2239327c5edb3a432268e5831',
    relayAdapt: '0xb4f2d77bd12c6b548ae398244d7fad4abce4d89b',
  },
  polygon: {
    router: '0x1095692a6237d83c6a72f3f5efedb9a670c49223',
    quoter: '0xb3d5c3dfc3a7aebff71895a7191796bffc2c81b9',
    usdc: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359',
    relayAdapt: '0xf82d00fc51f730f42a00f85e74895a2849fff2dd',
  },
  sepolia: {
    router: '0x3a9d48ab9751398bbfa63ad67599bb04e4bdf98b',
    quoter: '0x61b3f2011a92d183c7dbadbda940a7555ccf9227',
    usdc: '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238',
    relayAdapt: '0x7e3d929ebd5bdc84d02bd3205c777578f33a214d',
  },
};
/** The fee tiers that a quote asks, with their tick spacing: 0.05% and 0.3%. */
const POOLS = [
  [500, 10],
  [3000, 60],
] as const;
const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
const NATIVE = '0x0000000000000000000000000000000000000000';
/** The least that a swap may give, below its quote. */
const SLIPPAGE_BPS = 100n;
/** The router refuses the swap after this: the proof commits to the calls, with this time in them. */
const DEADLINE_S = 20 * 60;
/** A preview older than this is not sent: its deadline is too near. */
const FRESH_S = 15 * 60;

const abi = AbiCoder.defaultAbiCoder();
const QUOTER = ['function quoteExactInputSingle(((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey,bool zeroForOne,uint128 exactAmount,bytes hookData)) returns (uint256 amountOut, uint256 gasEstimate)'];
const RELAY = new Interface(['function unwrapBase(uint256)', 'function wrapBase(uint256)']);
const ROUTER = new Interface(['function execute(bytes commands, bytes[] inputs, uint256 deadline) payable']);
const ERC20 = new Interface(['function approve(address spender, uint256 amount) returns (bool)']);
const PERMIT = new Interface(['function approve(address token, address spender, uint160 amount, uint48 expiration)']);

/**
 * The router's V4_SWAP (0x10) input: SWAP_EXACT_IN_SINGLE (0x06), SETTLE_ALL (0x0c) and TAKE_ALL
 * (0x0f), on the pool of the native currency and USDC (Canon's `src/core/swap.ts`). SETTLE_ALL pays
 * only what the pool takes: after a partial fill, the rest of a native input stays in the router, so
 * the native swap ends with a SWEEP (0x04) of the router's native balance back to the relay contract.
 */
const v4Swap = (usdc: string, pool: readonly [number, number], zeroForOne: boolean, amountIn: bigint, minOut: bigint): string => {
  const actions = solidityPacked(['uint8', 'uint8', 'uint8'], [0x06, 0x0c, 0x0f]);
  const swap = abi.encode(
    ['tuple(tuple(address,address,uint24,int24,address),bool,uint128,uint128,bytes)'],
    [[[NATIVE, usdc, pool[0], pool[1], NATIVE], zeroForOne, amountIn, minOut, '0x']],
  );
  const settle = abi.encode(['address', 'uint256'], [zeroForOne ? NATIVE : usdc, amountIn]);
  const take = abi.encode(['address', 'uint256'], [zeroForOne ? usdc : NATIVE, minOut]);
  return abi.encode(['bytes', 'bytes[]'], [actions, [swap, settle, take]]);
};

export type SpendState = {
  phase: 'locked' | 'ready';
  /** The proof that runs: its network, and its progress from 0 to 1. One at a time. */
  proving: { network: string; progress: number } | null;
};

export type SpendService = Store<SpendState> &
  WalletService & {
    /** Checks the draft and the spendable balance, and gets RAILGUN's gas estimate and the fees. Throws a `SendError`. */
    preview(draft: SpendDraft): Promise<SendPreview>;
    /**
     * A private swap of the native currency and USDC, quoted on Uniswap v4. The relay contract
     * shields back the bought token and what is left of the sold one. Throws a `SendError`.
     */
    previewSwap(draft: SwapDraft): Promise<SendPreview>;
    /** Proves the preview's spend or swap, then signs, records and broadcasts it through `send`. Gives the hash. */
    send(preview: SendPreview): Promise<string>;
  };

/**
 * A spend can start before the engine has seen the last one's nullifiers: it would prove over the
 * same notes, and the chain would refuse it. A pending spend holds new ones until the send service
 * ends it (confirmed, failed, or dropped). After a confirmation, a new spend waits for the engine's
 * next balances of that network, or this long; this only saves a proof: before any broadcast, the
 * proved call is simulated, and a spend over notes that are spent on chain reverts there.
 */
const SETTLE_MS = 60_000;

/** Different for each unlock in this process: a preview from an earlier unlock is not sent. */
let unlocks = 0;

/**
 * Ender's sponsor: it sends a proved private spend from its own address and pays the gas, so no
 * address of the user's is linked to the spend on chain (Canon's `apps/sponsor`, `POST /relay`).
 * `chainIds`: the networks that it serves.
 */
export type SponsorOptions = { url: string; chainIds: readonly number[] };

/** At the send, how long a broadcaster's fee quote must still hold (a proof on a phone takes up to a minute). */
const QUOTE_MARGIN_MS = 60_000;

/** The legacy gas price for a sponsored spend: the proof commits to it as the least, and the sponsor pays at least that. */
const sponsorFees = async (provider: AbstractProvider) => {
  const f = await provider.getFeeData();
  const gasPrice = f.gasPrice ?? f.maxFeePerGas;
  if (gasPrice == null) throw new SendError('The network did not give a gas price.', 'network');
  return { maxFeePerGas: null, maxPriorityFeePerGas: null, gasPrice };
};

/**
 * Make public and private send, with the gas paid by a public address of the wallet (Canon's
 * `src/core/send.ts`, without the broadcaster). The engine estimates the gas with a dummy proof;
 * at the send it proves (seconds to minutes), and the send service signs, records and broadcasts the
 * proved call with the preview's gas limit and fees. The public address that pays is linked on
 * chain to the private spend: the UI says so.
 */
export const createSpend = ({
  engine,
  networks,
  tokens,
  accounts,
  balances,
  send,
  sponsor,
  broadcasterMaxFeeRatio = 2,
  fetch: request = (url, init) => fetch(url, init),
}: {
  engine: Engine;
  networks: Store<NetworksState>;
  tokens: Store<TokensState>;
  accounts: AccountsService;
  balances: Pick<BalancesService, 'getState' | 'loadNetwork' | 'walletId'>;
  send: Pick<SendService, 'getState' | 'send' | 'track'>;
  /** Ender's sponsor. Without it, only a public address can pay the gas. */
  sponsor?: SponsorOptions;
  /** The most that a RAILGUN broadcaster may ask, as a multiple of the gas's cost (default 2). */
  broadcasterMaxFeeRatio?: number;
  /** How the sponsor is reached: the transport's `fetch` sends it through Nox, as the RPC requests. */
  fetch?: HttpFetch;
}): SpendService => {
  let state: SpendState = { phase: 'locked', proving: null };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<SpendState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };
  /** The engine's key of the open wallet. */
  let key: string | null = null;
  /** Moves at each open and close: a proof that ends after a lock sends nothing. */
  let session = 0;
  /** The unlock's name in its previews. */
  let unlock = '';
  /** A spend from its proof until its record and broadcast end: one at a time. */
  let sending = false;

  engine.onEvent((e) => {
    if (e.event === 'proof' && state.proving) set({ proving: { ...state.proving, progress: e.progress } });
  });

  /** No spend of this network is pending, and the engine has seen the last one that ended (or `SETTLE_MS` passed). */
  const settled = (chainId: number, network: string): boolean => {
    const updatedAt = balances.getState().scans.find((s) => s.network === network)?.updatedAt ?? 0;
    const now = Date.now();
    return !send
      .getState()
      .transactions.some(
        (t) =>
          t.chainId === chainId &&
          (t.kind === 'unshield' || t.kind === 'transfer' || t.kind === 'swap') &&
          (t.status === 'pending' || (t.confirmedAt != null && updatedAt <= t.confirmedAt && now < t.confirmedAt + SETTLE_MS)),
      );
  };

  /** A sponsored draft needs a sponsor that serves its network. */
  const sponsors = (from: number | 'sponsor' | 'broadcaster', n: NetworkInfo): boolean => {
    if (from !== 'sponsor') return false;
    if (!sponsor?.chainIds.includes(n.chainId)) throw new SendError("Ender's sponsor does not pay the gas on this network.", 'invalid');
    return true;
  };

  /**
   * Sends a proved call through the sponsor (`POST /relay`), which simulates it, sends it and gives
   * its hash. `minGasPrice`: the gas price that the proof committed to.
   */
  const relay = async (chainId: number, call: NonNullable<SendPreview['call']>, minGasPrice: string): Promise<string> => {
    let res: Response;
    try {
      res = await request(`${sponsor!.url}/relay`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chainId,
          to: call.to,
          data: call.data,
          minGasPrice,
          authorizationList: call.authorizationList?.map((a) => ({ ...a, yParity: String(a.yParity) })),
        }),
      });
    } catch {
      // The request may have reached the sponsor: the spend can still arrive.
      throw new SendError("Ender's sponsor did not answer. The spend may still arrive: the private balance shows it after the next scan.", 'network');
    }
    let body: { hash?: unknown; error?: unknown } = {};
    try {
      const parsed = JSON.parse(await res.text()) as unknown;
      // Only an object is an answer: `null`, a number or a list is an unclear one.
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as typeof body;
    } catch {
      // An answer that cannot be read: below, an unclear one.
    }
    if (res.ok && typeof body.hash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(body.hash)) return body.hash.toLowerCase();
    // A refusal before any broadcast: the sponsor checks the request and simulates it first, and
    // answers those with a 4xx and its reason.
    if (res.status >= 400 && res.status < 500 && typeof body.error === 'string') {
      // "Would revert": the sponsor's simulation, as the wallet's own before a broadcast.
      if (/would revert/i.test(body.error)) throw new SendError('The spend would fail on chain: the private balance may not be up to date yet. Nothing was sent. Try again in a minute.', 'invalid');
      throw new SendError(`Ender's sponsor did not send the spend (${body.error.slice(0, 120)}). Nothing was sent.`, res.status === 429 ? 'network' : 'invalid');
    }
    // Any other answer (a 5xx, an answer that cannot be read): the sponsor may have sent it.
    throw new SendError("Ender's sponsor gave no clear answer. The spend may still arrive: the private balance shows it after the next scan.", 'network');
  };

  /**
   * A sponsored make public to the native currency runs in broadcaster mode, where a failed call of
   * RAILGUN's relay contract does not revert: if the receiver refuses the native currency, the unshield
   * still happens and the currency stays behind. An address with no code always takes it.
   */
  const takesNative = async (provider: AbstractProvider, to: string): Promise<void> => {
    if ((await provider.getCode(to)) !== '0x') {
      throw new SendError('The receiver is a contract: a make public to ETH with the gas from the sponsor cannot give it back if the contract refuses it. Make it public as WETH, or pay the gas from a public address.', 'invalid');
    }
  };

  /** The broadcaster of a preview (`from: 'broadcaster'`), as the engine takes it. */
  const broadcasterOf = (p: SendPreview): Broadcaster | null => {
    const b = p.spend?.broadcaster;
    return p.from === 'broadcaster' && b ? { railgunAddress: b.railgunAddress, tokenAddress: b.tokenAddress, feePerUnitGas: BigInt(b.feePerUnitGas), feesID: b.feesID, expiration: b.expiration } : null;
  };

  const feesOf = (p: Pick<SendPreview, 'gasPrice' | 'maxFeePerGas' | 'maxPriorityFeePerGas'>): SpendFees =>
    p.gasPrice != null ? { gasPrice: BigInt(p.gasPrice) } : { maxFeePerGas: BigInt(p.maxFeePerGas!), maxPriorityFeePerGas: BigInt(p.maxPriorityFeePerGas!) };

  return {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open: async (_db: SharedSql, phrase: string) => {
      session += 1;
      unlock = `${Date.now()}-${++unlocks}`;
      key = engineKey(normaliseMnemonic(phrase));
      set({ phase: 'ready', proving: null });
    },
    close: () => {
      session += 1;
      key = null;
      set({ phase: 'locked', proving: null });
    },

    preview: async (draft) => {
      if (networks.getState().phase !== 'ready') throw new SendError('The network list is not open yet.', 'invalid');
      if (tokens.getState().phase !== 'ready') throw new SendError('The token list is not open yet.', 'invalid');
      const n = networks.getState().networks.find((m) => m.key === draft.network);
      if (!n) throw new SendError('That network is not in the list.', 'invalid');
      const networkName = n.builtIn ? RAILGUN_NETWORKS[n.key] : undefined;
      if (!networkName) throw new SendError('RAILGUN does not run on that network.', 'invalid');
      const walletId = balances.walletId();
      const { phase } = balances.getState();
      if (!key || !walletId || (phase !== 'syncing' && phase !== 'ready')) throw new SendError('The private balance is not open yet.', 'invalid');
      // This unlock's name, now: a lock during the estimate must not give the preview the next one's.
      const mine = session;
      const stamp = unlock;
      if (sending || !settled(n.chainId, n.key)) throw new SendError('A private spend on this network is not settled yet. Try again in a minute.', 'invalid');
      const sponsored = sponsors(draft.from, n);
      const viaBroadcaster = draft.from === 'broadcaster';
      const token = draft.token?.toLowerCase() ?? null;
      const asset = token ? tokens.getState().tokens.find((t) => t.chainId === n.chainId && t.address === token) : { ...n.nativeCurrency, builtIn: true };
      if (!asset) throw new SendError('That token is not in the list of this network.', 'invalid');
      const spent = token ?? RAILGUN_WRAPPED[n.key]!;
      const amount = parseAmount(draft.amount, asset.decimals);
      let to: string;
      if (draft.kind === 'unshield') {
        try {
          to = getAddress(draft.to.trim());
        } catch {
          throw new SendError('That is not a valid address.', 'invalid');
        }
      } else {
        to = draft.to.trim();
        if (!RAILGUN_ADDRESS.test(to)) throw new SendError('That is not a RAILGUN address (0zk…).', 'invalid');
      }
      // Only the spendable bucket: a shield waits for its proof of innocence, a received note for its own.
      const spendable = balances
        .getState()
        .balances.filter((b) => b.network === n.key && b.token === spent && b.bucket === 'Spendable')
        .reduce((sum, b) => sum + BigInt(b.raw), 0n);
      const unwrap = draft.kind === 'unshield' && token === null;
      // RAILGUN sends a make public as the native currency as an EIP-7702 transaction, which a broadcaster's request cannot carry.
      if (viaBroadcaster && unwrap) throw new SendError(`A broadcaster cannot make public as ${asset.symbol}. Make it public as W${asset.symbol}, or pay the gas another way.`, 'invalid');
      // Sponsored through the relay contract: 1 wei more for the fee note to the wallet itself.
      if (spendable < amount + (sponsored && unwrap ? 1n : 0n)) {
        throw new SendError(`There is not enough spendable ${token ? asset.symbol : `W${asset.symbol}`} in the private balance.`, 'insufficient-funds');
      }

      const fromAddress = typeof draft.from === 'number' ? accounts.signer(draft.from).address.toLowerCase() : null;
      const provider = providerFor(n);
      try {
        await balances.loadNetwork(n.key);
        if (sponsored && unwrap) await takesNative(provider, to);
        // Sent by another (the sponsor, a broadcaster): one legacy gas price, as the proof's least.
        const f = sponsored || viaBroadcaster ? await sponsorFees(provider) : await fees(provider);
        const spendFees: SpendFees = f.maxFeePerGas != null ? { maxFeePerGas: f.maxFeePerGas, maxPriorityFeePerGas: f.maxPriorityFeePerGas! } : { gasPrice: f.gasPrice! };
        const spend: PrivateSpend = { kind: draft.kind, networkName, walletId, token: spent, amount, to, unwrap };
        let broadcaster: Broadcaster | null = null;
        if (viaBroadcaster) {
          // RAILGUN's broadcaster network: one that takes its fee in the wrapped native token.
          broadcaster = await engine.send<Broadcaster | null>({ type: 'findBroadcaster', networkName, tokenAddress: RAILGUN_WRAPPED[n.key]! });
          if (!broadcaster) throw new SendError(`No RAILGUN broadcaster takes its fee in W${n.nativeCurrency.symbol} on this network now. Try again in a minute, or pay the gas another way.`, 'network');
          // Its rate is its own: more than `broadcasterMaxFeeRatio` times the gas's cost is refused (on 2026-11-14 they asked 0.8 to 1.25).
          if (broadcaster.feePerUnitGas * 1000n > BigInt(Math.round(broadcasterMaxFeeRatio * 1000)) * 10n ** 18n) {
            throw new SendError(`The broadcasters ask more than ${broadcasterMaxFeeRatio} times the network's gas cost now. Try again later, or pay the gas another way.`, 'network');
          }
          if (mine !== session) throw new SendError('The wallet was locked. Preview it again.', 'invalid');
        }
        const estimate = await engine.send<SpendEstimate>({ type: 'estimateSpend', spend, encryptionKey: key, fees: spendFees, sponsored, ...(broadcaster ? { broadcaster } : {}) });
        if (broadcaster) {
          // Its fee leaves the private balance too, as a note to its 0zk address.
          const fee = estimate.broadcasterFee ?? 0n;
          const wrapped = RAILGUN_WRAPPED[n.key]!;
          const wrappedSpendable =
            spent === wrapped ? spendable : balances.getState().balances.filter((b) => b.network === n.key && b.token === wrapped && b.bucket === 'Spendable').reduce((sum, b) => sum + BigInt(b.raw), 0n);
          if (wrappedSpendable < (spent === wrapped ? amount + fee : fee)) {
            throw new SendError(`There is not enough spendable W${n.nativeCurrency.symbol} for the broadcaster's fee in the private balance.`, 'insufficient-funds');
          }
        }
        if (mine !== session) throw new SendError('The wallet was locked. Preview it again.', 'invalid');
        // 20% more, as RAILGUN's own limit: too low a limit fails and still costs the fee.
        const gasLimit = (estimate.gasEstimate * 120n) / 100n;
        const maxFee = fromAddress ? gasLimit * (f.maxFeePerGas ?? f.gasPrice!) : 0n;
        if (fromAddress && (await provider.getBalance(fromAddress)) < maxFee) {
          throw new SendError(`There is not enough ${n.nativeCurrency.symbol} at the address that pays the network fee.`, 'insufficient-funds');
        }
        return {
          kind: draft.kind,
          network: n.key,
          chainId: n.chainId,
          from: draft.from,
          fromAddress,
          to,
          token,
          symbol: asset.symbol,
          builtIn: asset.builtIn,
          decimals: asset.decimals,
          amount: amount.toString(),
          gasLimit: gasLimit.toString(),
          maxFeePerGas: f.maxFeePerGas?.toString() ?? null,
          maxPriorityFeePerGas: f.maxPriorityFeePerGas?.toString() ?? null,
          gasPrice: f.gasPrice?.toString() ?? null,
          maxFee: maxFee.toString(),
          call: null,
          railgunFee: draft.kind === 'unshield' ? ((amount * BigInt(estimate.feeBasisPoints)) / 10_000n).toString() : null,
          spend: {
            token: spent,
            unwrap,
            gasEstimate: estimate.gasEstimate.toString(),
            session: stamp,
            ...(broadcaster
              ? { broadcaster: { railgunAddress: broadcaster.railgunAddress, tokenAddress: broadcaster.tokenAddress, feePerUnitGas: broadcaster.feePerUnitGas.toString(), feesID: broadcaster.feesID, fee: (estimate.broadcasterFee ?? 0n).toString(), expiration: broadcaster.expiration } }
              : {}),
          },
        };
      } catch (e) {
        throw mapError(e);
      } finally {
        provider.destroy();
      }
    },

    previewSwap: async (draft) => {
      if (networks.getState().phase !== 'ready') throw new SendError('The network list is not open yet.', 'invalid');
      if (tokens.getState().phase !== 'ready') throw new SendError('The token list is not open yet.', 'invalid');
      const n = networks.getState().networks.find((m) => m.key === draft.network);
      if (!n) throw new SendError('That network is not in the list.', 'invalid');
      const networkName = n.builtIn ? RAILGUN_NETWORKS[n.key] : undefined;
      const venue = n.builtIn ? SWAPS[n.key] : undefined;
      if (!networkName || !venue) throw new SendError('A private swap does not run on that network.', 'invalid');
      const walletId = balances.walletId();
      const { phase, railgunAddress } = balances.getState();
      if (!key || !walletId || !railgunAddress || (phase !== 'syncing' && phase !== 'ready')) throw new SendError('The private balance is not open yet.', 'invalid');
      if (sending || !settled(n.chainId, n.key)) throw new SendError('A private spend on this network is not settled yet. Try again in a minute.', 'invalid');
      const sponsored = sponsors(draft.from, n);
      // This unlock's name, now: a lock during the quote or the estimate must not give the preview the next one's.
      const mine = session;
      const stamp = unlock;
      const sell = draft.sell?.toLowerCase() ?? null;
      if (sell !== null && sell !== venue.usdc) throw new SendError(`Only ${n.nativeCurrency.symbol} and USDC can be swapped privately on ${n.shortName}.`, 'invalid');
      const wrapped = RAILGUN_WRAPPED[n.key]!;
      const usdc = tokens.getState().tokens.find((t) => t.chainId === n.chainId && t.address === venue.usdc);
      if (!usdc) throw new SendError('USDC is not in the list of this network.', 'invalid');
      const native = { ...n.nativeCurrency, builtIn: true };
      const sold = sell ? usdc : native;
      const bought = sell ? native : usdc;
      const amount = parseAmount(draft.amount, sold.decimals);
      const spent = sell ?? wrapped;
      const spendable = balances
        .getState()
        .balances.filter((b) => b.network === n.key && b.token === spent && b.bucket === 'Spendable')
        .reduce((sum, b) => sum + BigInt(b.raw), 0n);
      if (spendable < amount) throw new SendError(`There is not enough spendable ${sell ? usdc.symbol : `W${native.symbol}`} in the private balance.`, 'insufficient-funds');
      if (sponsored) {
        // The fee note of a sponsored swap: 1 wei of the wrapped native token, beside what is sold.
        const wrappedSpendable = balances
          .getState()
          .balances.filter((b) => b.network === n.key && b.token === wrapped && b.bucket === 'Spendable')
          .reduce((sum, b) => sum + BigInt(b.raw), 0n);
        if (wrappedSpendable < (sell ? 1n : amount + 1n)) throw new SendError(`A sponsored swap needs 1 wei of spendable W${native.symbol} beside what it sells.`, 'insufficient-funds');
      }

      const fromAddress = typeof draft.from === 'number' ? accounts.signer(draft.from).address.toLowerCase() : null;
      const provider = providerFor(n);
      try {
        await balances.loadNetwork(n.key);
        const f = sponsored ? await sponsorFees(provider) : await fees(provider);
        const spendFees: SpendFees = f.maxFeePerGas != null ? { maxFeePerGas: f.maxFeePerGas, maxPriorityFeePerGas: f.maxPriorityFeePerGas! } : { gasPrice: f.gasPrice! };
        const quoter = new Contract(venue.quoter, QUOTER, provider);
        const zeroForOne = sell === null;
        // RAILGUN's fee comes off before the relay contract has the tokens: the calls must spend what
        // it really gets, or RAILGUN's estimate and the swap fail.
        const railgun = await engine.send<{ shield: number; unshield: number }>({ type: 'railgunFees', networkName });
        const feeBps = BigInt(railgun.unshield);
        {
          const swapped = amount - (amount * feeBps) / 10_000n;
          const quotes = await Promise.all(
            POOLS.map(async (pool) => {
              const key = { currency0: NATIVE, currency1: venue.usdc, fee: pool[0], tickSpacing: pool[1], hooks: NATIVE };
              const [out] = (await quoter.quoteExactInputSingle!.staticCall({ poolKey: key, zeroForOne, exactAmount: swapped, hookData: '0x' }).catch(() => [0n])) as [bigint];
              return { pool, out };
            }),
          );
          const best = quotes.reduce((a, b) => (b.out > a.out ? b : a));
          if (best.out === 0n) throw new SendError('No Uniswap pool gave a quote for this swap.', 'invalid');
          const minOut = (best.out * (10_000n - SLIPPAGE_BPS)) / 10_000n;
          const deadline = Math.floor(Date.now() / 1000) + DEADLINE_S;
          const swapInput = v4Swap(venue.usdc, best.pool, zeroForOne, swapped, minOut);
          // The native swap: V4_SWAP, then SWEEP of the router's native balance to the relay contract.
          const sweep = abi.encode(['address', 'address', 'uint256'], [NATIVE, venue.relayAdapt, 0n]);
          const execute = (value: bigint) => ({
            to: venue.router,
            data: zeroForOne
              ? ROUTER.encodeFunctionData('execute', ['0x1004', [swapInput, sweep], deadline])
              : ROUTER.encodeFunctionData('execute', ['0x10', [swapInput], deadline]),
            value,
          });
          // The native currency: unwrap all, swap, wrap what is left. USDC: Permit2 moves it for the
          // router, for exactly this amount; the native currency that comes out is wrapped.
          const calls: PrivateSwap['calls'] = zeroForOne
            ? [{ to: venue.relayAdapt, data: RELAY.encodeFunctionData('unwrapBase', [0n]), value: 0n }, execute(swapped), { to: venue.relayAdapt, data: RELAY.encodeFunctionData('wrapBase', [0n]), value: 0n }]
            : [
                { to: venue.usdc, data: ERC20.encodeFunctionData('approve', [PERMIT2, swapped]), value: 0n },
                { to: PERMIT2, data: PERMIT.encodeFunctionData('approve', [venue.usdc, venue.router, swapped, deadline]), value: 0n },
                execute(0n),
                { to: venue.relayAdapt, data: RELAY.encodeFunctionData('wrapBase', [0n]), value: 0n },
              ];
          // Whole balances: the bought token, and the sold one when the swap left some.
          const shield = zeroForOne ? [venue.usdc, wrapped] : [wrapped, venue.usdc];
          const swap: PrivateSwap = { networkName, walletId, unshield: { token: spent, amount }, shield, calls, to: railgunAddress };
          const estimate = await engine.send<SpendEstimate>({ type: 'estimateSwap', swap, encryptionKey: key, fees: spendFees, sponsored });
          if (mine !== session) throw new SendError('The wallet was locked. Preview it again.', 'invalid');
          const gasLimit = (estimate.gasEstimate * 120n) / 100n;
          const maxFee = fromAddress ? gasLimit * (f.maxFeePerGas ?? f.gasPrice!) : 0n;
          if (fromAddress && (await provider.getBalance(fromAddress)) < maxFee) {
            throw new SendError(`There is not enough ${n.nativeCurrency.symbol} at the address that pays the network fee.`, 'insufficient-funds');
          }
          const details: SwapDetails = {
            buy: sell ? null : venue.usdc,
            buySymbol: bought.symbol,
            buyDecimals: bought.decimals,
            quote: best.out.toString(),
            minOut: minOut.toString(),
            deadline,
            calls: calls.map((c) => ({ to: c.to, data: c.data, value: c.value.toString() })),
            shield,
          };
          return {
            kind: 'swap',
            network: n.key,
            chainId: n.chainId,
            from: draft.from,
            fromAddress,
            to: getAddress(venue.relayAdapt),
            token: sell,
            symbol: sold.symbol,
            builtIn: true,
            decimals: sold.decimals,
            amount: amount.toString(),
            gasLimit: gasLimit.toString(),
            maxFeePerGas: f.maxFeePerGas?.toString() ?? null,
            maxPriorityFeePerGas: f.maxPriorityFeePerGas?.toString() ?? null,
            gasPrice: f.gasPrice?.toString() ?? null,
            maxFee: maxFee.toString(),
            call: null,
            railgunFee: ((amount * feeBps) / 10_000n).toString(),
            spend: { token: spent, unwrap: false, gasEstimate: estimate.gasEstimate.toString(), session: stamp, swap: details },
          };
        }
      } catch (e) {
        throw mapError(e);
      } finally {
        provider.destroy();
      }
    },

    send: async (p) => {
      if ((p.kind !== 'unshield' && p.kind !== 'transfer' && p.kind !== 'swap') || !p.spend) throw new SendError('That preview is no private spend.', 'invalid');
      if (p.kind === 'swap' && (!p.spend.swap || Date.now() / 1000 > p.spend.swap.deadline - (DEADLINE_S - FRESH_S))) {
        throw new SendError("The swap's quote is too old. Preview it again.", 'invalid');
      }
      const mine = session;
      const k = key;
      const walletId = balances.walletId();
      if (!k || !walletId) throw new SendError('Unlock the wallet first.', 'invalid');
      if (p.spend.session !== unlock) throw new SendError('This preview is from an earlier unlock. Preview it again.', 'invalid');
      if (sending) throw new SendError('A private spend is being sent. Wait for it to end.', 'invalid');
      const n = networks.getState().networks.find((m) => m.key === p.network && m.chainId === p.chainId);
      const networkName = n?.builtIn ? RAILGUN_NETWORKS[n.key] : undefined;
      if (!n || !networkName) throw new SendError('The network of this preview is not in the list any more.', 'invalid');
      if (!settled(n.chainId, n.key)) throw new SendError('A private spend on this network is not settled yet. Try again in a minute.', 'invalid');
      if (p.from === 'sponsor') sponsors(p.from, n);
      // The broadcaster's quote must outlive the proof: a quote that ends sooner needs a new preview.
      const quote = p.spend.broadcaster;
      if (p.from === 'broadcaster' && (!quote || quote.expiration - Date.now() < QUOTE_MARGIN_MS)) {
        throw new SendError("The broadcaster's fee quote ends too soon. Preview it again.", 'invalid');
      }
      sending = true;
      try {
        return await prove(p, n, networkName, walletId, k, mine);
      } finally {
        sending = false;
      }
    },
  };

  /** Proves the spend, simulates the proved call, then hands it to `send.send`. */
  async function prove(p: SendPreview, n: NetworkInfo, networkName: string, walletId: string, k: string, mine: number): Promise<string> {
    {
      const info = p.spend!;
      set({ proving: { network: n.key, progress: 0 } });
      let call: SpendCall;
      try {
        const gasEstimate = BigInt(info.gasEstimate);
        if (p.kind === 'swap') {
          const w = info.swap!;
          const railgunAddress = balances.getState().railgunAddress;
          if (!railgunAddress) throw new SendError('Unlock the wallet first.', 'invalid');
          const swap: PrivateSwap = {
            networkName,
            walletId,
            unshield: { token: info.token, amount: BigInt(p.amount) },
            shield: w.shield,
            calls: w.calls.map((c) => ({ to: c.to, data: c.data, value: BigInt(c.value) })),
            to: railgunAddress,
          };
          call = await engine.send<SpendCall>({ type: 'proveSwap', swap, encryptionKey: k, fees: feesOf(p), gasEstimate, sponsored: p.from === 'sponsor' });
        } else {
          const spend: PrivateSpend = { kind: p.kind as PrivateSpend['kind'], networkName, walletId, token: info.token, amount: BigInt(p.amount), to: p.to, unwrap: info.unwrap };
          call = await engine.send<SpendCall>({ type: 'proveSpend', spend, encryptionKey: k, fees: feesOf(p), gasEstimate, sponsored: p.from === 'sponsor', ...(broadcasterOf(p) ? { broadcaster: broadcasterOf(p)! } : {}) });
        }
      } catch (e) {
        throw mapError(e);
      } finally {
        if (mine === session) set({ proving: null });
      }
      // A lock during the proof: nothing is signed.
      if (mine !== session) throw new SendError('The wallet was locked. Nothing was sent.', 'invalid');
      const proved: NonNullable<SendPreview['call']> = {
        to: call.to,
        data: call.data,
        value: call.value.toString(),
        ...(call.authorizationList
          ? { authorizationList: call.authorizationList.map((a) => ({ address: a.address, nonce: a.nonce.toString(), chainId: a.chainId.toString(), r: a.r, s: a.s, yParity: a.yParity })) }
          : {}),
      };
      if (p.from === 'broadcaster') {
        const account = balances.getState().railgunAddress;
        const b = broadcasterOf(p);
        if (!account || !b) throw new SendError('Unlock the wallet first.', 'invalid');
        // The proof took long: an ended quote is refused by the broadcaster, so nothing is sent.
        if (b.expiration <= Date.now()) throw new SendError("The broadcaster's fee quote ended during the proof. Nothing was sent. Preview it again.", 'invalid');
        let hash: string;
        try {
          // Over Waku, encrypted to the broadcaster: it checks the fee and the proof of innocence, then sends it.
          hash = await engine.send<string>({ type: 'broadcast', networkName, call, broadcaster: b });
        } catch (e) {
          const why = e instanceof Error ? e.message : String(e);
          throw new SendError(`The broadcaster did not send the spend (${why.slice(0, 160)}). Nothing was sent, or it shows in the private balance after the next scan.`, 'network');
        }
        if (mine === session) await send.track(p, hash, account, 'broadcaster');
        return hash;
      }
      if (p.from === 'sponsor') {
        // The sponsor simulates it at the real gas price before it sends: the same check as below.
        const account = balances.getState().railgunAddress;
        if (!account) throw new SendError('Unlock the wallet first.', 'invalid');
        if (p.kind === 'unshield' && p.spend?.unwrap) {
          const provider = providerFor(n);
          try {
            await takesNative(provider, p.to);
          } catch (e) {
            throw mapError(e);
          } finally {
            provider.destroy();
          }
          // A lock during that read: nothing goes to the sponsor.
          if (mine !== session) throw new SendError('The wallet was locked. Nothing was sent.', 'invalid');
        }
        const hash = await relay(n.chainId, proved, p.gasPrice!);
        // A lock now: the spend is on its way; the next unlock sees it in the balances, not in the history.
        if (mine === session) await send.track(p, hash, account);
        return hash;
      }
      // The chain's own check before any broadcast: a spend over notes that are spent already (the
      // engine had not seen them yet) reverts here, and costs nothing.
      const provider = providerFor(n);
      try {
        await provider.call({
          from: p.fromAddress!,
          to: proved.to,
          data: proved.data,
          value: BigInt(proved.value),
          ...(proved.authorizationList ? { type: 4, authorizationList: proved.authorizationList.map(authorization) } : {}),
        });
      } catch (e) {
        if (isError(e, 'CALL_EXCEPTION')) throw new SendError('The spend would fail on chain: the private balance may not be up to date yet. Nothing was sent. Try again in a minute.', 'invalid');
        throw mapError(e);
      } finally {
        provider.destroy();
      }
      if (mine !== session) throw new SendError('The wallet was locked. Nothing was sent.', 'invalid');
      return send.send({ ...p, call: proved });
    }
  }
};
