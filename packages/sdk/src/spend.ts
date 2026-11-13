import { getAddress, isError } from 'ethers';

import type { AccountsService } from './accounts';
import type { BalancesService } from './balances';
import type { SharedSql } from './db';
import type { PrivateSpend, SpendCall, SpendEstimate, SpendFees } from './engine/protocol';
import { engineKey, normaliseMnemonic } from './keys';
import { RAILGUN_NETWORKS, RAILGUN_WRAPPED, type NetworkInfo, type NetworksState } from './networks';
import type { Engine, Store } from './ports';
import { providerFor } from './rpc';
import { SendError, authorization, fees, mapError, parseAmount, type SendPreview, type SendService } from './send';
import type { WalletService } from './session';
import type { TokensState } from './tokens';

/** A spend of the private balance: make public (`unshield`) or a private send (`transfer`). */
export type SpendDraft = {
  kind: 'unshield' | 'transfer';
  /** The network's key: a network that RAILGUN runs on. */
  network: string;
  /** The HD index of the public address that pays the gas. */
  from: number;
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

export type SpendState = {
  phase: 'locked' | 'ready';
  /** The proof that runs: its network, and its progress from 0 to 1. One at a time. */
  proving: { network: string; progress: number } | null;
};

export type SpendService = Store<SpendState> &
  WalletService & {
    /** Checks the draft and the spendable balance, and gets RAILGUN's gas estimate and the fees. Throws a `SendError`. */
    preview(draft: SpendDraft): Promise<SendPreview>;
    /** Proves the preview's spend, then signs, records and broadcasts it through `send`. Gives the hash. */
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

/** A RAILGUN address: `0zk1` and bech32m characters. The engine checks it in full. */
const RAILGUN_ADDRESS = /^0zk1[02-9ac-hj-np-z]{90,}$/;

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
}: {
  engine: Engine;
  networks: Store<NetworksState>;
  tokens: Store<TokensState>;
  accounts: AccountsService;
  balances: Pick<BalancesService, 'getState' | 'loadNetwork' | 'walletId'>;
  send: Pick<SendService, 'getState' | 'send'>;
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
          (t.kind === 'unshield' || t.kind === 'transfer') &&
          (t.status === 'pending' || (t.confirmedAt != null && updatedAt <= t.confirmedAt && now < t.confirmedAt + SETTLE_MS)),
      );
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
      if (spendable < amount) throw new SendError(`There is not enough spendable ${token ? asset.symbol : `W${asset.symbol}`} in the private balance.`, 'insufficient-funds');

      const fromAddress = accounts.signer(draft.from).address;
      const provider = providerFor(n);
      try {
        await balances.loadNetwork(n.key);
        const f = await fees(provider);
        const spendFees: SpendFees = f.maxFeePerGas != null ? { maxFeePerGas: f.maxFeePerGas, maxPriorityFeePerGas: f.maxPriorityFeePerGas! } : { gasPrice: f.gasPrice! };
        const unwrap = draft.kind === 'unshield' && token === null;
        const spend: PrivateSpend = { kind: draft.kind, networkName, walletId, token: spent, amount, to, unwrap };
        const estimate = await engine.send<SpendEstimate>({ type: 'estimateSpend', spend, encryptionKey: key, fees: spendFees });
        if (mine !== session) throw new SendError('The wallet was locked. Preview it again.', 'invalid');
        // 20% more, as RAILGUN's own limit: too low a limit fails and still costs the fee.
        const gasLimit = (estimate.gasEstimate * 120n) / 100n;
        const maxFee = gasLimit * (f.maxFeePerGas ?? f.gasPrice!);
        if ((await provider.getBalance(fromAddress)) < maxFee) {
          throw new SendError(`There is not enough ${n.nativeCurrency.symbol} at the address that pays the network fee.`, 'insufficient-funds');
        }
        return {
          kind: draft.kind,
          network: n.key,
          chainId: n.chainId,
          from: draft.from,
          fromAddress: fromAddress.toLowerCase(),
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
          spend: { token: spent, unwrap, gasEstimate: estimate.gasEstimate.toString(), session: stamp },
        };
      } catch (e) {
        throw mapError(e);
      } finally {
        provider.destroy();
      }
    },

    send: async (p) => {
      if ((p.kind !== 'unshield' && p.kind !== 'transfer') || !p.spend) throw new SendError('That preview is no private spend.', 'invalid');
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
        const spend: PrivateSpend = { kind: p.kind as PrivateSpend['kind'], networkName, walletId, token: info.token, amount: BigInt(p.amount), to: p.to, unwrap: info.unwrap };
        call = await engine.send<SpendCall>({ type: 'proveSpend', spend, encryptionKey: k, fees: feesOf(p), gasEstimate: BigInt(info.gasEstimate) });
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
      // The chain's own check before any broadcast: a spend over notes that are spent already (the
      // engine had not seen them yet) reverts here, and costs nothing.
      const provider = providerFor(n);
      try {
        await provider.call({
          from: p.fromAddress,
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
