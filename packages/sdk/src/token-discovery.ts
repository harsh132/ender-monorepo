import { JsonRpcProvider, id, zeroPadValue, type Log } from 'ethers';

import type { AccountsService } from './accounts';
import { getMeta, setMeta, type SharedSql } from './db';
import { shownNetworks, type NetworkInfo, type NetworksState } from './networks';
import type { Store } from './ports';
import type { WalletService } from './session';
import type { TokensService } from './tokens';

/**
 * What came to the wallet's public addresses, found in the networks' own logs (`eth_getLogs`,
 * through the transport): the tokens here (ERC-20 Transfer logs), the NFTs in `nfts.ts`. Ender's
 * backend gave them from its feed of the user's transfers.
 *
 * Each address keeps, for each network, the last block read (wallet database, `meta`): a scan reads
 * from the oldest of the addresses' blocks (a first one, the last `windowBlocks`), and reads the
 * last `reorgBlocks` again, for a reorg or an RPC that was behind. What a log names (a contract, an
 * NFT) waits in a list, saved with the blocks read in one write, until the list learns it or refuses
 * it (not a token, a name that is an ad); a read that fails leaves it for a later scan, at the end of
 * the list, so that what always fails does not hold up the rest. A refused one is kept with the
 * block where it was seen, while the scans still read that block (the blocks read again, a range that
 * is not done), and does not wait again. At most `learnPerScan` new ones for each network in one
 * scan, and `maxWaiting` waiting: a flood of fake tokens cannot make each scan read hundreds of
 * contracts. A range with more than the list has room for is marked read up to the block before the
 * first one that did not fit, and read from there once the list has room: a flood can delay a real
 * token, not hide it.
 *
 * It scans at each unlock, when a network starts to show, and at each `scan()`; a lock stops it.
 */

export type TokenDiscoveryState = {
  /** `scanning`: a scan runs. */
  phase: 'locked' | 'idle' | 'scanning';
  /** By network key: the last scan of that network failed. */
  errors: Record<string, string>;
};

export type TokenDiscoveryService = Store<TokenDiscoveryState> &
  WalletService & {
    /** Reads the new blocks of each network that shows; what they name is learned. */
    scan(): Promise<void>;
  };

/** What one discovery finds in the logs, and how its list learns it. */
export type DiscoverySpec = {
  /** The `meta` keys' prefix: each discovery keeps its own blocks and lists. */
  name: string;
  /** The topics of each `eth_getLogs` of a range, for the addresses (zero-padded to 32 bytes). */
  filters(to: string[]): Array<Array<string | string[] | null>>;
  /** What a log names, lower case (a token's contract; an NFT's `contract:id`). None: not for this list. */
  keys(log: Log): string[];
  /** On the network's list already, or not to be learned (hidden): such a key does not wait. */
  known(chainId: number): Set<string>;
  /** `done`: learned, or nothing to learn; `refused`: not again while the scans read its block; `retry`: a later scan. */
  learn(n: NetworkInfo, key: string): Promise<'done' | 'refused' | 'retry'>;
  /** The list is open: a scan waits for it. */
  ready(): boolean;
  /** The list's changes: one can start a scan. */
  subscribe(l: () => void): () => void;
};

export type DiscoveryOptions = {
  /** A first scan of an address reads this many blocks back. */
  windowBlocks?: number;
  /** One `eth_getLogs` reads at most this many blocks (free RPCs refuse a larger range). */
  chunkBlocks?: number;
  /** A scan reads at most this many chunks of a network; further behind, it starts at the window again. */
  maxChunks?: number;
  /** Read again at each scan: a reorg's blocks, or an RPC's that was behind. */
  reorgBlocks?: number;
  /** New ones learned in one scan, for each network. */
  learnPerScan?: number;
  /** What waits to be learned, for each network; more is not kept. */
  maxWaiting?: number;
};

const TRANSFER = id('Transfer(address,address,uint256)');

/** The book's live addresses, lower case, and index 0 when the book does not list it (as the public balances). */
export const walletAddresses = (accounts: Pick<AccountsService, 'getState' | 'signer'>): string[] => {
  const book = accounts.getState().accounts;
  const live = book.filter((a) => !a.archived).map((a) => a.address.toLowerCase());
  if (book.some((a) => a.index === 0)) return live;
  try {
    return [accounts.signer(0).address.toLowerCase(), ...live];
  } catch {
    return live;
  }
};

/** A key that a log named, and the first block where the scan saw it. */
type Seen = { a: string; b: number };

