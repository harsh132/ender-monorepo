import { Contract, Interface, getAddress, isError, type AbstractProvider } from 'ethers';

import type { AccountsService } from './accounts';
import type { BalancesService } from './balances';
import type { SharedSql } from './db';
import type { Broadcaster, PrivateRun, PrivateSpend, SpendCall, SpendEstimate, SpendFees } from './engine/protocol';
import { engineKey, normaliseMnemonic } from './keys';
import { RAILGUN_NETWORKS, RAILGUN_WRAPPED, type NetworkInfo, type NetworksState } from './networks';
import type { Engine, Store } from './ports';
import { read } from './public-balances';
import { RAILGUN_ADDRESS } from './recipients';
import { providerFor } from './rpc';
import { SendError, authorization, checksummed, fees, mapError, parseAmount, type SendPreview, type SendService, type SwapDetails, type TxRecord } from './send';
import type { WalletService } from './session';
import { checkedRoute, takesNative, type SwapRouter } from './swap-router';
import type { HttpFetch } from './transport';
import type { TokensState } from './tokens';
import { DEADLINE_S, ERC20, FRESH_S, NATIVE, PERMIT, PERMIT2, POOLS, QUOTER, ROUTER, SLIPPAGE_BPS, SWAPS, abi, v4Swap } from './uniswap';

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

/** A private swap of two tokens of one network. */
export type SwapDraft = {
  network: string;
  /** The HD index of the public address that pays the gas, or `sponsor`. */
  from: number | 'sponsor';
  /** What leaves the private balance, and what comes back: null for the native currency (its wrapped token). No `buy`: USDC for the native currency, else the native currency. */
  sell: string | null;
  buy?: string | null;
  /** In whole tokens of what is sold. */
  amount: string;
  /** A 0x address that gets what the swap gives, all of it. Not given: it goes back to the private balance. */
  to?: string;
  /** A bridge, with `to`: the key of another network, where the result arrives. `buy` is then a token of that network. */
  toNetwork?: string;
};

/**
 * The recovery of money that came back to a one-time address that a spend used: a swap's refund, or a
 * payment that its receiver returned. It goes to the private balance.
 */
export type RecoverDraft = {
  network: string;
  /** The HD index of the public address that pays the gas, which the chain then links to the spend that used the address; or `sponsor`. */
  from: number | 'sponsor';
  /** The one-time address (`refunds`). */
  address: string;
  /** Lower case; null for the native currency, which arrives as its wrapped token. Its whole balance at the preview moves. */
  token: string | null;
};

const RELAY = new Interface(['function unwrapBase(uint256)', 'function wrapBase(uint256)']);

