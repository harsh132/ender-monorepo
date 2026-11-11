/**
 * The mock wallet: sample data behind the shapes of `index.ts`, so that every screen can be tried
 * before the SDK is connected.
 *
 * It makes no keys and sends nothing. It keeps no secret and no address that the user types: no
 * phrase, no password (every password opens it, except the word `wrong`, which shows the error
 * path), and no receiver of a payment. It does keep what each transaction did to the sample
 * balances. Its data is one JSON value in this extension's local storage, so every page of the
 * extension sees the same wallet.
 */
import type { Account, NetworkInfo, VaultState } from '@ender/sdk';

import type { AccountsState, Activity, NetworksState, PortfolioState, Quote, Side, SwapDraft, Token, TransferState, Wallet } from './index';

const KEY = 'ender.mock.v2';

/** Shown as the new wallet's phrase, and by "show the recovery phrase". Sample words: not a wallet. */
export const SAMPLE_PHRASE = 'orbit lamp cradle visa harbor empty jelly raven sketch tunnel maple dawn';
/** The password that the mock refuses. */
export const WRONG_PASSWORD = 'wrong';
/** A payment to this address fails, to show the error path. */
export const FAILING_ADDRESS = '0x000000000000000000000000000000000000dead';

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
      { id: 'a5', kind: 'send', private: true, counterparty: '0zk1qy8d4hm6tk8s3pw0fj2ar7ne5zq4yx9lg6cv3dh8mt2ks5pw7fj0ar4ne9zq6yx3lk4x9', token: 'USDC', amount: 250, usd: 250, at: now - 2 * HOUR, hash: '0x9c41e07a5b2d8f3c6e1a4b7d0f2c5e8a1b4d7f0a3c6e9b2d5f8a1c4e7b0d3f69' },
      { id: 'a4', kind: 'receive', private: false, counterparty: '0x71c7656ec7ab88b098defb751b7401b5f6d89a3f', token: 'USDC', amount: 1200, usd: 1200, at: now - 5 * HOUR, hash: '0x3be8d1f47a0c2e5b8d1f4a7c0e3b6d9f2a5c8e1b4d7f0a3c6e9b2d5f8a1c47d2' },
      { id: 'a3', kind: 'swap', private: true, token: 'ETH', amount: 0.3, toToken: 'USDC', toAmount: 1021.4, usd: 1023.75, at: now - 26 * HOUR, hash: '0x71f0a3c6e9b2d5f8a1c4e7b0d3f69c41e07a5b2d8f3c6e1a4b7d0f2c5e8a1be4' },
      { id: 'a2', kind: 'shield', private: false, token: 'ETH', amount: 0.2148, usd: 733, at: now - 30 * HOUR, hash: '0xe5b8d1f4a7c0e3b6d9f2a5c8e1b4d7f0a3c6e9b2d5f8a1c47d23be8d1f47a0c2' },
      { id: 'a1', kind: 'send', private: false, counterparty: 'mira.eth', token: 'DAI', amount: 40, usd: 40, at: now - 74 * HOUR, hash: '0x0d3f69c41e07a5b2d8f3c6e1a4b7d0f2c5e8a1b4d7f0a3c6e9b2d5f8a1c4e7b8' },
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