export const createLogDiscovery = ({
  networks,
  accounts,
  spec,
  windowBlocks = 10_000,
  chunkBlocks = 2_000,
  maxChunks = 25,
  reorgBlocks = 64,
  learnPerScan = 5,
  maxWaiting = 100,
}: DiscoveryOptions & {
  networks: Store<NetworksState>;
  accounts: Pick<AccountsService, 'getState' | 'signer'>;
  spec: DiscoverySpec;
}): TokenDiscoveryService => {
  const cursorKey = (chainId: number, address: string): string => `${spec.name}.${chainId}.${address}`;
  const waitingKey = (chainId: number): string => `${spec.name}.waiting.${chainId}`;
  const refusedKey = (chainId: number): string => `${spec.name}.refused.${chainId}`;
  let state: TokenDiscoveryState = { phase: 'locked', errors: {} };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<TokenDiscoveryState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };
  let db: SharedSql | null = null;
  let generation = 0;
  /** One scan at a time; a scan asked for during one runs after it. */
  let running: Promise<void> | null = null;
  let again = false;
  /** The networks that a scan of this generation read (or tried): a network that starts to show is scanned. */
  let scanned = new Set<string>();
  let offs: Array<() => void> = [];
  /** The user can turn test networks off while a scan runs: each step asks again. */
  const shows = (n: NetworkInfo): boolean => shownNetworks(networks.getState()).some((m) => m.key === n.key);
  const start = (): void => {
    if (!db || networks.getState().phase !== 'ready' || !spec.ready()) return;
    const shown = shownNetworks(networks.getState());
    // A network that stopped showing is scanned again when it shows again.
    for (const k of scanned) if (!shown.some((n) => n.key === k)) scanned.delete(k);
    if (shown.every((n) => scanned.has(n.key))) return;
    // In the background: the unlock does not wait for the networks' logs.
    void scan().catch(() => {});
  };

  /** A list in `meta`; one that is not a list is empty. */
  const readList = async (d: Parameters<typeof getMeta>[0], key: string): Promise<Seen[]> => {
    try {
      const v = JSON.parse((await getMeta(d, key)) ?? '[]') as unknown;
      return Array.isArray(v) ? v.filter((x): x is Seen => typeof x?.a === 'string' && Number.isInteger(x?.b)) : [];
    } catch {
      return [];
    }
  };

  /**
   * Reads the new blocks of `n` for `to`; what each range names joins the waiting list, saved with
   * the addresses' blocks in one write. The network's RPCs in turn (many free ones refuse a log
   * query with no contract in it, or a long range): the next one goes on from the blocks saved.
   * None that answers: the last one's error.
   */
  const scanNetwork = async (d: SharedSql, n: NetworkInfo, to: string[], mine: number): Promise<void> => {
    const filters = spec.filters(to.map((a) => zeroPadValue(a, 32)));
    let last: unknown = new Error('The network has no RPC.');
    const chunk = Math.min(chunkBlocks, n.logBlocks ?? chunkBlocks);
    for (const url of n.rpcUrls) {
      if (!shows(n)) return;
      const provider = new JsonRpcProvider(url, n.chainId, { staticNetwork: true, batchMaxCount: 1 });
      try {
        const latest = await provider.getBlockNumber();
        // Each address from its own block, a few back (a reorg); a new one, or one too far behind, from the window.
        const starts = await Promise.all(
          to.map(async (a) => {
            const saved = Number((await getMeta(d, cursorKey(n.chainId, a))) ?? NaN);
            return Number.isFinite(saved) && latest - saved <= chunkBlocks * maxChunks ? Math.max(0, saved + 1 - reorgBlocks) : Math.max(0, latest - windowBlocks + 1);
          }),
        );
        const start = Math.min(...starts);
        let from = start;
        while (from <= latest) {
          if (mine !== generation || !shows(n)) return;
          const end = Math.min(latest, from + chunk - 1);
          // One query for each filter, in turn (batches of one), then in the chain's order.
          const logs: Log[] = [];
          for (const topics of filters) logs.push(...(await provider.getLogs({ fromBlock: from, toBlock: end, topics })));
          logs.sort((x, y) => x.blockNumber - y.blockNumber || x.index - y.index);
          // Each key's first block, in the order of the logs.
          const first = new Map<string, number>();
          for (const l of logs) for (const k of spec.keys(l)) if (!first.has(k)) first.set(k, l.blockNumber);
          if (mine !== generation) return;
          const waiting = await readList(d, waitingKey(n.chainId));
          // Below the scan's first block, a refusal is not seen again (the blocks are read): it goes.
          const refused = (await readList(d, refusedKey(n.chainId))).filter((r) => r.b >= start);
          const skip = spec.known(n.chainId);
          for (const x of [...waiting, ...refused]) skip.add(x.a);
          // Not what waits, was refused, or is in the list already: those would fill the list again at each read.
          const fresh = [...first.keys()].filter((a) => !skip.has(a));
          const room = Math.max(0, maxWaiting - waiting.length);
          waiting.push(...fresh.slice(0, room).map((a) => ({ a, b: first.get(a)! })));
          // A full list: read up to the block before the first one that did not fit, and from there once the list has room.
          const unfit = fresh[room];
          const done = unfit === undefined ? end : first.get(unfit)! - 1;
          await d.transaction(async (tx) => {
            await setMeta(tx, waitingKey(n.chainId), JSON.stringify(waiting));
            await setMeta(tx, refusedKey(n.chainId), JSON.stringify(refused));
            for (const a of to) {
              const saved = Number((await getMeta(tx, cursorKey(n.chainId, a))) ?? NaN);
              // Never back: an address that read further keeps its blocks.
              if (done >= 0 && !(saved >= done)) await setMeta(tx, cursorKey(n.chainId, a), String(done));
            }
          });
          if (unfit !== undefined) return;
          from = end + 1;
        }
        return;
      } catch (e) {
        last = e;
      } finally {
        provider.destroy();
      }
    }
    throw last;
  };

  /** Up to `learnPerScan` of the network's waiting keys to the list; one to retry goes to the end of the list. */
  const learnWaiting = async (d: SharedSql, n: NetworkInfo, mine: number): Promise<void> => {
    const waiting = await readList(d, waitingKey(n.chainId));
    const known = spec.known(n.chainId);
    const done = new Set<string>();
    const retry = new Set<string>();
    const refused: Seen[] = [];
    let tried = 0;
    for (const { a, b } of waiting) {
      if (mine !== generation || !shows(n)) break;
      if (known.has(a)) {
        done.add(a);
        continue;
      }
      if (tried >= learnPerScan) break;
      tried++;
      // Only a known refusal (not a token, an ad) drops it; anything else (the network, the database) waits for a later scan.
      const r = await spec.learn(n, a).catch(() => 'retry' as const);
      if (r === 'retry') retry.add(a);
      else {
        done.add(a);
        if (r === 'refused') refused.push({ a, b });
      }
    }
    if (mine !== generation || (!done.size && !retry.size)) return;
    await d.transaction(async (tx) => {
      const now = (await readList(tx, waitingKey(n.chainId))).filter((x) => !done.has(x.a));
      await setMeta(tx, waitingKey(n.chainId), JSON.stringify([...now.filter((x) => !retry.has(x.a)), ...now.filter((x) => retry.has(x.a))]));
      // ponytail: no cap; only the blocks that the scans still read keep refusals, and each one cost its sender a contract.
      if (refused.length) await setMeta(tx, refusedKey(n.chainId), JSON.stringify([...(await readList(tx, refusedKey(n.chainId))), ...refused]));
    });
  };

  const scanAll = async (): Promise<void> => {
    const d = db;
    const mine = generation;
    if (!d) return;
    const to = walletAddresses(accounts);
    if (!to.length || networks.getState().phase !== 'ready' || !spec.ready()) return;
    set({ phase: 'scanning' });
    const errors: Record<string, string> = {};
    await Promise.all(
      shownNetworks(networks.getState()).map(async (n) => {
        scanned.add(n.key);
        try {
          await scanNetwork(d, n, to, mine);
        } catch (e) {
          // Many free RPCs refuse such a query: the user can add one that answers, or add the asset by its address.
          errors[n.key] = `No RPC of ${n.shortName} answered a log query for the wallet's addresses: ${(e instanceof Error ? e.message : String(e)).slice(0, 160)}`;
        }
        // What waits from earlier scans too: a failed range keeps what the ranges before it found.
        await learnWaiting(d, n, mine).catch(() => {});
      }),
    );
    if (mine === generation) set({ phase: 'idle', errors });
  };

  const scan = (): Promise<void> => {
    if (!db) return Promise.reject(new Error('Unlock the wallet first.'));
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          again = false;
          await scanAll();
        } while (again && db);
      } finally {
        running = null;
      }
    })();
    return running;
  };

  return {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open: async (d) => {
      db = d;
      generation++;
      scanned = new Set();
      set({ phase: 'idle', errors: {} });
      offs = [networks.subscribe(start), spec.subscribe(start)];
      start();
    },
    close: () => {
      db = null;
      generation++;
      for (const off of offs) off();
      offs = [];
      again = false;
      scanned = new Set();
      set({ phase: 'locked', errors: {} });
      // A scan that runs stops at its next step; its writes end first.
      return running?.catch(() => {}) ?? Promise.resolve();
    },
    scan,
  };
};

