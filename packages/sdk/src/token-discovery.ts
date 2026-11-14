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
 * user's transfers. Each network keeps the last block that it read (wallet database, `meta`), so a
 * scan reads only the new blocks; a first scan reads the last `windowBlocks`. A token that it finds
 * goes to `tokens.learn`, which refuses one whose name is an ad. It scans at each unlock, and at
 * each `scan()`; a lock stops it.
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
const cursorKey = (chainId: number): string => `tokenDiscovery.${chainId}`;

export const createTokenDiscovery = ({
  networks,
  accounts,
  tokens,
  windowBlocks = 10_000,
  chunkBlocks = 2_000,
  maxChunks = 25,
}: {
  networks: Store<NetworksState>;
  accounts: Pick<AccountsService, 'getState' | 'signer'>;
  tokens: Pick<TokensService, 'getState' | 'subscribe' | 'learn'>;
  /** A first scan of a network reads this many blocks back. */
  windowBlocks?: number;
  /** One `eth_getLogs` reads at most this many blocks (free RPCs refuse a larger range). */
  chunkBlocks?: number;
  /** A scan reads at most this many chunks of a network; further behind, it starts at the window again. */
  maxChunks?: number;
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
  /** The generation whose first scan started (it waits for the network and token lists). */
  let started = -1;
  let offs: Array<() => void> = [];
  const start = (): void => {
    if (!db || started === generation || networks.getState().phase !== 'ready' || tokens.getState().phase !== 'ready') return;
    started = generation;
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

  /**
   * The tokens that sent to `to` in the new blocks of `n`: their contracts. Saves the last block read.
   * The network's RPCs in turn (many free ones refuse a log query with no contract in it, or a long
   * range): the next one goes on from the last block saved. None that answers: the last one's error.
   */
  const scanNetwork = async (d: SharedSql, n: NetworkInfo, to: string[], mine: number): Promise<Set<string>> => {
    const found = new Set<string>();
    const topics = [TRANSFER, null, to.map((a) => zeroPadValue(a, 32))];
    let last: unknown = new Error('The network has no RPC.');
    for (const url of n.rpcUrls) {
      const provider = new JsonRpcProvider(url, n.chainId, { staticNetwork: true, batchMaxCount: 1 });
      try {
        const latest = await provider.getBlockNumber();
        const saved = Number((await getMeta(d, cursorKey(n.chainId))) ?? NaN);
        // Too far behind (or never read): the window, not every block since.
        let from = Number.isFinite(saved) && latest - saved <= chunkBlocks * maxChunks ? saved + 1 : Math.max(0, latest - windowBlocks + 1);
        while (from <= latest) {
          if (mine !== generation) return found;
          const end = Math.min(latest, from + chunkBlocks - 1);
          const logs = await provider.getLogs({ fromBlock: from, toBlock: end, topics });
          // An ERC-20's Transfer has 3 topics; an NFT's has 4 (its ID is indexed).
          for (const log of logs) if (log.topics.length === 3) found.add(log.address.toLowerCase());
          if (mine !== generation) return found;
          await setMeta(d, cursorKey(n.chainId), String(end));
          from = end + 1;
        }
        return found;
      } catch (e) {
        last = e;
      } finally {
        provider.destroy();
      }
    }
    throw last;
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
        try {
          for (const address of await scanNetwork(d, n, to, mine)) {
            if (mine !== generation) return;
            if (tokens.getState().tokens.some((t) => t.chainId === n.chainId && t.address === address)) continue;
            // A token that refuses (not a token, an ad) is left out; the next one is read.
            await tokens.learn(n.chainId, address).catch(() => {});
          }
        } catch (e) {
          // Many free RPCs refuse such a query: the user can add one that answers, or add the token by its address.
          errors[n.key] = `No RPC of ${n.shortName} answered a log query for the wallet's addresses: ${(e instanceof Error ? e.message : String(e)).slice(0, 160)}`;
        }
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
      set({ phase: 'locked', errors: {} });
      // A scan that runs stops at its next step; its writes end first.
      return running?.catch(() => {}) ?? Promise.resolve();
    },
    scan,
  };
};
