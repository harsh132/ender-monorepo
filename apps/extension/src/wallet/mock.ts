/**
 * The mock wallet: sample data behind the shapes of `index.ts`, so that every screen can be tried
 * before the SDK is connected.
 *
 * It makes no keys and sends nothing. It keeps no phrase and no password: every password opens it,
 * except the word `wrong`, which shows the error path. Its data is one JSON value in this
 * extension's local storage, so every page of the extension sees the same wallet.
 */
import type { Account, NetworkInfo, VaultState } from '@ender/sdk';

import type { AccountsState, Activity, NetworksState, PortfolioState, Token, Wallet } from './index';

const KEY = 'ender.mock.v1';

/** Shown as the new wallet's phrase, and by "show the recovery phrase". Sample words: not a wallet. */
export const SAMPLE_PHRASE = 'orbit lamp cradle visa harbor empty jelly raven sketch tunnel maple dawn';
/** The password that the mock refuses. */
export const WRONG_PASSWORD = 'wrong';

const SEPOLIA: NetworkInfo = {
  key: 'sepolia',
  chainId: 11155111,
  name: 'Sepolia',
  shortName: 'Sepolia',
  nativeCurrency: { symbol: 'ETH', name: 'Ether', decimals: 18 },
  rpcUrls: [],
  blockExplorer: 'https://sepolia.etherscan.io',
  color: '#e0a33a',
  isTestnet: true,
  builtIn: true,
};

const PRIVATE_ADDRESS = '0zk1qy8f3mpl0x7vd2c9h4ks6t5wajr8eun3zgq0y2x7lc5v9d4hm6tk8s3pw0fj2ar7ne5zq4yx9lg6cv3dh8mt2ks5pw7fj0ar4ne9zq6yx3lg8cv5dh2mk4x9';

type Saved = {
  status: 'none' | 'locked' | 'unlocked';
  quickUnlock: boolean;
  accounts: Account[];
  active: number;
  tokens: Token[];
  activity: Activity[];
};

const HOUR = 3_600_000;
const sample = (): Saved => {
  const now = Date.now();
  return {
    status: 'none',
    quickUnlock: false,
    accounts: [{ index: 0, address: '0x4f2a9c1b7e3d5a6082f1b4c7d9e0a3b5c6d7c81e', label: 'Account 1', autoShield: false, createdAt: now, archived: false }],
    active: 0,
    tokens: [
      { symbol: 'ETH', name: 'Ether', price: 3412.5, private: 1.842, public: 0.215 },
      { symbol: 'USDC', name: 'USD Coin', price: 1, private: 1540, public: 320.5 },
      { symbol: 'WETH', name: 'Wrapped Ether', price: 3412.5, private: 0.12, public: 0 },
      { symbol: 'DAI', name: 'Dai', price: 1, private: 177.27, public: 182 },
    ],
    activity: [
      { id: 'a5', kind: 'send', private: true, counterparty: '0zk1qy8d4hm6tk8s3pw0fj2ar7ne5zq4yx9lg6cv3dh8mt2ks5pw7fj0ar4ne9zq6yx3lk4x9', token: 'USDC', amount: 250, usd: 250, at: now - 2 * HOUR },
      { id: 'a4', kind: 'receive', private: false, counterparty: '0x71c7656ec7ab88b098defb751b7401b5f6d89a3f', token: 'USDC', amount: 1200, usd: 1200, at: now - 5 * HOUR },
      { id: 'a3', kind: 'swap', private: true, token: 'ETH', amount: 0.3, toToken: 'USDC', toAmount: 1021.4, usd: 1023.75, at: now - 26 * HOUR },
      { id: 'a2', kind: 'shield', private: false, token: 'ETH', amount: 0.2148, usd: 733, at: now - 30 * HOUR },
      { id: 'a1', kind: 'send', private: false, counterparty: 'mira.eth', token: 'DAI', amount: 40, usd: 40, at: now - 74 * HOUR },
    ],
  };
};

const read = (): Saved => {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Saved | null;
    if (saved && Array.isArray(saved.accounts) && Array.isArray(saved.tokens) && Array.isArray(saved.activity)) return saved;
  } catch {
    // A damaged value: start again from the sample.
  }
  return sample();
};

/** A value with listeners: the `Store` shape, and a `set` for the mock. */
const cell = <S>(initial: S) => {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    getState: () => value,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: (next: S) => {
      value = next;
      for (const l of listeners) l();
    },
  };
};

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

