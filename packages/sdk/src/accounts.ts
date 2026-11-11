import { HDNodeWallet } from 'ethers';

import type { SharedSql } from './db';
import { normaliseMnemonic } from './keys';
import type { Store } from './ports';

/**
 * The public addresses: Ender's address book (`src/lib/wallet/public-addresses.ts` in
 * ender-wallet). One private address, and as many public ones as the user wants, each at an index
 * of MetaMask's path (`m/44'/60'/0'/0/i`), so that the phrase gives the same list in other wallets.
 * Index 0 is the account that the keystore names and that the public flows sign with, whether or
 * not the book lists it.
 *
 * No network is kept for an address: one key is the same account on every EVM chain.
 */
export type Account = {
  /** The HD index. An archived address keeps its index, so no index is given twice. */
  index: number;
  /** Lower case. */
  address: string;
  label: string;
  /** Moves what arrives at this address into the private balance. */
  autoShield: boolean;
  createdAt: number;
  archived: boolean;
};

export type AccountsState = {
  phase: 'locked' | 'opening' | 'ready' | 'error';
  /** Newest first, archived ones too. */
  accounts: Account[];
  /** The index and address of the next `create`, so that a screen can show it before the write. */
  next: { index: number; address: string } | null;
  error: string | null;
};

export type AccountsService = Store<AccountsState> & {
  /** Reads the book from the wallet database. The session calls it at each unlock. */
  open(db: SharedSql, phrase: string): Promise<void>;
  /** Forgets the book and the keys. The session calls it at each lock. The promise ends after the change that runs now. */
  close(): Promise<void>;
  /** Adds the address at the lowest free index. An empty label gives "Account n". */
  create(draft: { label: string; autoShield?: boolean }): Promise<Account>;
  rename(index: number, label: string): Promise<void>;
  /** An archived address stays in the book and keeps its index. */
  setArchived(index: number, archived: boolean): Promise<void>;
  setAutoShield(index: number, autoShield: boolean): Promise<void>;
  /**
   * The key of the address at `index`, for a flow that signs. Only while the book is open. It is a
   * private key: a proxy for a page must not give this method.
   */
  signer(index: number): HDNodeWallet;
};

/** The node above every address. Derived once for each unlock: each address is then one step. */
const ACCOUNT_NODE = "m/44'/60'/0'/0";

type Row = {
  derivation_index: number;
  address: string;
  label: string;
  auto_shield: number;
  created_at: number;
  archived_at: number | null;
};

const toAccount = (r: Row): Account => ({
  index: r.derivation_index,
  address: r.address,
  label: r.label,
  autoShield: r.auto_shield === 1,
  createdAt: r.created_at,
  archived: r.archived_at !== null,
});

/**
 * The lowest index that the book does not have. Lowest, not highest plus one: the first address is
 * then index 0, the one that other wallets show first for the same phrase.
 */
const nextOf = (node: HDNodeWallet, accounts: readonly Account[]): { index: number; address: string } => {
  const taken = new Set(accounts.map((a) => a.index));
  let index = 0;
  while (taken.has(index)) index += 1;
  return { index, address: node.deriveChild(index).address.toLowerCase() };
};

export const createAccounts = (): AccountsService => {
  let state: AccountsState = { phase: 'locked', accounts: [], next: null, error: null };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<AccountsState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };

  /** The open book. A new object at each open, so that work from an earlier one can tell. */
  type Session = { db: SharedSql; node: HDNodeWallet };
  let session: Session | null = null;
  // One change at a time: two creates must not take the same index.
  let queue: Promise<unknown> = Promise.resolve();

  /** Runs a change on the book that is open now, after the changes before it. */
  const change = <T>(job: (s: Session) => Promise<T>): Promise<T> => {
    const s = session;
    if (!s) return Promise.reject(new Error('Unlock the wallet first.'));
    const done = queue.then(() => {
      if (session !== s || state.phase !== 'ready') throw new Error('The address book is not open.');
      return job(s);
    });
    queue = done.catch(() => {});
    return done;
  };

  /** Writes first, then shows: a failed write must not leave a change on screen. */
  const show = (s: Session, accounts: Account[]): void => {
    if (session === s) set({ accounts, next: nextOf(s.node, accounts) });
  };

  const update = (index: number, column: 'label' | 'auto_shield' | 'archived_at', value: string | number | null, patch: Partial<Account>) =>
    change(async (s) => {
      if (!state.accounts.some((a) => a.index === index)) throw new Error('That address is not in the book.');
      await s.db.run(`UPDATE wallets SET ${column} = ? WHERE derivation_index = ? AND kind = 'public'`, [value, index]);
      show(s, state.accounts.map((a) => (a.index === index ? { ...a, ...patch } : a)));
    });

  return {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open: async (db, phrase) => {
      const s: Session = { db, node: HDNodeWallet.fromPhrase(normaliseMnemonic(phrase), undefined, ACCOUNT_NODE) };
      session = s;
      set({ phase: 'opening', accounts: [], next: null, error: null });
      try {
        const rows = await db.all<Row>(
          `SELECT derivation_index, address, label, auto_shield, created_at, archived_at
             FROM wallets
            WHERE kind = 'public' AND derivation_index IS NOT NULL
            ORDER BY created_at DESC, derivation_index DESC`,
        );
        if (session !== s) return;
        const accounts = rows.map(toAccount);
        set({ phase: 'ready', accounts, next: nextOf(s.node, accounts) });
      } catch (e) {
        if (session === s) set({ phase: 'error', error: `The address book did not open: ${e instanceof Error ? e.message : String(e)}` });
      }
    },
    close: () => {
      session = null;
      set({ phase: 'locked', accounts: [], next: null, error: null });
      return queue.then(() => {});
    },
    create: (draft) =>
      change(async (s) => {
        const { index, address } = nextOf(s.node, state.accounts);
        const account: Account = {
          index,
          address,
          label: draft.label.trim() || `Account ${index + 1}`,
          autoShield: draft.autoShield ?? false,
          createdAt: Date.now(),
          archived: false,
        };
        await s.db.run(
          `INSERT INTO wallets (address, kind, derivation_index, label, auto_shield, created_at, archived_at, metadata)
           VALUES (?, 'public', ?, ?, ?, ?, NULL, '{}')`,
          [address, index, account.label, account.autoShield ? 1 : 0, account.createdAt],
        );
        show(s, [account, ...state.accounts]);
        return account;
      }),
    rename: (index, label) => {
      const next = label.trim();
      if (!next) return Promise.reject(new Error('Enter a label.'));
      return update(index, 'label', next, { label: next });
    },
    // A time, not a flag: the row stays, and its index stays taken.
    setArchived: (index, archived) => update(index, 'archived_at', archived ? Date.now() : null, { archived }),
    setAutoShield: (index, autoShield) => update(index, 'auto_shield', autoShield ? 1 : 0, { autoShield }),
    signer: (index) => {
      if (!session) throw new Error('Unlock the wallet first.');
      // A hardened index (2^31 and above) is not on MetaMask's path.
      if (!Number.isSafeInteger(index) || index < 0 || index >= 0x80000000) throw new Error('That is not an address index.');
      return session.node.deriveChild(index);
    },
  };
};