const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const randomHash = (): string => `0x${[...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
/** Half a percent of a swap can go to a price that moves. */
const SLIPPAGE = 0.005;
/** The pool keeps 0.3% of a swap. */
const POOL_FEE = 0.003;

/** `pace` scales every wait: 1 for a person, 0 for a test. */
export const createMockWallet = (pace = 1): Wallet => {
  const sleep = (ms: number): Promise<void> => wait(ms * pace);
  let saved = read();

  const address = (): string | null => (saved.status === 'none' ? null : (saved.accounts[0]?.address ?? null));
  const vault = cell<VaultState>({ status: saved.status, address: address(), quickUnlock: saved.quickUnlock, busy: null, progress: null, error: null });
  const accounts = cell<AccountsState>({ accounts: saved.accounts, active: saved.active, privateAddress: PRIVATE_ADDRESS });
  const networks = cell<NetworksState>({ networks: [SEPOLIA], active: SEPOLIA });
  const portfolio = cell<PortfolioState>({ tokens: saved.tokens });
  const activity = cell<Activity[]>(saved.activity);
  const transfers = cell<TransferState>({ phase: 'idle', progress: null, error: null, activity: null });

  const setVault = (patch: Partial<VaultState>): void => vault.set({ ...vault.getState(), ...patch });
  /** Shows `saved` in every store. */
  const publish = (): void => {
    setVault({ status: saved.status, address: address(), quickUnlock: saved.quickUnlock });
    accounts.set({ accounts: saved.accounts, active: saved.active, privateAddress: PRIVATE_ADDRESS });
    portfolio.set({ tokens: saved.tokens });
    activity.set(saved.activity);
  };
  // The payments that this page made. Their receivers were typed: they stay in this page's memory,
  // and the stored copy has the payment without its receiver.
  const typed = new Set<string>();
  const save = (patch: Partial<Saved>): void => {
    saved = { ...saved, ...patch };
    localStorage.setItem(KEY, JSON.stringify({ ...saved, activity: saved.activity.map((a) => (typed.has(a.id) ? { ...a, counterparty: undefined } : a)) }));
    publish();
  };
  /** The storage's wallet, with the receivers that this page still knows. */
  const reread = (): void => {
    const receivers = new Map(saved.activity.filter((a) => typed.has(a.id)).map((a) => [a.id, a.counterparty]));
    const stored = read();
    saved = { ...stored, activity: stored.activity.map((a) => (receivers.has(a.id) ? { ...a, counterparty: receivers.get(a.id) } : a)) };
    publish();
  };
  // Another page of the extension changed the wallet.
  addEventListener('storage', (e) => {
    if (e.key === KEY) reread();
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
      reread();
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

  const tokenOf = (symbol: string): Token => {
    const token = saved.tokens.find((t) => t.symbol === symbol);
    if (!token) throw new Error(`The wallet has no ${symbol}.`);
    return token;
  };
  /** The tokens after `changes` to one balance of each. It refuses a balance below zero. */
  const moved = (changes: { symbol: string; side: Side; by: number }[]): Token[] =>
    changes.reduce((tokens, { symbol, side, by }) => {
      const next = tokenOf(symbol)[side] + by;
      // Floats: what a payment leaves can be a hair under zero, or dust that is not a real balance.
      // What comes in stays, down to the smallest unit of a token (18 decimals): a swap can give less
      // than that, and no field can show or take it.
      if (next < -1e-9) throw new Error(`Not enough ${symbol} in the ${side} balance.`);
      return tokens.map((t) => (t.symbol === symbol ? { ...t, [side]: next < (by < 0 ? 1e-9 : 1e-18) ? 0 : next } : t));
    }, saved.tokens);
  const quote = ({ from, to, amount }: SwapDraft): Quote => {
    const rate = (tokenOf(from).price / tokenOf(to).price) * (1 - POOL_FEE);
    return { toAmount: amount * rate, rate, minimum: amount * rate * (1 - SLIPPAGE) };
  };

  /**
   * One transaction: the proof for a private one, then the way to the chain, then `apply` changes
   * the balances and gives the activity. A real one takes longer: these times only show the steps.
   */
  const perform = async (proof: boolean, apply: () => { tokens: Token[]; activity: Omit<Activity, 'id' | 'at' | 'hash'> }): Promise<void> => {
    const { phase } = transfers.getState();
    if (phase === 'proving' || phase === 'sending') return;
    transfers.set({ phase: proof ? 'proving' : 'sending', progress: proof ? 0 : null, error: null, activity: null });
    if (proof) {
      for (let step = 1; step <= 10; step++) {
        await sleep(260);
        transfers.set({ ...transfers.getState(), progress: step / 10 });
      }
      transfers.set({ ...transfers.getState(), phase: 'sending', progress: null });
    }
    await sleep(1100);
    try {
      // As in `run`: on what the storage holds now.
      reread();
      if (saved.status !== 'unlocked') throw new Error('The wallet is locked.');
      const result = apply();
      const done: Activity = { ...result.activity, id: `a${Date.now()}-${randomHash().slice(2, 8)}`, at: Date.now(), hash: randomHash() };
      if (done.counterparty) typed.add(done.id);
      save({ tokens: result.tokens, activity: [done, ...saved.activity] });
      transfers.set({ phase: 'done', progress: null, error: null, activity: done });
    } catch (e) {
      transfers.set({ phase: 'failed', progress: null, error: e instanceof Error ? e.message : String(e), activity: null });
    }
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
    transfers: {
      getState: transfers.getState,
      subscribe: transfers.subscribe,
      send: ({ from, to, token, amount }) =>
        void perform(from === 'private', () => {
          if (to.toLowerCase() === FAILING_ADDRESS) throw new Error('The network refused the transaction.');
          return {
            tokens: moved([{ symbol: token, side: from, by: -amount }]),
            activity: { kind: 'send', private: from === 'private' && to.startsWith('0zk'), counterparty: to, token, amount, usd: amount * tokenOf(token).price },
          };
        }),
      // Only the way out of the private balance needs a proof.
      move: ({ to, token, amount }) =>
        void perform(to === 'public', () => ({
          tokens: moved([
            { symbol: token, side: to === 'private' ? 'public' : 'private', by: -amount },
            { symbol: token, side: to, by: amount },
          ]),
          activity: { kind: to === 'private' ? 'shield' : 'unshield', private: false, token, amount, usd: amount * tokenOf(token).price },
        })),
      swap: (draft) =>
        void perform(draft.side === 'private', () => {
          const { toAmount } = quote(draft);
          return {
            tokens: moved([
              { symbol: draft.from, side: draft.side, by: -draft.amount },
              { symbol: draft.to, side: draft.side, by: toAmount },
            ]),
            activity: { kind: 'swap', private: draft.side === 'private', token: draft.from, amount: draft.amount, toToken: draft.to, toAmount, usd: draft.amount * tokenOf(draft.from).price },
          };
        }),
      quote: async (draft) => {
        await sleep(150);
        return quote(draft);
      },
      fee: (side) => (side === 'private' ? 'Sponsored' : 'About $0.42'),
      clear: () => {
        const { phase } = transfers.getState();
        if (phase === 'done' || phase === 'failed') transfers.set({ phase: 'idle', progress: null, error: null, activity: null });
      },
    },
  };
};