export const createMockWallet = (): Wallet => {
  let saved = read();

  const address = (): string | null => (saved.status === 'none' ? null : (saved.accounts[0]?.address ?? null));
  const vault = cell<VaultState>({ status: saved.status, address: address(), quickUnlock: saved.quickUnlock, busy: null, progress: null, error: null });
  const accounts = cell<AccountsState>({ accounts: saved.accounts, active: saved.active, privateAddress: PRIVATE_ADDRESS });
  const networks = cell<NetworksState>({ networks: [SEPOLIA], active: SEPOLIA });
  const portfolio = cell<PortfolioState>({ tokens: saved.tokens });
  const activity = cell<Activity[]>(saved.activity);

  const setVault = (patch: Partial<VaultState>): void => vault.set({ ...vault.getState(), ...patch });
  /** Shows `saved` in every store. */
  const publish = (): void => {
    setVault({ status: saved.status, address: address(), quickUnlock: saved.quickUnlock });
    accounts.set({ accounts: saved.accounts, active: saved.active, privateAddress: PRIVATE_ADDRESS });
    portfolio.set({ tokens: saved.tokens });
    activity.set(saved.activity);
  };
  const save = (patch: Partial<Saved>): void => {
    saved = { ...saved, ...patch };
    localStorage.setItem(KEY, JSON.stringify(saved));
    publish();
  };
  // Another page of the extension changed the wallet.
  addEventListener('storage', (e) => {
    if (e.key !== KEY) return;
    saved = read();
    publish();
  });

  /** One vault operation at a time, with the time and the progress of a real one. */
  const run = async <T>(busy: NonNullable<VaultState['busy']>, ms: number, body: () => T): Promise<T> => {
    if (vault.getState().busy) throw new Error('The vault is busy.');
    setVault({ busy, progress: 0, error: null });
    for (let step = 1; step <= 4; step++) {
      await sleep(ms / 4);
      setVault({ progress: step / 4 });
    }
    try {
      // Another page can make or delete the wallet during the wait, and its `storage` event can
      // still be on its way: read the storage again, so that the body checks and writes on what is
      // there now. The read, the check and the write are one synchronous step.
      // ponytail: this holds for pages in one process, which an extension's pages are. The real
      // vault has no such race: it lives in one offscreen document.
      saved = read();
      publish();
      const result = body();
      setVault({ busy: null, progress: null });
      return result;
    } catch (e) {
      setVault({ busy: null, progress: null, error: e instanceof Error ? e.message : String(e) });
      throw e;
    }
  };
  const check = (password: string): void => {
    if (password === WRONG_PASSWORD) throw new Error('Incorrect password.');
  };
  // An operation must not write over what another page did during its wait.
  const mustExist = (): void => {
    if (saved.status === 'none') throw new Error('There is no wallet.');
  };

  return {
    vault: {
      getState: vault.getState,
      subscribe: vault.subscribe,
      create: (_phrase, _password) =>
        run('create', 900, () => {
          if (saved.status !== 'none') throw new Error('A wallet already exists.');
          save({ ...sample(), status: 'unlocked' });
        }),
      unlock: (password) =>
        run('unlock', 600, () => {
          mustExist();
          check(password);
          save({ status: 'unlocked' });
        }),
      quickUnlock: () =>
        run('unlock', 400, () => {
          mustExist();
          save({ status: 'unlocked' });
          return true;
        }),
      enableQuickUnlock: (password) =>
        run('quick-unlock-on', 400, () => {
          mustExist();
          check(password);
          save({ quickUnlock: true });
          return true;
        }),
      disableQuickUnlock: () =>
        run('quick-unlock-off', 200, () => {
          mustExist();
          save({ quickUnlock: false });
        }),
      lock: () => {
        if (saved.status === 'unlocked') save({ status: 'locked' });
      },
      changePassword: (current, _next) =>
        run('change-password', 900, () => {
          mustExist();
          check(current);
          save({ quickUnlock: false });
        }),
      revealPhrase: (password) =>
        run('reveal', 600, () => {
          mustExist();
          check(password);
          return SAMPLE_PHRASE;
        }),
      destroy: () => run('destroy', 300, () => save(sample())),
    },
    newPhrase: async () => SAMPLE_PHRASE,
    accounts,
    networks,
    portfolio,
    activity,
  };
};
