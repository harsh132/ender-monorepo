import { formatUnits } from 'ethers';

import type { Account, AccountsService } from './accounts';
import type { BalancesService } from './balances';
import { RAILGUN_NETWORKS, RAILGUN_WRAPPED, SAME_ASSETS, type NetworkInfo, type NetworksState } from './networks';
import type { Engine, Store } from './ports';
import { read } from './public-balances';
import type { PublicSwapService } from './public-swap';
import { providerFor } from './rpc';
import { SendError, mapError, parseAmount, type SendPreview, type SendService } from './send';
import type { ShieldService } from './shield';
import type { SpendService, SponsorOptions } from './spend';
import type { SwapRouter } from './swap-router';
import type { TokensState } from './tokens';
import { SWAPS } from './uniswap';

/**
 * A place that holds the wallet's money: the private balance of a network, or one of the wallet's
 * public addresses (its HD index) on a network.
 */
export type Place = { network: string; at: 'private' | number };

/** What the user asks for: money from one of the wallet's places to another one, or to someone's address. */
export type PayRequest = {
  from: Place;
  /**
   * One of the wallet's places, or an address on a network: 0x, or 0zk. A name is resolved first
   * (`resolveName`). On another network than `from`: a public one (a bridge).
   */
  to: { network: string; at: 'private' | number | (string & {}) };
  /** What leaves `from`. Lower case; null for the native currency. */
  token: string | null;
  /** In whole tokens, as the user types it. `max`: all that can go, less the network fee when it comes out of the same balance. */
  amount: string | 'max';
  /** A swap: what arrives, null for the native currency. A token of the network where it arrives. Not given: the same asset. */
  buy?: string | null;
};

/** The next transaction of a payment, with what the review needs of the whole payment. Plain JSON. */
export type PayPreview = SendPreview & {
  /** The payment's amount, in base units of what leaves: an approve's own `amount` is its allowance. */
  paid: string;
  /** The transactions that are left, this one too. After an approve is confirmed, the same request gives the next one. */
  left: number;
  /**
   * What arrives, in base units, after RAILGUN's fees: `quote` as of now, and `least`, which the
   * chain enforces. They differ for a swap only, but not for one from a public address into the
   * private balance: exactly the least arrives, and the rest stays at the address. Null at an approve:
   * the next preview gives it.
   */
  arrives: { token: string | null; symbol: string; decimals: number; quote: string; least: string } | null;
  /** A swap into the private balance: RAILGUN's fee on what arrives there, in parts of 10 000. `arrives` is less it. */
  backFee: number | null;
};

export type PayService = {
  /** Chooses the transaction of a request, who pays its network fee, and checks it. Throws a `SendError`. */
  preview(request: PayRequest): Promise<PayPreview>;
  /** Proves (a spend), signs, records and broadcasts a preview of the wallet, of any kind. Gives the hash. One at a time. */
  send(preview: SendPreview): Promise<string>;
};

/** The transaction that a request needs. */
export type Route = 'send' | 'shield' | 'unshield' | 'transfer' | 'private-swap' | 'public-swap';

const invalid = (message: string): SendError => new SendError(message, 'invalid');

/** The rules of where money can go, with no request to a network. `own`: the wallet's 0zk address; null when the private balance is not open. */
export const routeOf = ({ from, to, token, buy }: PayRequest, own: string | null): Route => {
  const hidden = from.at === 'private';
  const at = typeof to.at === 'string' ? to.at.trim() : to.at;
  const zk = typeof at === 'string' && /^0zk/i.test(at);
  const home = at === 'private' || (zk && own !== null && at.toLowerCase() === own.toLowerCase());
  if (from.network !== to.network) {
    // What comes from a bridge has no deposit into RAILGUN at its end, and one that RAILGUN refuses would be lost.
    if (at === 'private' || zk) throw invalid('Money from another network arrives at a public address. Choose one of your own there, then move it to your private balance.');
    return hidden ? 'private-swap' : 'public-swap';
  }
  if (buy !== undefined && (buy?.toLowerCase() ?? null) !== (token?.toLowerCase() ?? null)) {
    if (hidden) {
      if (zk && !home) throw invalid('A swap cannot give to the private balance of someone else. Swap in your private balance first, then send it from there.');
      return 'private-swap';
    }
    if (at === from.at || home) return 'public-swap';
    throw invalid('A swap from a public address gives to the same address, or to your own private balance.');
  }
  if (hidden) {
    if (home) throw invalid('That is the same private balance.');
    return zk ? 'transfer' : 'unshield';
  }
  if (home) return 'shield';
  // It can be the wallet's own: it is not known before the private balance opens.
  if (zk && own === null) throw invalid('The private balance is not open yet.');
  // RAILGUN can refuse a deposit, and the money then goes back to the public address that sent it:
  // the receiver would lose it, and would see that address.
  if (zk) throw invalid('Public money can go to your own private balance only. Move it there first, then send it from there.');
  return 'send';
};

