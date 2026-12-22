import { Interface, decodeBytes32String, getAddress, isError } from 'ethers';

import { getMeta, setMeta, type SharedSql } from './db';
import { BUILT_IN_TOKENS, type NetworksState, type TokenInfo } from './networks';
import type { Sql, Store } from './ports';
import { providerFor } from './rpc';
import type { WalletService } from './session';

/** A token of the list: the public balances read it, and a send can move it. */
export type ListedToken = TokenInfo & { chainId: number; builtIn: boolean };

export type TokensState = {
  phase: 'locked' | 'opening' | 'ready' | 'error';
  /** The built-ins, then the user's tokens in the order they were added. */
  tokens: ListedToken[];
  error: string | null;
};

export type TokensService = Store<TokensState> &
  WalletService & {
    /** Reads the token's symbol, name and decimals on its chain, then adds it. */
    add(chainId: number, address: string): Promise<ListedToken>;
    setDecimals(chainId: number, address: string, decimals: number): Promise<void>;
    /**
     * Adds a token that the wallet found, as `add` does, marked in the database as found. A token that
     * is in the list already: that token, with no read. `from: 'logs'`: found in a transfer log only;
     * a token that the user removed is refused. From a private balance (the default), it comes back.
     */
    learn(chainId: number, address: string, from?: 'private' | 'logs'): Promise<ListedToken>;
    /**
     * Only a token that is not built in. Its cached balances go with it. A transfer log does not bring
     * it back (also an old one, which a scan reads again); a private balance that holds it does, at a
     * later unlock; `add` does.
     */
    remove(chainId: number, address: string): Promise<void>;
  };

const META = new Interface([
  'function symbol() view returns (string)',
  'function name() view returns (string)',
  'function decimals() view returns (uint8)',
]);

/** `tokens.metadata` of a token that the user added. The public balances also write rows here, for their cache. */
const ADDED = '{"added":"user"}';
/** `tokens.metadata` of a token that the wallet found in a private balance. */
const LEARNED = '{"added":"private"}';
const CUSTOM_UNIT = '{"customUnit":true}';

/**
 * `meta`: the contracts of a chain that the user removed. The discovery reads old blocks again, and a
 * scam airdrop sends again: without this, a removed token comes back.
 */
