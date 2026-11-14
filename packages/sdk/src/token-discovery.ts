import { JsonRpcProvider, id, zeroPadValue } from 'ethers';

import type { AccountsService } from './accounts';
import { getMeta, setMeta, type SharedSql } from './db';
import { shownNetworks, type NetworkInfo, type NetworksState } from './networks';
import type { Store } from './ports';
import type { WalletService } from './session';
import type { TokensService } from './tokens';

/**
 * The tokens that came to the wallet's public addresses, found in the networks' own ERC-20 Transfer
 * logs (`eth_getLogs`, through the transport): Ender's backend gave them from its feed of the
 * user's transfers.
 *
 * Each address keeps, for each network, the last block read (wallet database, `meta`): a scan reads
 * from the oldest of the addresses' blocks (a first one, the last `windowBlocks`), and reads the
 * last `reorgBlocks` again, for a reorg or an RPC that was behind. A contract that logs a transfer to
 * an address waits in a list, saved with the blocks read in one write, until `tokens.learn` takes
 * it or refuses it (not a token, a name that is an ad); a read that fails leaves it for the next
 * scan. A refused contract is kept (the last `MAX_REFUSED`), and does not wait again. At most
 * `learnPerScan` new tokens for each network in one scan, and `maxWaiting` waiting: a flood of fake
 * tokens cannot make each scan read hundreds of contracts. A range with more contracts than the
 * list has room for is not marked read, and is read again once the list has room: a flood can
 * delay a real token, not hide it.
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
    /** Reads the new blocks of each network that shows; the tokens found are learned. */
    scan(): Promise<void>;
  };

const TRANSFER = id('Transfer(address,address,uint256)');
const cursorKey = (chainId: number, address: string): string => `tokenDiscovery.${chainId}.${address}`;
const waitingKey = (chainId: number): string => `tokenDiscovery.waiting.${chainId}`;
const refusedKey = (chainId: number): string => `tokenDiscovery.refused.${chainId}`;
// ponytail: a flood of more refused contracts than this in the blocks read again costs learn
// reads at each scan (they wait again), not a token; a set in its own table if that happens.
const MAX_REFUSED = 1_000;

