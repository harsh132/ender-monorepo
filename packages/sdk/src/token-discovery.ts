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
 * scan. A refused contract is kept with the block where it was seen, while the scans still read that
 * block (the blocks read again, a range that is not done), and does not wait again. At most
 * `learnPerScan` new tokens for each network in one scan, and `maxWaiting` waiting: a flood of fake
 * tokens cannot make each scan read hundreds of contracts. A range with more contracts than the
 * list has room for is marked read up to the block before the first one that did not fit, and read
 * from there once the list has room: a flood can delay a real token, not hide it.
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

/** A contract that logged a transfer to an address, and the first block where the scan saw it. */
type Seen = { a: string; b: number };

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

  /** A list of contracts in `meta`; one that is not a list is empty. */
  const readList = async (d: Parameters<typeof getMeta>[0], key: string): Promise<Seen[]> => {
    try {
      const v = JSON.parse((await getMeta(d, key)) ?? '[]') as unknown;
      return Array.isArray(v) ? v.filter((x): x is Seen => typeof x?.a === 'string' && Number.isInteger(x?.b)) : [];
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
        const start = Math.min(...starts);
        let from = start;
        while (from <= latest) {
          if (mine !== generation) return;
          const end = Math.min(latest, from + chunkBlocks - 1);
          const logs = await provider.getLogs({ fromBlock: from, toBlock: end, topics });
          // Each contract's first block, in the order of the logs. An ERC-20's Transfer has 3 topics; an NFT's has 4 (its ID is indexed).
          const first = new Map<string, number>();
          for (const l of logs) if (l.topics.length === 3 && !first.has(l.address.toLowerCase())) first.set(l.address.toLowerCase(), l.blockNumber);
          if (mine !== generation) return;
          const waiting = await readList(d, waitingKey(n.chainId));
          // Below the scan's first block, a refusal is not seen again (the blocks are read): it goes.
          const refused = (await readList(d, refusedKey(n.chainId))).filter((r) => r.b >= start);
          const skip = new Set([...waiting, ...refused].map((x) => x.a));
          for (const t of tokens.getState().tokens) if (t.chainId === n.chainId) skip.add(t.address.toLowerCase());
          // Not what waits, was refused, or is in the list already: those would fill the list again at each read.
          const fresh = [...first.keys()].filter((a) => !skip.has(a));
          const room = Math.max(0, maxWaiting - waiting.length);
          waiting.push(...fresh.slice(0, room).map((a) => ({ a, b: first.get(a)! })));
          // A full list: read up to the block before the first contract that did not fit, and from there once the list has room.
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

  /** Up to `learnPerScan` of the network's waiting contracts to the token list; a read that fails stays waiting. */
  const learnWaiting = async (d: SharedSql, n: NetworkInfo, mine: number): Promise<void> => {
    const waiting = await readList(d, waitingKey(n.chainId));
    const done = new Set<string>();
    const refused: Seen[] = [];
    let tried = 0;
    for (const { a: address, b } of waiting) {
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
          refused.push({ a: address, b });
        }
      }
    }
    if (mine !== generation || !done.size) return;
    await d.transaction(async (tx) => {
      await setMeta(tx, waitingKey(n.chainId), JSON.stringify((await readList(tx, waitingKey(n.chainId))).filter((x) => !done.has(x.a))));
      // ponytail: no cap; only the blocks that the scans still read keep refusals, and each one cost its sender a contract.
      if (refused.length) await setMeta(tx, refusedKey(n.chainId), JSON.stringify([...(await readList(tx, refusedKey(n.chainId))), ...refused]));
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