const removedKey = (chainId: number): string => `tokens.removed.${chainId}`;
const removedOf = async (db: Sql, chainId: number): Promise<string[]> => {
  try {
    const v = JSON.parse((await getMeta(db, removedKey(chainId))) ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
};

/** Control, zero-width, filler and direction characters (U+061C too): a name with them can show as another token's, or as nothing. */
export const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f-\u1160\u17b4-\u17b5\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\u3164\ufeff\uffa0]/g;

/**
 * A token's text that points somewhere (a URL, a domain) or calls to act: what a scam airdrop names
 * itself, so that the wallet shows its ad. Ender's backend marked spam; with no backend, a found
 * token is checked by this.
 */
// ponytail: a word list, not a classifier: a scam with plain text passes and shows as an added token
// (not built in, with its address). A shared list of scam contracts is the upgrade if this falls short.
export const looksLikeAd = (text: string): boolean => /:\/\/|www\.|\.(com|io|xyz|org|net|app|finance|site|top|live|me|vip|claims?)\b|\b(claim|visit|reward|airdrop|bonus|voucher)/i.test(text);

/** A call that the contract reverted (it has revert data, or the node said so); not an RPC's own refusal. */
export const isRevert = (e: unknown): boolean => {
  if (!isError(e, 'CALL_EXCEPTION')) return false;
  const x = e as { data?: unknown; info?: { error?: { code?: unknown; message?: unknown } } };
  if (typeof x.data === 'string') return true;
  const rpc = x.info?.error;
  return rpc?.code === 3 || (typeof rpc?.message === 'string' && /revert/i.test(rpc.message));
};

/** A string, or a bytes32 (older tokens such as MKR), as the token gives it. */
const text = (fn: 'symbol' | 'name', data: string): string => {
  let t: string;
  try {
    t = META.decodeFunctionResult(fn, data)[0] as string;
  } catch {
    t = decodeBytes32String(data);
  }
  return t.replace(HIDDEN, '').trim();
};

const builtIns = (): ListedToken[] =>
  Object.entries(BUILT_IN_TOKENS).flatMap(([chainId, list]) => list.map((t) => ({ ...t, chainId: Number(chainId), builtIn: true })));

/**
 * The token list: the built-ins, and the tokens that the user added. These are in the wallet
 * database: the tokens that a wallet holds say much about it. Ender learned its tokens through its
 * backend (`src/lib/tokens/known-tokens.ts`); the SDK reads a token's metadata on its own chain.
 */
export const createTokens = ({ networks }: { networks: Store<NetworksState> }): TokensService => {
  let state: TokensState = { phase: 'locked', tokens: builtIns(), error: null };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<TokensState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };

  type Session = { db: SharedSql };
  let session: Session | null = null;
  let queue: Promise<unknown> = Promise.resolve();

  /** Runs a change on the database that is open now, after the changes before it. */
  const change = <T>(job: (s: Session) => Promise<T>): Promise<T> => {
    const s = session;
    if (!s) return Promise.reject(new Error('Unlock the wallet first.'));
    const done = queue.then(() => {
      if (session !== s || state.phase !== 'ready') throw new Error('The token list is not open.');
      return job(s);
    });
    queue = done.catch(() => {});
    return done;
  };

  const find = (chainId: number, address: string) => state.tokens.find((t) => t.chainId === chainId && t.address === address);

  /** Lower case, or an error for the user. */
  const addressOf = (input: string): string => {
    try {
      return getAddress(input.trim()).toLowerCase();
    } catch {
      throw new Error('That is not a valid token address.');
    }
  };

  /** Reads the token's metadata on its chain and keeps the token, with `metadata` in its row. */
  const put = (chainId: number, input: string, metadata: string, logs = false): Promise<ListedToken> =>
    change(async (s) => {
      const n = networks.getState().networks.find((m) => m.chainId === chainId);
      if (!n) throw new Error('That network is not in the list.');
      const address = addressOf(input);
      const known = find(chainId, address);
      if (known && metadata === LEARNED) return known;
      if (known) throw new Error('That token is already in the list.');
      // Before the read: the network does not learn of a contract that the user removed.
      if (logs && (await removedOf(s.db, chainId)).includes(address)) throw new Error('That token was removed from the list: it is not added.');
      const provider = providerFor(n);
      let token: ListedToken;
      try {
        let datas: string[];
        try {
          datas = await Promise.all((['symbol', 'name', 'decimals'] as const).map((fn) => provider.call({ to: address, data: META.encodeFunctionData(fn) })));
        } catch (e) {
          // Only a revert says that it is no token; any other error (a rate limit, a timeout, an RPC's
          // own error, which ethers can also call a CALL_EXCEPTION) says nothing of the address.
          if (!isRevert(e)) throw Object.assign(new Error('The network did not answer. Try again.'), { network: true });
          throw e;
        }
        const [symbolData, nameData, decimalsData] = datas;
        const symbol = text('symbol', symbolData!);
        const decimals = Number(META.decodeFunctionResult('decimals', decimalsData!)[0]);
        if (!symbol || symbol.length > 32 || decimals > 36) throw new Error('not a token');
        token = { chainId, address, symbol, name: (text('name', nameData!) || symbol).slice(0, 64), decimals, builtIn: false };
      } catch (e) {
        if ((e as { network?: boolean }).network || isError(e, 'NETWORK_ERROR') || isError(e, 'TIMEOUT') || isError(e, 'SERVER_ERROR')) throw new Error('The network did not answer. Try again.');
        throw new Error(`That address is not an ERC-20 token on ${n.shortName}.`);
      } finally {
        provider.destroy();
      }
      // A found token (no one chose it) whose name is an ad: the scam airdrop's way to a user's eyes.
      if (metadata === LEARNED && looksLikeAd(`${token.symbol} ${token.name}`)) throw new Error('That token looks like an ad, not a token: it is not added.');
      await s.db.transaction(async (tx) => {
        await tx.run(
          `INSERT INTO tokens (chain_id, address, symbol, name, decimals, logo_uri, metadata, updated_at)
           VALUES (?, ?, ?, ?, ?, NULL, ?, ?)
           ON CONFLICT (chain_id, address) DO UPDATE SET
             symbol = excluded.symbol, name = excluded.name, decimals = excluded.decimals,
             metadata = excluded.metadata, updated_at = excluded.updated_at`,
          [chainId, address, token.symbol, token.name, token.decimals, metadata, Date.now()],
        );
        // The user adds it again: the logs can bring it back too.
        const removed = await removedOf(tx, chainId);
        if (removed.includes(address)) await setMeta(tx, removedKey(chainId), JSON.stringify(removed.filter((a) => a !== address)));
      });
      if (session === s) set({ tokens: [...state.tokens, token] });
      return token;
    });

  return {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open: (db) => {
      const s: Session = { db };
      session = s;
      set({ phase: 'opening', tokens: builtIns(), error: null });
      const done = queue.then(async () => {
        if (session !== s) return;
        try {
          const rows = await db.all<{ chain_id: number; address: string; symbol: string; name: string; decimals: number; metadata: string }>(
            `SELECT chain_id, address, symbol, name, decimals, metadata FROM tokens WHERE address != 'native' ORDER BY rowid`,
          );
          if (session !== s) return;
          const tokens = builtIns();
          for (const r of rows) {
            if (r.metadata === CUSTOM_UNIT) {
              const token = tokens.find((t) => t.chainId === r.chain_id && t.address === r.address);
              if (token && Number.isInteger(r.decimals) && r.decimals >= 0 && r.decimals <= 36) token.decimals = r.decimals;
              continue;
            }
            if ((r.metadata !== ADDED && r.metadata !== LEARNED) || tokens.some((t) => t.chainId === r.chain_id && t.address === r.address)) continue;
            tokens.push({ chainId: r.chain_id, address: r.address, symbol: r.symbol, name: r.name, decimals: r.decimals, builtIn: false });
          }
          set({ phase: 'ready', tokens });
        } catch (e) {
          if (session === s) set({ phase: 'error', error: `The token list did not open: ${e instanceof Error ? e.message : String(e)}` });
        }
      });
      queue = done;
      return done;
    },
    close: () => {
      session = null;
      set({ phase: 'locked', tokens: builtIns(), error: null });
      return queue.then(() => {});
    },

    add: (chainId, input) => put(chainId, input, ADDED),
    setDecimals: (chainId, input, decimals) => change(async (s) => {
      if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw new Error('Use a whole number from 0 to 36.');
      const address = addressOf(input);
      const token = find(chainId, address);
      if (!token) throw new Error('That token is not in the list.');
      if (token.decimals === decimals) return;
      if (token.builtIn) {
        await s.db.run(
          `INSERT INTO tokens (chain_id, address, symbol, name, decimals, logo_uri, metadata, updated_at)
           VALUES (?, ?, ?, ?, ?, NULL, ?, ?)
           ON CONFLICT (chain_id, address) DO UPDATE SET decimals = excluded.decimals, metadata = excluded.metadata, updated_at = excluded.updated_at`,
          [chainId, address, token.symbol, token.name, decimals, CUSTOM_UNIT, Date.now()],
        );
      } else {
        await s.db.run('UPDATE tokens SET decimals = ?, updated_at = ? WHERE chain_id = ? AND address = ?', [decimals, Date.now(), chainId, address]);
      }
      if (session === s) set({ tokens: state.tokens.map((t) => t === token ? { ...t, decimals } : t) });
    }),
    learn: (chainId, input, from = 'private') => put(chainId, input, LEARNED, from === 'logs'),

    remove: (chainId, input) =>
      change(async (s) => {
        const address = addressOf(input);
        const t = find(chainId, address);
        if (!t || t.builtIn) throw new Error('Only a token that you added can be removed.');
        // The balances first: they refer to the token's row.
        await s.db.transaction(async (tx) => {
          await tx.run('DELETE FROM balances WHERE chain_id = ? AND token_address = ?', [chainId, address]);
          await tx.run('DELETE FROM tokens WHERE chain_id = ? AND address = ?', [chainId, address]);
          const removed = await removedOf(tx, chainId);
          if (!removed.includes(address)) await setMeta(tx, removedKey(chainId), JSON.stringify([...removed, address]));
        });
        if (session === s) set({ tokens: state.tokens.filter((x) => x !== t) });
      }),
  };
};