/**
 * Who pays the network fee of a private spend, by the owner's rule: Ender's sponsor where it serves
 * the network; else, for a make public to one of the wallet's accounts, that account, as the chain
 * shows it as the receiver anyway; else the first account of the address book that is not archived.
 * An account pays only with `fee` or more of the native currency (`native`, by address). The address
 * of a site is not in the book, so it never pays. Null: no one can pay.
 */
export const payerOf = ({
  sponsored,
  receiver,
  accounts,
  native,
  fee,
}: {
  sponsored: boolean;
  /** The 0x receiver of a make public, lower case; null for a private send or a swap. */
  receiver: string | null;
  accounts: Pick<Account, 'index' | 'address' | 'archived'>[];
  native: Record<string, bigint>;
  fee: bigint;
}): 'sponsor' | number | null => {
  if (sponsored) return 'sponsor';
  const can = (a: Pick<Account, 'address'>): boolean => (native[a.address.toLowerCase()] ?? 0n) >= fee;
  const own = accounts.find((a) => a.address.toLowerCase() === receiver);
  if (own && can(own)) return own.index;
  return [...accounts].sort((a, b) => a.index - b.index).find((a) => !a.archived && can(a))?.index ?? null;
};

/**
 * The accounts that `payerOf` can choose, and of them the one with the most of the native currency:
 * the estimate's payer. The gas of a spend does not depend on who pays it, so one estimate gives the
 * most fee for each of them. Null: none has any.
 */
export const candidatesOf = (accounts: Pick<Account, 'index' | 'address' | 'archived'>[], receiver: string | null) =>
  accounts.filter((a) => !a.archived || a.address.toLowerCase() === receiver);
export const richest = (accounts: Pick<Account, 'index' | 'address'>[], native: Record<string, bigint>): number | null => {
  const best = accounts.reduce<Pick<Account, 'index' | 'address'> | null>((b, a) => ((native[a.address.toLowerCase()] ?? 0n) > (b ? (native[b.address.toLowerCase()] ?? 0n) : 0n) ? a : b), null);
  return best?.index ?? null;
};

/**
 * "Max" of the native currency from a public address. The fee comes out of the same balance, so the
 * amount is the balance less the most that the fee can be, with the gas and the fees of `first` (a
 * preview of the same payment). The chain takes only the fee that the transaction uses: the rest of
 * the most fee stays at the address.
 */
export const maxPreview = (first: SendPreview, balance: bigint): SendPreview => {
  if (first.token !== null) throw new Error('"Max" with a fee is for the native currency only.');
  const amount = balance - BigInt(first.maxFee);
  if (amount <= 0n) throw new SendError(`There is not enough ${first.symbol} to pay the network fee.`, 'insufficient-funds');
  return { ...first, amount: amount.toString() };
};

/**
 * "Max" of a make private or of a public swap of the native currency. Its call holds the amount, so
 * `second` is a new preview of the balance less `first`'s most fee; it gets `first`'s gas and fees,
 * and the amount and the most fee are the whole balance. The gas of a shield or of a swap does not
 * change much with its amount: `second`'s own estimate must fit `first`'s gas limit.
 */
export const maxCall = (first: SendPreview, second: SendPreview, balance: bigint): SendPreview => {
  const calls = ['shield', 'public-swap'];
  if (!calls.includes(first.kind) || second.kind !== first.kind || second.token !== null) throw new Error('"Max" with a fee is for the native currency only.');
  // Each gas limit is the estimate and 20%.
  if (BigInt(second.gasLimit) * 100n > BigInt(first.gasLimit) * 120n) throw new SendError('The network fee changed. Check the amount again.', 'network');
  if (BigInt(second.amount) + BigInt(first.maxFee) !== balance) throw invalid('The balance changed. Check the amount again.');
  const { gasLimit, maxFeePerGas, maxPriorityFeePerGas, gasPrice, maxFee } = first;
  return { ...second, gasLimit, maxFeePerGas, maxPriorityFeePerGas, gasPrice, maxFee };
};