/** The run of a preview, or of what will be one: the same rule at the estimate and at the proof. */
const runOf = (
  p: { kind: SendPreview['kind']; to: string; buy?: string | null; receiver?: string; token: string | null; amount: string; railgunFee?: string | null; spend: { token: string; oneTime: string; swap?: Pick<SwapDetails, 'calls' | 'shield' | 'toNetwork'> } },
  networkName: string,
  walletId: string,
): PrivateRun => {
  const { token, oneTime: from, swap } = p.spend;
  const run: PrivateRun = { networkName, walletId, from, unshield: { token, amount: BigInt(p.amount) }, calls: [], pay: null, shield: [] };
  // What the review says that arrives: the amount less RAILGUN's fee.
  if (p.kind === 'unshield') return { ...run, pay: { token: p.token, to: p.to, amount: BigInt(p.amount) - BigInt(p.railgunFee ?? '0') } };
  // What the swap gave, all of it, goes to the receiver. Its last call checked the least. A bridge pays the receiver itself, on the other network.
  if (p.kind === 'swap' && p.receiver && !swap!.toNetwork) run.pay = { token: p.buy!, to: p.receiver, amount: null };
  if (p.kind === 'swap') return { ...run, calls: swap!.calls.map((c) => ({ ...c, value: BigInt(c.value) })), shield: swap!.shield.map((t) => ({ token: t, amount: null })) };
  // A recovery: the money is at the address already. Exactly the amount that the user saw: what came later, or is there in the wrapped token, is another one.
  const amount = BigInt(p.amount);
  return { ...run, unshield: null, calls: p.token === null ? [{ to: from, data: RELAY.encodeFunctionData('wrapBase', [amount]), value: 0n }] : [], shield: [{ token, amount }] };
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
     * A private swap at a one-time address of the wallet, by the best route of the swap services, or on
     * Uniswap v4. What it gives goes back to the private balance, or to a 0x address (`to`); what is left of the
     * sold token goes back. Throws a `SendError`.
     */
    previewSwap(draft: SwapDraft): Promise<SendPreview>;
    /** Money at a used one-time address back to the private balance. It spends no notes, so it waits for no other spend. Throws a `SendError`. */
    previewRecover(draft: RecoverDraft): Promise<SendPreview>;
    /** Proves the preview's spend or swap (a recovery has no proof), then signs, records and broadcasts it through `send`. Gives the hash. */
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

/**
 * How long after its send a spend with no hash (the sponsor or the broadcaster gave no clear answer, or
 * a lock came first) holds new ones of its network. A scan of the private balance that starts after this
 * and does not find it ends it as failed.
 */
const LOST_MS = 15 * 60_000;

/** After a look for a spend that failed (an RPC gave no answer): how long until the next one. */
const LOOK_AGAIN_MS = 15_000;

/** How long the RPC is asked for the transaction that a broadcaster names, and how often: it can come to the RPC a moment after the answer. A lock can wait for it. */
const ANSWER_MS = 20_000;
const ANSWER_POLL_MS = 1_000;

/** Whether the calldata of a transaction that spent the notes has all that a spend makes: the proof binds it to these commitments. */
const makes = (data: string, commitments: readonly string[] | undefined): boolean => {
  const hex = data.toLowerCase();
  return !!commitments?.length && commitments.every((c) => hex.includes(c.replace(/^0x/, '').toLowerCase()));
};

const NOT_OPEN = 'The history of the transactions is not open. Lock the wallet, unlock it, then try again.';

/** Different for each unlock in this process: a preview from an earlier unlock is not sent. */
let unlocks = 0;

/**
 * Ender's sponsor: it sends a proved private spend from its own address and pays the gas, so no
 * address of the user's is linked to the spend on chain (Canon's `apps/sponsor`, `POST /relay`).
 * `chainIds`: the networks that it serves.
 */
export type SponsorOptions = { url: string; chainIds: readonly number[] };

/** The end of each error after which the sponsor or the broadcaster may have sent the spend. */
const MAY_ARRIVE = 'The spend may still arrive: the private balance shows it after the next scan.';

/**
 * Whether an error of `spend.send` leaves the spend able to arrive, with no hash to watch: the
 * sponsor or the broadcaster got the request and gave no clear answer. The history has it, as pending,
 * until a scan finds it or it is lost. A host must not show it as "nothing was sent",
 * or offer a second try at once: a second spend can use other notes, and pay two times.
 */
export const mayStillArrive = (e: unknown): boolean => e instanceof SendError && e.message.endsWith(MAY_ARRIVE);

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
 * Payments from the private balance, private swaps and recoveries. A payment to a 0x address and a swap
 * run at a one-time address of the wallet, new for each (`PrivateRun`): the receiver sees that address,
 * and what comes back to it later is the wallet's (`refunds`). Only a payment through a broadcaster
 * goes straight from RAILGUN's contract: no broadcaster sends a transaction that fails as a whole.
 * The gas is paid by a public address of the wallet, by Ender's sponsor or by a broadcaster. The engine estimates the gas with a dummy proof;
 * at the send it proves (seconds to minutes), and the send service signs, records and broadcasts the
 * proved call with the preview's gas limit and fees. The public address that pays is linked on
 * chain to the private spend: the UI says so.
 */
export const createSpend = ({
  engine: host,
  networks,
  tokens,
  accounts,
  balances,
  send,
  sponsor,
  swaps,
  broadcasterMaxFeeRatio = 2,
  lostMs = LOST_MS,
  answerMs = ANSWER_MS,
  fetch: request = (url, init) => fetch(url, init),
}: {
  engine: Engine;
  networks: Store<NetworksState>;
  tokens: Store<TokensState>;
  accounts: AccountsService;
  balances: Pick<BalancesService, 'getState' | 'subscribe' | 'loadNetwork' | 'walletId' | 'refresh'>;
  send: Pick<SendService, 'getState' | 'subscribe' | 'send' | 'expect' | 'settle'>;
  /** Ender's sponsor. Without it, only a public address can pay the gas. */
  sponsor?: SponsorOptions;
  /** The swap services. Without them, only Uniswap's pools of the native currency and USDC. */
  swaps?: SwapRouter;
  /** The most that a RAILGUN broadcaster may ask, as a multiple of the gas's cost (default 2). */
  broadcasterMaxFeeRatio?: number;
  /** How long a spend with no clear answer holds new ones (default 15 minutes). */
  lostMs?: number;
  /** How long the RPC is asked for the transaction that a broadcaster names (default 20 s). */
  answerMs?: number;
  /** How the sponsor is reached: the transport's `fetch` sends it through Nox, as the RPC requests. */
  fetch?: HttpFetch;
}): SpendService => {
  const engine: Pick<Engine, 'send' | 'onEvent'> = {
    onEvent: (listener) => host.onEvent(listener),
    send: (command) =>
      host.send<never>(command).catch((e: unknown) => {
        // The engine checks a finished tree at the first payment when the scan could not
        // (`packages/engine/src/fast-trees.ts`). Only a scan reads the notes again, so one starts now.
        if (!/do not match the RAILGUN contract/.test(e instanceof Error ? e.message : String(e))) throw e;
        void balances.refresh().catch(() => {});
        throw Object.assign(new SendError('A check of the private balance failed, so the wallet reads it again. Try again when that is done.', 'invalid'), { cause: e });
      }),
  };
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

  /**
   * Why no new spend can start on this network, or null: one is pending, or the engine has not seen
   * the last one that ended (and `SETTLE_MS` did not pass). With no history, a spend that waits is not known.
   */
  const blocked = (chainId: number, network: string): string | null => {
    const { phase, transactions } = send.getState();
    if (phase !== 'ready') return NOT_OPEN;
    if (transactions.some((t) => t.chainId === chainId && t.hash === null && t.status === 'pending' && t.kind !== 'recover')) {
      return 'The wallet does not know yet if the last private spend on this network went through. It looks after each read of the private balance: try again after the next one.';
    }
    const updatedAt = balances.getState().scans.find((s) => s.network === network)?.updatedAt ?? 0;
    const now = Date.now();
    const waits = transactions.some(
      (t) =>
        t.chainId === chainId &&
        (t.kind === 'unshield' || t.kind === 'transfer' || t.kind === 'swap') &&
        (t.status === 'pending' || (t.confirmedAt != null && updatedAt <= t.confirmedAt && now < t.confirmedAt + SETTLE_MS)),
    );
    return waits ? 'A private spend on this network is not settled yet. Try again in a minute.' : null;
  };

  /** Why no recovery from a one-time address can start now, or null: two at one address have the same nonces, and the second would fail on chain. */
  const recovering = (chainId: number, address: string): string | null => {
    const { phase, transactions } = send.getState();
    if (phase !== 'ready') return NOT_OPEN;
    return transactions.some((t) => t.kind === 'recover' && t.chainId === chainId && t.status === 'pending' && t.to?.toLowerCase() === address.toLowerCase())
      ? 'Other money from this one-time address is on its way to the private balance. Wait for that to end, then try again.'
      : null;
  };

  /** By row ID: the network's times (`updatedAt`, `checkedAt`) and the row's state at the last look for a spend, and the timer of its last scan. */
  let looks = new Map<string, { at: string; timer: ReturnType<typeof setTimeout> | null }>();
  let stops: Array<() => void> = [];

  /**
   * The end of a spend that another sent, from what the engine has scanned and the chain's own
   * transaction. The notes alone do not prove it: the same phrase on another device can spend them
   * in another payment. Such a transaction ends this spend: its notes are gone. For a recovery, another
   * transaction proves nothing: anyone can copy its note's public key and shield something else to it. Its own goes to its one-time address.
   */
  const endOf = async (n: NetworkInfo, networkName: string, walletId: string, t: TxRecord): Promise<{ hash: string } | 'lost' | null> => {
    const hashes = await engine.send<string[]>({ type: 'findSpend', networkName, walletId, nullifiers: t.nullifiers ?? [], commitments: t.commitments ?? [] });
    if (!hashes.length) return null;
    if (t.hash && hashes.includes(t.hash)) return { hash: t.hash };
    const provider = providerFor(n);
    try {
      for (const hash of hashes) {
        const tx = await provider.getTransaction(hash);
        if (!tx) throw new Error('The RPC does not give the transaction that spent the notes.');
        if (makes(tx.data, t.commitments) && (t.kind !== 'recover' || tx.to?.toLowerCase() === t.to?.toLowerCase())) return { hash };
      }
      return t.kind === 'recover' ? null : 'lost';
    } finally {
      provider.destroy();
    }
  };

  /**
   * Looks for each spend that another sent and that is not confirmed, after each change of its
   * network's private balance. One that a scan that started after `lostMs` does not find is lost; that
   * scan starts by itself. A lost one is looked for too: it can still arrive, and the history must then show it.
   * One whose transaction reverted too: the same call can have gone through in another transaction,
   * which spent the notes first.
   */
  const look = (): void => {
    const walletId = balances.walletId();
    if (!walletId) return;
    for (const t of send.getState().transactions) {
      if (!(t.nullifiers?.length || t.commitments?.length) || t.status === 'confirmed' || (t.hash && t.status === 'pending')) continue;
      const n = networks.getState().networks.find((m) => m.builtIn && m.chainId === t.chainId);
      const networkName = n && RAILGUN_NETWORKS[n.key];
      const scan = n && balances.getState().scans.find((s) => s.network === n.key);
      // No time: the engine did not load the network yet.
      if (!networkName || !scan || (scan.updatedAt ?? scan.checkedAt) == null) continue;
      const last = looks.get(t.id);
      // The row's state too: a look that ended while another hash was pending changed nothing.
      const at = `${scan.updatedAt} ${scan.checkedAt} ${t.hash} ${t.status}`;
      if (last?.at === at) continue;
      const due = t.submittedAt + lostMs;
      const left = due - Date.now();
      looks.set(t.id, { at, timer: last?.timer ?? (left > 0 && t.status === 'pending' ? setTimeout(() => void balances.refresh().catch(() => {}), left) : null) });
      const late = scan.checkedAt != null && scan.checkedAt >= due;
      // The scan that ended started too early to prove the loss (it ran when the timer asked for one): one more.
      if (left <= 0 && !late && t.status === 'pending' && scan.status === 'done') void balances.refresh().catch(() => {});
      const mine = session;
      void endOf(n, networkName, walletId, t)
        .then((end) => (mine === session && (end ?? late) ? send.settle(t.id, end ?? 'lost') : undefined))
        // A failed look ends nothing: the wallet looks again.
        .catch(() => {
          const seen = looks.get(t.id);
          if (mine !== session || seen?.at !== at) return;
          setTimeout(() => {
            if (mine !== session) return;
            seen.at = '';
            look();
          }, LOOK_AGAIN_MS);
        });
    }
  };

  /**
   * Gives a proved spend to another that sends it (`go`: the sponsor, a broadcaster). The record comes
   * first: after it, a lock, a crash or no clear answer leaves a row that the next scan ends, and that
   * holds new spends until then. An error after which the spend cannot arrive takes the row away.
   */
  const handOver = async (p: SendPreview, call: SpendCall, account: string, source: 'sponsor' | 'broadcaster', go: () => Promise<string>): Promise<string> => {
    const id = await send.expect(p, call, account, source);
    let hash: string;
    try {
      hash = await go();
    } catch (e) {
      if (!mayStillArrive(e)) await send.settle(id, 'refused').catch(() => {});
      throw e;
    }
    // It is sent: a write that fails leaves the row to the next scan.
    await send.settle(id, { hash }).catch(() => {});
    // The row's own: a scan can have found the spend in another transaction before this answer.
    return send.getState().transactions.find((t) => t.id === id)?.hash ?? hash;
  };

  /**
   * Whether the transaction that a broadcaster named is this spend. RAILGUN's client gives the hash
   * of any transaction that spent the same notes when the broadcaster does not answer, and that one
   * can be another payment (the same phrase on another device); a broadcaster can also name any hash.
   * It must be the proved call itself: other calldata can have the same commitments in a place that does nothing.
   * False when the RPC does not know it in time, too: then the scan finds the end.
   */
  const isSpend = async (n: NetworkInfo, hash: string, call: SpendCall): Promise<boolean> => {
    const mine = session;
    const provider = providerFor(n);
    let ended = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const asked = async (): Promise<boolean> => {
      while (!ended && mine === session) {
        const tx = await provider.getTransaction(hash).catch(() => null);
        if (tx) return tx.to?.toLowerCase() === call.to.toLowerCase() && tx.data.toLowerCase() === call.data.toLowerCase();
        await new Promise((ok) => setTimeout(ok, ANSWER_POLL_MS));
      }
      return false;
    };
    try {
      // The limit is on the whole: one request of an RPC that stalls can take minutes.
      return await Promise.race([asked(), new Promise<boolean>((ok) => (timer = setTimeout(() => ok(false), answerMs)))]);
    } finally {
      ended = true;
      clearTimeout(timer);
      provider.destroy();
    }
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
      throw new SendError(`Ender's sponsor did not answer. ${MAY_ARRIVE}`, 'network');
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
    throw new SendError(`Ender's sponsor gave no clear answer. ${MAY_ARRIVE}`, 'network');
  };

  /** The broadcaster of a preview (`from: 'broadcaster'`), as the engine takes it. */
  const broadcasterOf = (p: SendPreview): Broadcaster | null => {
    const b = p.spend?.broadcaster;
    return p.from === 'broadcaster' && b ? { railgunAddress: b.railgunAddress, tokenAddress: b.tokenAddress, feePerUnitGas: BigInt(b.feePerUnitGas), feesID: b.feesID, expiration: b.expiration } : null;
  };

  const feesOf = (p: Pick<SendPreview, 'gasPrice' | 'maxFeePerGas' | 'maxPriorityFeePerGas'>): SpendFees =>
    p.gasPrice != null ? { gasPrice: BigInt(p.gasPrice) } : { maxFeePerGas: BigInt(p.maxFeePerGas!), maxPriorityFeePerGas: BigInt(p.maxPriorityFeePerGas!) };

  /** The gas of a run. A call of it that fails fails the estimate: `why` is then the message. */
  const estimateRun = async (run: PrivateRun, encryptionKey: string, why: string): Promise<SpendEstimate> => {
    try {
      return await engine.send<SpendEstimate>({ type: 'estimateRun', run, encryptionKey });
    } catch (e) {
      // RAILGUN's words for a call that failed.
      if (/revert|RelayAdapt|CallFailed/i.test(e instanceof Error ? e.message : String(e))) throw Object.assign(new SendError(why, 'invalid'), { cause: e });
      throw e;
    }
  };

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
      for (const stop of stops) stop();
      // The rows can open after the first scan, and the other way round.
      stops = [balances.subscribe(look), send.subscribe(look)];
      look();
    },
    close: () => {
      session += 1;
      key = null;
      for (const stop of stops) stop();
      stops = [];
      for (const { timer } of looks.values()) if (timer) clearTimeout(timer);
      looks = new Map();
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
      const why = sending ? 'A private spend on this network is not settled yet. Try again in a minute.' : blocked(n.chainId, n.key);
      if (why) throw new SendError(why, 'invalid');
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
      if (viaBroadcaster && draft.kind === 'unshield' && token === null) throw new SendError(`A broadcaster cannot make public as ${asset.symbol}. Make it public as W${asset.symbol}, or pay the gas another way.`, 'invalid');
      if (spendable < amount) {
        throw new SendError(`There is not enough spendable ${token ? asset.symbol : `W${asset.symbol}`} in the private balance.`, 'insufficient-funds');
      }

      const fromAddress = typeof draft.from === 'number' ? accounts.signer(draft.from).address.toLowerCase() : null;
      const provider = providerFor(n);
      try {
        await balances.loadNetwork(n.key);
        // Sent by another (the sponsor, a broadcaster): one legacy gas price, as the proof's least.
        const f = sponsored || viaBroadcaster ? await sponsorFees(provider) : await fees(provider);
        const spendFees: SpendFees = f.maxFeePerGas != null ? { maxFeePerGas: f.maxFeePerGas, maxPriorityFeePerGas: f.maxPriorityFeePerGas! } : { gasPrice: f.gasPrice! };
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
        const oneTime = draft.kind === 'unshield' && !broadcaster ? await engine.send<string>({ type: 'oneTimeAddress', networkName, walletId }) : undefined;
        if (mine !== session) throw new SendError('The wallet was locked. Preview it again.', 'invalid');
        const feeBps = oneTime ? BigInt((await engine.send<{ shield: number; unshield: number }>({ type: 'railgunFees', networkName })).unshield) : 0n;
        const estimate = oneTime
          ? await estimateRun(runOf({ kind: 'unshield', to, token, amount: amount.toString(), railgunFee: ((amount * feeBps) / 10_000n).toString(), spend: { token: spent, oneTime } }, networkName, walletId), key, 'The payment would fail on chain: the receiver may refuse it, or the private balance may not be up to date yet.')
          : await engine.send<SpendEstimate>({ type: 'estimateSpend', spend: { kind: draft.kind, networkName, walletId, token: spent, amount, to }, encryptionKey: key, fees: spendFees, sponsored, ...(broadcaster ? { broadcaster } : {}) });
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
          railgunFee: draft.kind === 'unshield' ? ((amount * (oneTime ? feeBps : BigInt(estimate.feeBasisPoints))) / 10_000n).toString() : null,
          spend: {
            token: spent,
            ...(oneTime ? { oneTime } : {}),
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
      const far = draft.toNetwork ? networks.getState().networks.find((m) => m.key === draft.toNetwork) : undefined;
      if (draft.toNetwork && (!far || draft.to === undefined)) throw new SendError('That network is not in the list.', 'invalid');
      const services = swaps?.services(n.chainId, far?.chainId).map((x) => x.name) ?? [];
      if (far && !services.length) throw new SendError(`Money cannot go from ${n.shortName} to ${far.shortName} yet.`, 'invalid');
      if (!networkName || (!venue && !services.length)) throw new SendError('A private swap does not run on that network.', 'invalid');
      const walletId = balances.walletId();
      const { phase } = balances.getState();
      if (!key || !walletId || (phase !== 'syncing' && phase !== 'ready')) throw new SendError('The private balance is not open yet.', 'invalid');
      const why = sending ? 'A private spend on this network is not settled yet. Try again in a minute.' : blocked(n.chainId, n.key);
      if (why) throw new SendError(why, 'invalid');
      const sponsored = sponsors(draft.from, n);
      // This unlock's name, now: a lock during the quote or the estimate must not give the preview the next one's.
      const mine = session;
      const stamp = unlock;
      const sell = draft.sell?.toLowerCase() ?? null;
      const buy = draft.buy === undefined ? (sell === null && venue ? venue.usdc : null) : (draft.buy?.toLowerCase() ?? null);
      const wrapped = RAILGUN_WRAPPED[n.key]!;
      // In the private balance the native currency is its wrapped token, on both sides.
      const [spent, got] = [sell ?? wrapped, far ? buy : (buy ?? wrapped)];
      const pool = !!venue && !far && ((sell === null && buy === venue.usdc) || (sell === venue.usdc && buy === null));
      if (!services.length && !pool) throw new SendError(`Only ${n.nativeCurrency.symbol} and USDC can be swapped privately on ${n.shortName}.`, 'invalid');
      if (!far && spent === got) throw new SendError('A swap needs two different tokens.', 'invalid');
      const assetOf = (token: string | null, on = n) => {
        const asset = token ? tokens.getState().tokens.find((t) => t.chainId === on.chainId && t.address === token) : { ...on.nativeCurrency, builtIn: true };
        if (!asset) throw new SendError('That token is not in the list of this network.', 'invalid');
        return asset;
      };
      const sold = assetOf(sell);
      const bought = assetOf(buy, far);
      const receiver = draft.to === undefined ? undefined : checksummed(draft.to).toLowerCase();
      const amount = parseAmount(draft.amount, sold.decimals);
      const spendable = balances
        .getState()
        .balances.filter((b) => b.network === n.key && b.token === spent && b.bucket === 'Spendable')
        .reduce((sum, b) => sum + BigInt(b.raw), 0n);
      if (spendable < amount) throw new SendError(`There is not enough spendable ${sell ? sold.symbol : `W${sold.symbol}`} in the private balance.`, 'insufficient-funds');

      const fromAddress = typeof draft.from === 'number' ? accounts.signer(draft.from).address.toLowerCase() : null;
      const provider = providerFor(n);
      try {
        if (far && buy === null) await takesNative(far, receiver!);
        await balances.loadNetwork(n.key);
        const f = sponsored ? await sponsorFees(provider) : await fees(provider);
        const oneTime = await engine.send<string>({ type: 'oneTimeAddress', networkName, walletId });
        // RAILGUN's fee comes off before the one-time address has the tokens: the calls must spend what
        // it really gets, or RAILGUN's estimate and the swap fail.
        const railgun = await engine.send<{ shield: number; unshield: number }>({ type: 'railgunFees', networkName });
        const feeBps = BigInt(railgun.unshield);
        const swapped = amount - (amount * feeBps) / 10_000n;
        type Plan = Pick<SwapDetails, 'service' | 'deadline' | 'shield' | 'toNetwork' | 'seconds'> & { quote: bigint; minOut: bigint; calls: PrivateRun['calls'] };
        /** The tokens whose whole balance goes back: the bought one, when no one else gets it, and the sold one, when the swap left some. */
        const back = receiver ? [spent] : [got!, spent];
        const least = (quote: bigint): bigint => (quote * (10_000n - SLIPPAGE_BPS)) / 10_000n;

        /** A route of the swap services, between two tokens. The last call fails when less than the least arrived, whatever the service's contract does. */
        const routed = async (names: string[]): Promise<Plan> => {
          const deadline = Math.floor(Date.now() / 1000) + DEADLINE_S;
          const r = await checkedRoute(swaps!, { chainId: n.chainId, sell: { token: spent, decimals: sold.decimals }, buy: { token: got, decimals: bought.decimals }, amount: swapped, taker: oneTime, slippageBps: SLIPPAGE_BPS, deadline, services: names, ...(far ? { arrives: { chainId: far.chainId, receiver: receiver! } } : {}) });
          // A bridge's least is in the service's call: who pays out must give it. A swap's is checked by the last call.
          const minOut = far ? r.least : least(r.quote);
          return {
            service: r.service,
            quote: r.quote,
            minOut,
            deadline,
            calls: [
              { to: spent, data: ERC20.encodeFunctionData('approve', [r.to, swapped]), value: 0n },
              { to: r.to, data: r.data, value: 0n },
              // To itself: it fails when the address has less. What someone put at the new address before counts too: the balance still gets the least.
              ...(far ? [] : [{ to: got!, data: ERC20.encodeFunctionData('transfer', [oneTime, minOut]), value: 0n }]),
            ],
            shield: back,
            ...(far ? { toNetwork: far.key, ...(r.seconds ? { seconds: r.seconds } : {}) } : {}),
          };
        };

        /** Uniswap v4's pools of the native currency and USDC, quoted on the network's RPC. */
        const pooled = async (): Promise<Plan> => {
          const { router, quoter: at, usdc } = venue!;
          const quoter = new Contract(at, QUOTER, provider);
          const zeroForOne = sell === null;
          const quotes = await Promise.all(
            POOLS.map(async (pool) => {
              const key = { currency0: NATIVE, currency1: usdc, fee: pool[0], tickSpacing: pool[1], hooks: NATIVE };
              const [out] = (await quoter.quoteExactInputSingle!.staticCall({ poolKey: key, zeroForOne, exactAmount: swapped, hookData: '0x' }).catch(() => [0n])) as [bigint];
              return { pool, out };
            }),
          );
          const best = quotes.reduce((a, b) => (b.out > a.out ? b : a));
          if (best.out === 0n) throw new SendError('No Uniswap pool gave a quote for this swap.', 'invalid');
          const minOut = least(best.out);
          const deadline = Math.floor(Date.now() / 1000) + DEADLINE_S;
          const swapInput = v4Swap(usdc, best.pool, zeroForOne, swapped, minOut);
          // The native swap: V4_SWAP, then SWEEP of the router's native balance to the one-time address.
          const sweep = abi.encode(['address', 'address', 'uint256'], [NATIVE, oneTime, 0n]);
          const execute = (value: bigint) => ({
            to: router,
            data: zeroForOne
              ? ROUTER.encodeFunctionData('execute', ['0x1004', [swapInput, sweep], deadline])
              : ROUTER.encodeFunctionData('execute', ['0x10', [swapInput], deadline]),
            value,
          });
          // The native currency: unwrap all, swap, wrap what is left. USDC: Permit2 moves it for the
          // router, for exactly this amount; the native currency that comes out is wrapped.
          const calls: PrivateRun['calls'] = zeroForOne
            ? [{ to: oneTime, data: RELAY.encodeFunctionData('unwrapBase', [0n]), value: 0n }, execute(swapped), { to: oneTime, data: RELAY.encodeFunctionData('wrapBase', [0n]), value: 0n }]
            : [
                { to: usdc, data: ERC20.encodeFunctionData('approve', [PERMIT2, swapped]), value: 0n },
                { to: PERMIT2, data: PERMIT.encodeFunctionData('approve', [usdc, router, swapped, deadline]), value: 0n },
                execute(0n),
                { to: oneTime, data: RELAY.encodeFunctionData('wrapBase', [0n]), value: 0n },
              ];
          return { service: 'Uniswap', quote: best.out, minOut, deadline, calls, shield: back };
        };

        /** The services, then without the one whose swap fails in the estimate, then the pools. */
        const planned = async (names: string[]): Promise<{ plan: Plan; estimate: SpendEstimate }> => {
          let plan: Plan | null = null;
          try {
            plan = names.length ? await routed(names) : await pooled();
            if (mine !== session) throw new SendError('The wallet was locked. Preview it again.', 'invalid');
            const calls = plan.calls.map((c) => ({ ...c, value: c.value.toString() }));
            const run = runOf({ kind: 'swap', to: oneTime, token: sell, buy, receiver, amount: amount.toString(), spend: { token: spent, oneTime, swap: { calls, shield: plan.shield, toNetwork: plan.toNetwork } } }, networkName, walletId);
            return { plan, estimate: await estimateRun(run, key!, receiver ? 'The swap would fail on chain: the receiver may refuse it, the price may have moved, or the private balance may not be up to date yet.' : 'The swap would fail on chain: the price may have moved, or the private balance may not be up to date yet. Try again.') };
          } catch (e) {
            const others = plan ? names.filter((x) => x !== plan!.service) : [];
            if (mine !== session || !names.length || (!others.length && !pool)) throw e;
            return planned(others);
          }
        };
        const { plan, estimate } = await planned(services);
        {
          if (mine !== session) throw new SendError('The wallet was locked. Preview it again.', 'invalid');
          const gasLimit = (estimate.gasEstimate * 120n) / 100n;
          const maxFee = fromAddress ? gasLimit * (f.maxFeePerGas ?? f.gasPrice!) : 0n;
          if (fromAddress && (await provider.getBalance(fromAddress)) < maxFee) {
            throw new SendError(`There is not enough ${n.nativeCurrency.symbol} at the address that pays the network fee.`, 'insufficient-funds');
          }
          const details: SwapDetails = {
            service: plan.service,
            buy,
            buySymbol: bought.symbol,
            buyDecimals: bought.decimals,
            quote: plan.quote.toString(),
            minOut: plan.minOut.toString(),
            deadline: plan.deadline,
            calls: plan.calls.map((c) => ({ to: c.to, data: c.data, value: c.value.toString() })),
            shield: plan.shield,
            ...(plan.toNetwork ? { toNetwork: plan.toNetwork } : {}),
            ...(plan.seconds ? { seconds: plan.seconds } : {}),
          };
          return {
            kind: 'swap',
            network: n.key,
            chainId: n.chainId,
            from: draft.from,
            fromAddress,
            to: getAddress(oneTime),
            token: sell,
            symbol: sold.symbol,
            builtIn: sold.builtIn,
            buy,
            ...(receiver ? { receiver } : {}),
            ...(far ? { toChainId: far.chainId } : {}),
            decimals: sold.decimals,
            amount: amount.toString(),
            gasLimit: gasLimit.toString(),
            maxFeePerGas: f.maxFeePerGas?.toString() ?? null,
            maxPriorityFeePerGas: f.maxPriorityFeePerGas?.toString() ?? null,
            gasPrice: f.gasPrice?.toString() ?? null,
            maxFee: maxFee.toString(),
            call: null,
            railgunFee: ((amount * feeBps) / 10_000n).toString(),
            spend: { token: spent, oneTime, gasEstimate: estimate.gasEstimate.toString(), session: stamp, swap: details },
          };
        }
      } catch (e) {
        throw mapError(e);
      } finally {
        provider.destroy();
      }
    },

    previewRecover: async (draft) => {
      const n = networks.getState().networks.find((m) => m.key === draft.network);
      const networkName = n?.builtIn ? RAILGUN_NETWORKS[n.key] : undefined;
      if (!n || !networkName) throw new SendError('RAILGUN does not run on that network.', 'invalid');
      const walletId = balances.walletId();
      if (!key || !walletId) throw new SendError('The private balance is not open yet.', 'invalid');
      const mine = session;
      const stamp = unlock;
      const sponsored = sponsors(draft.from, n);
      const token = draft.token?.toLowerCase() ?? null;
      const asset = token ? tokens.getState().tokens.find((t) => t.chainId === n.chainId && t.address === token) : { ...n.nativeCurrency, builtIn: true };
      if (!asset) throw new SendError('That token is not in the list of this network.', 'invalid');
      const oneTime = draft.address.toLowerCase();
      const shielded = token ?? RAILGUN_WRAPPED[n.key]!;
      const why = recovering(n.chainId, oneTime);
      if (why) throw new SendError(why, 'invalid');
      const fromAddress = typeof draft.from === 'number' ? accounts.signer(draft.from).address.toLowerCase() : null;
      const provider = providerFor(n);
      try {
        await balances.loadNetwork(n.key);
        const amount = await read(provider, token, oneTime);
        if (amount === 0n) throw new SendError(`There is no ${asset.symbol} at that one-time address.`, 'invalid');
        const f = sponsored ? await sponsorFees(provider) : await fees(provider);
        const spend = { token: shielded, oneTime };
        if (mine !== session) throw new SendError('The wallet was locked. Preview it again.', 'invalid');
        const estimate = await estimateRun(runOf({ kind: 'recover', to: oneTime, token, amount: amount.toString(), spend }, networkName, walletId), key, 'The recovery would fail on chain. Nothing was sent.');
        const railgun = await engine.send<{ shield: number; unshield: number }>({ type: 'railgunFees', networkName });
        if (mine !== session) throw new SendError('The wallet was locked. Preview it again.', 'invalid');
        const gasLimit = (estimate.gasEstimate * 120n) / 100n;
        const maxFee = fromAddress ? gasLimit * (f.maxFeePerGas ?? f.gasPrice!) : 0n;
        if (fromAddress && (await provider.getBalance(fromAddress)) < maxFee) {
          throw new SendError(`There is not enough ${n.nativeCurrency.symbol} at the address that pays the network fee.`, 'insufficient-funds');
        }
        return {
          kind: 'recover',
          network: n.key,
          chainId: n.chainId,
          from: draft.from,
          fromAddress,
          to: getAddress(oneTime),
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
          railgunFee: ((amount * BigInt(railgun.shield)) / 10_000n).toString(),
          spend: { ...spend, gasEstimate: estimate.gasEstimate.toString(), session: stamp },
        };
      } catch (e) {
        throw mapError(e);
      } finally {
        provider.destroy();
      }
    },

    send: async (p) => {
      if ((p.kind !== 'unshield' && p.kind !== 'transfer' && p.kind !== 'swap' && p.kind !== 'recover') || !p.spend) throw new SendError('That preview is no private spend.', 'invalid');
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
      const why = p.kind === 'recover' ? recovering(n.chainId, p.to) : blocked(n.chainId, n.key);
      if (why) throw new SendError(why, 'invalid');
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
        const { oneTime, swap } = info;
        if (oneTime) {
          call = await engine.send<SpendCall>({ type: 'proveRun', run: runOf({ ...p, spend: { token: info.token, oneTime, swap } }, networkName, walletId), encryptionKey: k });
        } else {
          const spend: PrivateSpend = { kind: p.kind as PrivateSpend['kind'], networkName, walletId, token: info.token, amount: BigInt(p.amount), to: p.to };
          const broadcaster = broadcasterOf(p);
          call = await engine.send<SpendCall>({ type: 'proveSpend', spend, encryptionKey: k, fees: feesOf(p), gasEstimate: BigInt(info.gasEstimate), sponsored: p.from === 'sponsor', ...(broadcaster ? { broadcaster } : {}) });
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
        // Over Waku, encrypted to the broadcaster: it checks the fee and the proof of innocence, then sends it.
        return handOver(p, call, account, 'broadcaster', async () => {
          const hash = await engine.send<string>({ type: 'broadcast', networkName, call, broadcaster: b }).catch((e: unknown) => {
            const why = /^The broadcaster refused it: ([\s\S]*)/.exec(e instanceof Error ? e.message : '')?.[1];
            throw new SendError(why === undefined ? `The broadcaster gave no clear answer. ${MAY_ARRIVE}` : `The broadcaster did not send the spend (${why.slice(0, 160)}). Nothing was sent.`, 'network');
          });
          if (!(await isSpend(n, hash, call))) throw new SendError(`The broadcaster gave no clear answer. ${MAY_ARRIVE}`, 'network');
          return hash;
        });
      }
      if (p.from === 'sponsor') {
        // The sponsor simulates it at the real gas price before it sends: the same check as below.
        const account = balances.getState().railgunAddress;
        if (!account) throw new SendError('Unlock the wallet first.', 'invalid');
        return handOver(p, call, account, 'sponsor', () => relay(n.chainId, proved, p.gasPrice!));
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