/** The tokens: ERC-20 Transfer logs to the addresses. An ERC-20's Transfer has 3 topics; an NFT's has 4 (its ID is indexed). */
export const createTokenDiscovery = ({
  networks,
  accounts,
  tokens,
  ...options
}: DiscoveryOptions & {
  networks: Store<NetworksState>;
  accounts: Pick<AccountsService, 'getState' | 'signer'>;
  tokens: Pick<TokensService, 'getState' | 'subscribe' | 'learn'>;
}): TokenDiscoveryService =>
  createLogDiscovery({
    networks,
    accounts,
    ...options,
    spec: {
      name: 'tokenDiscovery',
      filters: (to) => [[TRANSFER, null, to]],
      keys: (l) => (l.topics.length === 3 ? [l.address.toLowerCase()] : []),
      known: (chainId) => new Set(tokens.getState().tokens.filter((t) => t.chainId === chainId).map((t) => t.address.toLowerCase())),
      learn: async (n, address) => {
        try {
          await tokens.learn(n.chainId, address, 'logs');
          return 'done';
        } catch (e) {
          const m = e instanceof Error ? e.message : String(e);
          if (/already in the list/.test(m)) return 'done';
          return /not an ERC-20 token|looks like an ad|was removed/.test(m) ? 'refused' : 'retry';
        }
      },
      ready: () => tokens.getState().phase === 'ready',
      subscribe: (l) => tokens.subscribe(l),
    },
  });