/**
 * The first preview of "Max" of a call, with 10% more gas limit, and its most fee with it. The second
 * preview checks the balance with its own estimate, which a larger amount makes a little higher (more
 * bytes that are not zero): without this room, it can find the balance too small.
 */
export const roomFor = (first: SendPreview): SendPreview => {
  const gasLimit = (BigInt(first.gasLimit) * 110n) / 100n;
  return { ...first, gasLimit: gasLimit.toString(), maxFee: (gasLimit * BigInt(first.maxFeePerGas ?? first.gasPrice!)).toString() };
};

/** The same asset on another network: what a bridge with no `buy` gives. Null for its native currency. */
export const sameAsset = (from: Pick<NetworkInfo, 'key' | 'chainId'>, token: string | null, to: Pick<NetworkInfo, 'key' | 'chainId'>): string | null | undefined => {
  const held = token ?? RAILGUN_WRAPPED[from.key];
  const there = held && SAME_ASSETS.find((a) => a[from.chainId] === held)?.[to.chainId];
  return there ? (there === RAILGUN_WRAPPED[to.key] ? null : there) : undefined;
};

/** RAILGUN's fee on an amount, in parts of 10 000, as its contract takes it on a shield: rounded down. */
const lessFee = (units: bigint, bps: number): string => (units - (units * BigInt(bps)) / 10_000n).toString();

/** A transaction's preview, with what its review needs of the payment. `paid`: in base units. `backFee`: of a swap into the private balance. */
export const payPreviewOf = (p: SendPreview, paid: bigint, backFee: number | null = null): PayPreview => {
  const swap = p.kind === 'swap' ? p.spend?.swap : p.kind === 'public-swap' ? p.swap : undefined;
  const asset = { token: p.token, symbol: p.symbol, decimals: p.decimals };
  const net = (BigInt(p.amount) - BigInt(p.railgunFee ?? '0')).toString();
  return {
    ...p,
    paid: paid.toString(),
    left: p.left ?? 1,
    arrives:
      p.kind === 'approve'
        ? null
        : swap
          ? { token: swap.buy, symbol: swap.buySymbol, decimals: swap.buyDecimals, quote: lessFee(BigInt(p.kind === 'public-swap' && p.receiver === 'private' ? swap.minOut : swap.quote), backFee ?? 0), least: lessFee(BigInt(swap.minOut), backFee ?? 0) }
          : { ...asset, quote: net, least: net },
    backFee,
  };
};

/**
 * One way to move money: the wallet says from where, to where and what, and this chooses the
 * transaction (a payment, a make private with its approves, a spend of the private balance with its
 * proof, a swap), who pays its network fee, and what "Max" is. The services under it check and
 * price each one. The screens of "Send" and "Swap" use the same two functions.
 */