export const createTokenDiscovery = ({
  networks,
  accounts,
  tokens,
  windowBlocks = 10_000,
  chunkBlocks = 2_000,
  maxChunks = 25,
  reorgBlocks = 64,
  learnPerScan = 5,
  maxWaiting = 100,
}: {
  networks: Store<NetworksState>;
  accounts: Pick<AccountsService, 'getState' | 'signer'>;
  tokens: Pick<TokensService, 'getState' | 'subscribe' | 'learn'>;
  /** A first scan of an address reads this many blocks back. */
  windowBlocks?: number;
  /** One `eth_getLogs` reads at most this many blocks (free RPCs refuse a larger range). */
  chunkBlocks?: number;
  /** A scan reads at most this many chunks of a network; further behind, it starts at the window again. */
  maxChunks?: number;
  /** Read again at each scan: a reorg's blocks, or an RPC's that was behind. */
  reorgBlocks?: number;
  /** New tokens learned in one scan, for each network. */
  learnPerScan?: number;
  /** Contracts that wait to be learned, for each network; more are not kept. */
  maxWaiting?: number;
}): TokenDiscoveryService => {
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
  const start = (): void => {
    if (!db || networks.getState().phase !== 'ready' || tokens.getState().phase !== 'ready') return;
    if (shownNetworks(networks.getState()).every((n) => scanned.has(n.key))) return;
    // In the background: the unlock does not wait for the networks' logs.
    void scan().catch(() => {});
  };

  /** The book's live addresses, and index 0 when the book does not list it (as the public balances). */
  const addresses = (): string[] => {
    const book = accounts.getState().accounts;
    const live = book.filter((a) => !a.archived).map((a) => a.address.toLowerCase());
    if (book.some((a) => a.index === 0)) return live;
    try {
      return [accounts.signer(0).address.toLowerCase(), ...live];
    } catch {
      return live;
    }
  };

  /** A list of addresses in `meta`; one that is not a list is empty. */
  const readList = async (d: Parameters<typeof getMeta>[0], key: string): Promise<string[]> => {
    try {
      const v = JSON.parse((await getMeta(d, key)) ?? '[]') as unknown;
      return Array.isArray(v) ? v.filter((a): a is string => typeof a === 'string') : [];
    } catch {
      return [];
    }
  };

  /**
   * Reads the new blocks of `n` for `to`; each range's contracts join the waiting list, saved with
   * the addresses' blocks in one write. The network's RPCs in turn (many free ones refuse a log
   * query with no contract in it, or a long range): the next one goes on from the blocks saved.
   * None that answers: the last one's error.
   */
  const scanNetwork = async (d: SharedSql, n: NetworkInfo, to: string[], mine: number): Promise<void> => {
    const topics = [TRANSFER, null, to.map((a) => zeroPadValue(a, 32))];
    let last: unknown = new Error('The network has no RPC.');
    for (const url of n.rpcUrls) {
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
        let from = Math.min(...starts);
        while (from <= latest) {
          if (mine !== generation) return;
          const end = Math.min(latest, from + chunkBlocks - 1);
          const logs = await provider.getLogs({ fromBlock: from, toBlock: end, topics });
          // An ERC-20's Transfer has 3 topics; an NFT's has 4 (its ID is indexed).
          const found = new Set(logs.filter((l) => l.topics.length === 3).map((l) => l.address.toLowerCase()));
          if (mine !== generation) return;
          const waiting = await readList(d, waitingKey(n.chainId));
          const refused = new Set(await readList(d, refusedKey(n.chainId)));
          const known = new Set(tokens.getState().tokens.filter((t) => t.chainId === n.chainId).map((t) => t.address.toLowerCase()));
          // Not what waits, was refused, or is in the list already: those would fill the list again at each read.
          const fresh = [...found].filter((a) => !waiting.includes(a) && !refused.has(a) && !known.has(a));
          const room = Math.max(0, maxWaiting - waiting.length);
          waiting.push(...fresh.slice(0, room));
          // A full list: the blocks are not marked read, so that this range is read again once the list has room.
          const full = fresh.length > room;
          await d.transaction(async (tx) => {
            await setMeta(tx, waitingKey(n.chainId), JSON.stringify(waiting));
            for (const a of to) {
              if (!full) await setMeta(tx, cursorKey(n.chainId, a), String(end));
              // An address with no block yet: the block before this range, so that the range does
              // not move on with the window while the list is full.
              else if (from > 0 && (await getMeta(tx, cursorKey(n.chainId, a))) === null) await setMeta(tx, cursorKey(n.chainId, a), String(from - 1));
            }
          });
          if (full) return;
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

  /** Up to `learnPerScan` of the network's waiting contracts to the token list; a read that fails stays waiting. */
  const learnWaiting = async (d: SharedSql, n: NetworkInfo, mine: number): Promise<void> => {
    const waiting = await readList(d, waitingKey(n.chainId));
    const done = new Set<string>();
    const refused: string[] = [];
    let tried = 0;
    for (const address of waiting) {
      if (mine !== generation) return;
      if (tokens.getState().tokens.some((t) => t.chainId === n.chainId && t.address === address)) {
        done.add(address);
        continue;
      }
      if (tried >= learnPerScan) break;
      tried++;
      try {
        await tokens.learn(n.chainId, address);
        done.add(address);
      } catch (e) {
        // Only a known refusal (not a token, an ad) drops it; anything else (the network, the database) waits for the next scan.
        const m = e instanceof Error ? e.message : String(e);
        if (/already in the list/.test(m)) done.add(address);
        else if (/not an ERC-20 token|looks like an ad/.test(m)) {
          done.add(address);
          refused.push(address);
        }
      }
    }
    if (mine !== generation || !done.size) return;
    await d.transaction(async (tx) => {
      await setMeta(tx, waitingKey(n.chainId), JSON.stringify((await readList(tx, waitingKey(n.chainId))).filter((a) => !done.has(a))));
      if (refused.length) await setMeta(tx, refusedKey(n.chainId), JSON.stringify([...(await readList(tx, refusedKey(n.chainId))), ...refused].slice(-MAX_REFUSED)));
    });
  };

  const scanAll = async (): Promise<void> => {
    const d = db;
    const mine = generation;
    if (!d) return;
    const to = addresses();
    if (!to.length || networks.getState().phase !== 'ready' || tokens.getState().phase !== 'ready') return;
    set({ phase: 'scanning' });
    const errors: Record<string, string> = {};
    await Promise.all(
      shownNetworks(networks.getState()).map(async (n) => {
        scanned.add(n.key);
        try {
          await scanNetwork(d, n, to, mine);
        } catch (e) {
          // Many free RPCs refuse such a query: the user can add one that answers, or add the token by its address.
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
      offs = [networks.subscribe(start), tokens.subscribe(start)];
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