export const createPay = ({
  engine,
  networks,
  tokens,
  accounts,
  balances,
  send,
  shield,
  spend,
  publicSwap,
  sponsor,
  swaps,
}: {
  engine: Engine;
  networks: Store<NetworksState>;
  tokens: Store<TokensState>;
  accounts: Pick<AccountsService, 'getState'>;
  balances: Pick<BalancesService, 'getState'>;
  send: Pick<SendService, 'preview' | 'send'>;
  shield: ShieldService;
  spend: Pick<SpendService, 'preview' | 'previewSwap' | 'send'>;
  publicSwap: PublicSwapService;
  sponsor?: Pick<SponsorOptions, 'chainIds'>;
  /** The swap services: where one runs, any two listed tokens swap; else, only the native currency and USDC. The key is not optional, so that no host forgets it. */
  swaps: Pick<SwapRouter, 'services'> | undefined;
}): PayService => {
  /** The balance of the native currency at an address, as the network has it now. */
  const balanceAt = async (n: NetworkInfo, address: string): Promise<bigint> => {
    const provider = providerFor(n);
    try {
      return await provider.getBalance(address);
    } catch {
      throw new SendError('The network did not answer. Try again.', 'network');
    } finally {
      provider.destroy();
    }
  };

  /** What the private balance can spend of a token (the wrapped token for the native currency), in base units. */
  const spendableOf = (n: NetworkInfo, token: string | null): bigint => {
    const spent = token ?? RAILGUN_WRAPPED[n.key];
    const all = balances
      .getState()
      .balances.filter((b) => b.network === n.key && b.token === spent && b.bucket === 'Spendable')
      .reduce((sum, b) => sum + BigInt(b.raw), 0n);
    if (all <= 0n) throw new SendError('There is nothing to spend in the private balance.', 'insufficient-funds');
    return all;
  };

  const noPayer = (symbol: string): SendError =>
    new SendError(`Ender's sponsor does not pay the network fee on this network, and no account has enough ${symbol} to pay it. Add ${symbol} to an account.`, 'insufficient-funds');

  /**
   * A preview of a spend of the private balance, with its payer by `payerOf`'s rule. With no sponsor,
   * one estimate (with a dummy proof) gives the most fee, as its gas does not depend on who pays: the
   * account with the most of the native currency gets the preview, and the rule's account then takes its place.
   */
  const withPayer = async (n: NetworkInfo, receiver: string | null, preview: (from: number | 'sponsor') => Promise<SendPreview>): Promise<SendPreview> => {
    if (sponsor?.chainIds.includes(n.chainId)) return preview('sponsor');
    const { symbol } = n.nativeCurrency;
    const book = candidatesOf(accounts.getState().accounts, receiver);
    const native = Object.fromEntries(await Promise.all(book.map(async (a) => [a.address.toLowerCase(), await balanceAt(n, a.address)] as const)));
    const first = richest(book, native);
    if (first === null) throw noPayer(symbol);
    let p: SendPreview;
    try {
      p = await preview(first);
    } catch (e) {
      // Not even the richest account can pay the most fee.
      if (e instanceof SendError && e.kind === 'insufficient-funds' && /address that pays the network fee/.test(e.message)) throw noPayer(symbol);
      throw e;
    }
    const payer = payerOf({ sponsored: false, receiver, accounts: book, native, fee: BigInt(p.maxFee) });
    const address = book.find((a) => a.index === payer)?.address;
    if (typeof payer !== 'number' || !address) throw noPayer(symbol);
    return { ...p, from: payer, fromAddress: address.toLowerCase() };
  };

  /**
   * "Max" of a call that holds its amount (a make private, a public swap) of the native currency:
   * `preview` of `sample`, for the gas, then of the balance less the most fee.
   * ponytail: a fee that rises between the two previews makes the second one fail with "not enough";
   * the user checks again. A loop that tries again with the new fee if that is seen.
   */
  const maxOfCall = async (n: NetworkInfo, address: string, sample: (balance: bigint) => bigint, preview: (amount: string) => Promise<SendPreview>): Promise<SendPreview> => {
    const { symbol, decimals } = n.nativeCurrency;
    const before = await balanceAt(n, address);
    if (sample(before) <= 0n) throw new SendError(`There is not enough ${symbol} to pay the network fee.`, 'insufficient-funds');
    const first = roomFor(await preview(formatUnits(sample(before), decimals)));
    const balance = await balanceAt(n, address);
    const amount = balance - BigInt(first.maxFee);
    if (amount <= 0n) throw new SendError(`There is not enough ${symbol} to pay the network fee.`, 'insufficient-funds');
    return maxCall(first, await preview(formatUnits(amount, decimals)), balance);
  };

  /** The whole balance of a token at a public address. Its network fee is paid in the native currency. */
  const tokenAt = async (n: NetworkInfo, token: string, address: string): Promise<bigint> => {
    const provider = providerFor(n);
    try {
      const raw = await read(provider, token, address);
      if (raw <= 0n) throw new SendError('There is nothing to send at this address.', 'insufficient-funds');
      return raw;
    } catch (e) {
      throw mapError(e);
    } finally {
      provider.destroy();
    }
  };

  /** RAILGUN's fee on what goes into the private balance. The preview loaded the network in the engine. */
  const shieldFee = async (n: NetworkInfo): Promise<number> => (await engine.send<{ shield: number; unshield: number }>({ type: 'railgunFees', networkName: RAILGUN_NETWORKS[n.key]! })).shield;

  /** A send from its start until it is broadcast. */
  let sending = false;

  return {
    preview: async (request) => {
      const route = routeOf(request, balances.getState().railgunAddress);
      const n = networks.getState().networks.find((x) => x.key === request.from.network);
      if (!n) throw invalid('That network is not in the list.');
      const token = request.token?.toLowerCase() ?? null;
      const asset = token ? tokens.getState().tokens.find((t) => t.chainId === n.chainId && t.address === token) : n.nativeCurrency;
      if (!asset) throw invalid('That token is not in the list of this network.');
      const max = request.amount === 'max';
      const addressOf = (index: number): string => {
        const address = accounts.getState().accounts.find((a) => a.index === index)?.address;
        if (!address) throw invalid('That account is not in the address book.');
        return address;
      };
      const far = request.to.network === n.key ? null : networks.getState().networks.find((x) => x.key === request.to.network);
      if (far === undefined) throw invalid('That network is not in the list.');
      const same = far && request.buy === undefined ? sameAsset(n, token, far) : null;
      if (same === undefined) throw invalid(`${asset.symbol} does not go to ${far!.shortName} as itself. Choose what arrives there.`);
      const buy = request.buy?.toLowerCase() ?? same;
      if (!far && (route === 'private-swap' || route === 'public-swap') && !swaps?.services(n.chainId).length) {
        const usdc = n.builtIn ? SWAPS[n.key]?.usdc : undefined;
        if (!usdc || !((token === null && buy === usdc) || (token === usdc && buy === null))) {
          throw invalid(usdc ? `Only ${n.nativeCurrency.symbol} and USDC can be swapped on ${n.shortName} now.` : `A swap does not run on ${n.shortName} yet.`);
        }
      }

      const { at } = request.from;
      if (at === 'private') {
        const amount = max ? formatUnits(spendableOf(n, token), asset.decimals) : request.amount;
        const draft = { network: n.key, amount };
        if (route === 'private-swap') {
          // To a 0x address: one of the wallet's accounts, or someone's. Else it comes back.
          const out = typeof request.to.at === 'number' ? addressOf(request.to.at) : /^(private$|0zk)/i.test(request.to.at.trim()) ? undefined : request.to.at.trim();
          const p = await withPayer(n, out?.toLowerCase() ?? null, (from) => spend.previewSwap({ ...draft, sell: token, buy, from, ...(out ? { to: out } : {}), ...(far ? { toNetwork: far.key } : {}) }));
          return payPreviewOf(p, BigInt(p.amount), out ? null : await shieldFee(n));
        }
        const kind = route === 'transfer' ? 'transfer' : 'unshield';
        const to = typeof request.to.at === 'number' ? addressOf(request.to.at) : request.to.at.trim();
        const p = await withPayer(n, kind === 'unshield' ? to.toLowerCase() : null, (from) => spend.preview({ ...draft, kind, token, to, from }));
        return payPreviewOf(p, BigInt(p.amount));
      }

      const address = addressOf(at);
      const amount = max && token ? formatUnits(await tokenAt(n, token, address), asset.decimals) : request.amount;
      const draft = { network: n.key, from: at };
      const whole = max && token === null;
      if (route === 'send') {
        const to = typeof request.to.at === 'number' ? addressOf(request.to.at) : request.to.at;
        // The gas and the fees, with the smallest amount; then the balance as the network has it now.
        const p = whole
          ? maxPreview(await send.preview({ ...draft, to, token, amount: formatUnits(1n, asset.decimals) }), await balanceAt(n, address))
          : await send.preview({ ...draft, to, token, amount });
        return payPreviewOf(p, BigInt(p.amount));
      }
      // The rules gave 'public-swap' for the same address, or for the own private balance.
      const into = route === 'public-swap' && !far && request.to.at !== at ? ('private' as const) : null;
      const arrives = far ? { network: far.key, to: typeof request.to.at === 'number' ? addressOf(request.to.at) : request.to.at } : null;
      const step = (text: string) => (route === 'shield' ? shield.preview({ ...draft, token, amount: text }) : publicSwap.preview({ ...draft, sell: token, buy, amount: text, ...(into ? { into } : {}), ...(arrives ? { arrives } : {}) }));
      // A swap's sample is half the balance: a quote of one base unit can be 0, and the pool refuses it.
      const p = whole ? await maxOfCall(n, address, (b) => (route === 'shield' ? 1n : b / 2n), step) : await step(amount);
      return payPreviewOf(p, p.kind === 'approve' ? parseAmount(amount, asset.decimals) : BigInt(p.amount), into && (await shieldFee(n)));
    },

    send: async (p) => {
      // Two at a time from one address would get the same nonce.
      if (sending) throw invalid('Another transaction is being sent. Wait for it to end.');
      sending = true;
      try {
        if (p.kind === 'unshield' || p.kind === 'transfer' || p.kind === 'swap' || p.kind === 'recover') return await spend.send(p);
        return await (p.kind === 'public-swap' ? publicSwap : send).send(p);
      } finally {
        sending = false;
      }
    },
  };
};
