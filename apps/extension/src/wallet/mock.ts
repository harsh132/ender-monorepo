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

import { amountOf } from './holdings';
import { PRIVATE } from './index';
import type { AccountsState, Activity, Holding, NetworksState, Place, PortfolioState, Quote, Side, Site, SiteRequest, SitesState, SwapDraft, Token, TokenInfo, Transfer, TransferState, Wallet } from './index';

const KEY = 'ender.mock.v7';

/** Shown as the new wallet's phrase, and by "show the recovery phrase". Sample words: not a wallet. */
export const SAMPLE_PHRASE = 'orbit lamp cradle visa harbor empty jelly raven sketch tunnel maple dawn';
/** The password that the mock refuses. */
export const WRONG_PASSWORD = 'wrong';
/** A payment to this address fails, to show the error path. */
export const FAILING_ADDRESS = '0x000000000000000000000000000000000000dead';

/** The SDK's four built-in networks, without their RPCs: the mock calls none. */
const network = (key: string, chainId: number, name: string, shortName: string, symbol: string, color: string, isTestnet = false): NetworkInfo => ({
  key,
  chainId,
  name,
  shortName,
  nativeCurrency: { symbol, name: symbol === 'ETH' ? 'Ether' : 'Polygon Ecosystem Token', decimals: 18 },
  rpcUrls: [],
  blockExplorer: '',
  color,
  isTestnet,
  builtIn: true,
});
const NETWORKS: NetworkInfo[] = [
  network('ethereum', 1, 'Ethereum Mainnet', 'Ethereum', 'ETH', '#627EEA'),
  network('arbitrum', 42161, 'Arbitrum One', 'Arbitrum', 'ETH', '#28A0F0'),
  network('polygon', 137, 'Polygon', 'Polygon', 'POL', '#8247E5'),
  network('sepolia', 11155111, 'Sepolia Testnet', 'Sepolia', 'ETH', '#F59E0B', true),
];
const ETHEREUM = NETWORKS[0]!;

/** The tokens that the mock knows, with a price that does not move. */
const TOKENS: TokenInfo[] = [
  { symbol: 'ETH', name: 'Ether', price: 3412.5 },
  { symbol: 'USDC', name: 'USD Coin', price: 1 },
  { symbol: 'WETH', name: 'Wrapped Ether', price: 3412.5 },
  { symbol: 'DAI', name: 'Dai', price: 1 },
];

/** The site that the developer part of the settings lets ask. */
const SAMPLE_SITE = 'https://app.example.org';
const SAMPLE_MESSAGE = 'app.example.org wants you to sign in.\n\nNonce: 8f3a1c\nIssued at: 2026-11-12T10:00:00Z';

const PRIVATE_ADDRESS = '0zk1qy8f3mpl0x7vd2c9h4ks6t5wajr8eun3zgq0y2x7lc5v9d4hm6tk8s3pw0fj2ar7ne5zq4yx9lg6cv3dh8mt2ks5pw7fj0ar4ne9zq6yx3lg8cv5dh2mk4x9';

type Saved = {
  status: 'none' | 'locked' | 'unlocked';
  quickUnlock: boolean;
  /** Not in a wallet that an older build stored: then the wallet has no name. */
  name?: string | null;
  accounts: Account[];
  active: number;
  network: string;
  holdings: Holding[];
  activity: Activity[];
  sites: Site[];
  requests: SiteRequest[];
};

/** Forty hex digits from a text: a made-up address that is the same each time. */
const fakeAddress = (text: string): string => {
  let hex = '';
  for (let round = 0; hex.length < 40; round++) {
    let h = 2166136261 ^ round;
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
    hex += (h >>> 0).toString(16).padStart(8, '0');
  }
  return `0x${hex.slice(0, 40)}`;
};

// The sample wallet's public addresses: three accounts, and the address of the one site that it is
// connected to. Each site has its own address: it comes from the site's name.
const ACCOUNT_1 = '0x4f2a9c1b7e3d5a6082f1b4c7d9e0a3b5c6d7c81e';
const NFT_DROPS = '0x9e3c5b1a7d2f4e6088c1a3b5d7f90e2c4a6bb0d4';
const PAYROLL = '0x2b7d8e1f3a5c7092b4d6f8e0a1c3e5072b9d0a17';
const UNISWAP_SITE = 'https://app.uniswap.org';
const UNISWAP = fakeAddress(UNISWAP_SITE);

const HOUR = 3_600_000;
const sample = (): Saved => {
  const now = Date.now();
  return {
    status: 'none',
    quickUnlock: false,
    name: null,
    accounts: [
      { index: 0, address: ACCOUNT_1, label: 'Account 1', autoShield: false, createdAt: now, archived: false },
      { index: 1, address: NFT_DROPS, label: 'NFT drops', autoShield: false, createdAt: now, archived: false },
      { index: 2, address: PAYROLL, label: 'Payroll', autoShield: true, createdAt: now, archived: false },
    ],
    active: 0,
    network: ETHEREUM.key,
    sites: [{ origin: UNISWAP_SITE, address: UNISWAP, since: now - 400 * HOUR, connected: true }],
    requests: [],
    // Two networks, the private balance on each, and three public addresses that have funds. Payroll
    // has none: what arrives there goes to the private balance.
    holdings: [
      { token: 'ETH', network: 'ethereum', owner: PRIVATE, amount: 1.2 },
      { token: 'ETH', network: 'ethereum', owner: ACCOUNT_1, amount: 0.15 },
      { token: 'ETH', network: 'arbitrum', owner: PRIVATE, amount: 0.64113 },
      { token: 'ETH', network: 'arbitrum', owner: NFT_DROPS, amount: 0.06587 },
      { token: 'USDC', network: 'ethereum', owner: PRIVATE, amount: 1000 },
      { token: 'USDC', network: 'ethereum', owner: UNISWAP, amount: 316.29 },
      { token: 'USDC', network: 'arbitrum', owner: PRIVATE, amount: 544.21 },
      { token: 'WETH', network: 'arbitrum', owner: PRIVATE, amount: 0.12 },
      { token: 'DAI', network: 'ethereum', owner: PRIVATE, amount: 176.04 },
      { token: 'DAI', network: 'ethereum', owner: ACCOUNT_1, amount: 183.23 },
    ],
    activity: [
      { id: 'a5', kind: 'send', side: 'private', counterparty: '0zk1qz7m4t9x2kd8w5ps0jc3vy6ha8ul4nf2re7gb5qx9d0wm3kt6sy8ph2cj4vn7la5zr9ex3gu6fd8wq2mb4tk7hs9yp5jc0vn3lx6ar8ze2gd4uf7wq9mk5tt7e2', token: 'USDC', amount: 250, usd: 250, network: 'ethereum', at: now - 2 * HOUR, hash: '0x9c41e07a5b2d8f3c6e1a4b7d0f2c5e8a1b4d7f0a3c6e9b2d5f8a1c4e7b0d3f69' },
      { id: 'a4', kind: 'receive', side: 'public', counterparty: '0x71c7656ec7ab88b098defb751b7401b5f6d89a3f', token: 'USDC', amount: 1200, usd: 1200, network: 'arbitrum', address: NFT_DROPS, at: now - 5 * HOUR, hash: '0x3be8d1f47a0c2e5b8d1f4a7c0e3b6d9f2a5c8e1b4d7f0a3c6e9b2d5f8a1c47d2' },
      { id: 'a3', kind: 'swap', side: 'private', token: 'ETH', amount: 0.3, toToken: 'USDC', toAmount: 1021.4, usd: 1023.75, network: 'ethereum', at: now - 26 * HOUR, hash: '0x71f0a3c6e9b2d5f8a1c4e7b0d3f69c41e07a5b2d8f3c6e1a4b7d0f2c5e8a1be4' },
      { id: 'a2', kind: 'shield', side: 'public', token: 'ETH', amount: 0.2148, usd: 733, network: 'ethereum', address: ACCOUNT_1, at: now - 30 * HOUR, hash: '0xe5b8d1f4a7c0e3b6d9f2a5c8e1b4d7f0a3c6e9b2d5f8a1c47d23be8d1f47a0c2' },
      { id: 'a1', kind: 'send', side: 'public', counterparty: 'mira.eth', token: 'DAI', amount: 40, usd: 40, network: 'ethereum', address: ACCOUNT_1, at: now - 74 * HOUR, hash: '0x0d3f69c41e07a5b2d8f3c6e1a4b7d0f2c5e8a1b4d7f0a3c6e9b2d5f8a1c4e7b8' },
    ],
  };
};

const read = (): Saved => {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Saved | null;
    if (saved && [saved.accounts, saved.holdings, saved.activity, saved.sites, saved.requests].every(Array.isArray)) return saved;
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
  const walletName = cell<{ name: string | null }>({ name: saved.name ?? null });
  const accounts = cell<AccountsState>({ accounts: saved.accounts, active: saved.active, privateAddress: PRIVATE_ADDRESS });
  const networkOf = (): NetworkInfo => NETWORKS.find((n) => n.key === saved.network) ?? ETHEREUM;
  const activeAddress = (): string => (saved.accounts.find((a) => a.index === saved.active) ?? saved.accounts[0])?.address ?? '';
  /** `Token`'s two balances: those on the active network, with the active address as the public one. */
  const portfolioOf = (): PortfolioState => {
    const network = networkOf().key;
    const held = (token: string, owner: string): number => amountOf(saved.holdings, { token, network, owner });
    return { tokens: TOKENS.map((t): Token => ({ ...t, private: held(t.symbol, PRIVATE), public: held(t.symbol, activeAddress()) })), holdings: saved.holdings };
  };
  const networks = cell<NetworksState>({ networks: NETWORKS, active: networkOf() });
  const sites = cell<SitesState>({ sites: saved.sites, requests: saved.requests });
  const portfolio = cell<PortfolioState>(portfolioOf());
  const activity = cell<Activity[]>(saved.activity);
  const IDLE: TransferState = { draft: null, phase: 'idle', progress: null, error: null, activity: null };
  const transfers = cell<TransferState>(IDLE);

  const setVault = (patch: Partial<VaultState>): void => vault.set({ ...vault.getState(), ...patch });
  /** Shows `saved` in every store. */
  const publish = (): void => {
    setVault({ status: saved.status, address: address(), quickUnlock: saved.quickUnlock });
    walletName.set({ name: saved.name ?? null });
    accounts.set({ accounts: saved.accounts, active: saved.active, privateAddress: PRIVATE_ADDRESS });
    networks.set({ networks: NETWORKS, active: networkOf() });
    portfolio.set(portfolioOf());
    activity.set(saved.activity);
    sites.set({ sites: saved.sites, requests: saved.requests });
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

  const tokenOf = (symbol: string): TokenInfo => {
    const token = TOKENS.find((t) => t.symbol === symbol);
    if (!token) throw new Error(`The wallet has no ${symbol}.`);
    return token;
  };
  /** The network of a transaction, and the holder on each of its two sides. It refuses a network or an address that is not the wallet's. */
  const placeOf = ({ network = saved.network, address = activeAddress() }: Place) => {
    if (!NETWORKS.some((n) => n.key === network)) throw new Error('The wallet does not have this network.');
    if (![...saved.accounts, ...saved.sites].some((a) => a.address === address)) throw new Error('The wallet does not have this address.');
    return { network, address, owner: (side: Side): string => (side === 'private' ? PRIVATE : address) };
  };
  /** The holdings after `changes` to one holding each. It refuses a holding below zero. */
  const moved = (network: string, changes: { symbol: string; owner: string; by: number }[]): Holding[] =>
    changes.reduce((holdings, { symbol, owner, by }) => {
      tokenOf(symbol);
      const is = (h: Holding): boolean => h.token === symbol && h.network === network && h.owner === owner;
      const at = holdings.findIndex(is);
      const next = (holdings[at]?.amount ?? 0) + by;
      // Floats: what a payment leaves can be a hair under zero, or dust that is not a real balance.
      // What comes in stays, down to the smallest unit of a token (18 decimals): a swap can give less
      // than that, and no field can show or take it.
      if (next < -1e-9) throw new Error(`Not enough ${symbol} in the ${owner === PRIVATE ? 'private' : 'public'} balance.`);
      // A holding of nothing is no holding.
      if (next < (by < 0 ? 1e-9 : 1e-18)) return holdings.filter((h) => !is(h));
      const made: Holding = { token: symbol, network, owner, amount: next };
      return at < 0 ? [...holdings, made] : holdings.map((h, i) => (i === at ? made : h));
    }, saved.holdings);
  const quote = ({ from, to, amount }: SwapDraft): Quote => {
    const rate = (tokenOf(from).price / tokenOf(to).price) * (1 - POOL_FEE);
    return { toAmount: amount * rate, rate, minimum: amount * rate * (1 - SLIPPAGE) };
  };

  /**
   * One transaction: the proof for a private one, then the way to the chain, then `apply` changes
   * the balances and gives the activity. A real one takes longer: these times only show the steps.
   */
  const perform = async (proof: boolean, asked: Transfer, apply: () => { holdings: Holding[]; activity: Omit<Activity, 'id' | 'at' | 'hash'> }): Promise<void> => {
    const { phase } = transfers.getState();
    if (phase === 'proving' || phase === 'sending') return;
    // The place as it is at the start: the user can change the network or the address in use while it runs.
    const draft = { ...asked, network: asked.network ?? saved.network, address: asked.address ?? activeAddress() };
    transfers.set({ draft, phase: proof ? 'proving' : 'sending', progress: proof ? 0 : null, error: null, activity: null });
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
      save({ holdings: result.holdings, activity: [done, ...saved.activity] });
      transfers.set({ draft, phase: 'done', progress: null, error: null, activity: done });
    } catch (e) {
      transfers.set({ draft, phase: 'failed', progress: null, error: e instanceof Error ? e.message : String(e), activity: null });
    }
  };
  /** The holder of an address that is the wallet's own: a payment to it moves the funds inside the wallet. */
  const ownerOf = (to: string): string | null =>
    to === PRIVATE_ADDRESS ? PRIVATE : ([...saved.accounts, ...saved.sites].find((a) => a.address.toLowerCase() === to.toLowerCase())?.address ?? null);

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
    walletName: {
      getState: walletName.getState,
      subscribe: walletName.subscribe,
      rename: async (next) => {
        reread();
        // ponytail: the SDK's `normalizeWalletName` also takes out hidden characters and counts code points.
        save({ name: next.replace(/\s+/g, ' ').trim().slice(0, 24).trim() || null });
      },
    },
    // The settings' changes are small and at once. Each reads the storage first, as the vault's do.
    accounts: {
      getState: accounts.getState,
      subscribe: accounts.subscribe,
      select: (index) => {
        reread();
        if (saved.accounts.some((a) => a.index === index)) save({ active: index });
      },
      create: async ({ label, autoShield = false }) => {
        await sleep(200);
        reread();
        const index = saved.accounts.length;
        const made: Account = { index, address: fakeAddress(`account ${index}`), label: label.trim() || `Account ${index + 1}`, autoShield, createdAt: Date.now(), archived: false };
        save({ accounts: [...saved.accounts, made] });
        return made;
      },
      rename: async (index, label) => {
        reread();
        if (label.trim()) save({ accounts: saved.accounts.map((a) => (a.index === index ? { ...a, label: label.trim() } : a)) });
      },
      setArchived: async (index, archived) => {
        reread();
        const accounts = saved.accounts.map((a) => (a.index === index ? { ...a, archived } : a));
        const open = accounts.filter((a) => !a.archived);
        if (open.length === 0) throw new Error('The wallet keeps one address that is not archived.');
        // The address in use is never an archived one.
        save({ accounts, active: open.some((a) => a.index === saved.active) ? saved.active : open[0]!.index });
      },
      setAutoShield: async (index, autoShield) => {
        reread();
        save({ accounts: saved.accounts.map((a) => (a.index === index ? { ...a, autoShield } : a)) });
      },
    },
    networks: {
      getState: networks.getState,
      subscribe: networks.subscribe,
      select: (key) => {
        reread();
        if (NETWORKS.some((n) => n.key === key)) save({ network: key });
      },
    },
    sites: {
      getState: sites.getState,
      subscribe: sites.subscribe,
      answer: (id, approve) => {
        reread();
        const request = saved.requests.find((r) => r.id === id);
        if (!request) return;
        const connects = approve && request.kind === 'connect';
        // A site that was connected before has its address already.
        const known = saved.sites.some((s) => s.origin === request.origin);
        save({
          requests: saved.requests.filter((r) => r.id !== id),
          sites: !connects
            ? saved.sites
            : known
              ? saved.sites.map((s) => (s.origin === request.origin ? { ...s, connected: true } : s))
              : [...saved.sites, { origin: request.origin, address: request.address, since: Date.now(), connected: true }],
        });
      },
      disconnect: (origin) => {
        reread();
        // The site keeps its address: it can have funds, and the site gets it again at its next connect.
        save({ sites: saved.sites.map((s) => (s.origin === origin ? { ...s, connected: false } : s)) });
      },
    },
    mock: {
      request: (kind) => {
        reread();
        const id = `r${Date.now()}-${randomHash().slice(2, 8)}`;
        const address = fakeAddress(SAMPLE_SITE);
        save({ requests: [...saved.requests, kind === 'connect' ? { id, origin: SAMPLE_SITE, kind, address } : { id, origin: SAMPLE_SITE, kind, address, message: SAMPLE_MESSAGE }] });
      },
      reset: () => {
        reread();
        const { holdings, activity: samples, sites: first, requests } = sample();
        typed.clear();
        save({ holdings, activity: samples, sites: first, requests });
      },
    },
    portfolio,
    activity,
    transfers: {
      getState: transfers.getState,
      subscribe: transfers.subscribe,
      // Each activity has the wallet's public address only when a side of the transaction is public.
      send: (draft) =>
        void perform(draft.from === 'private', { kind: 'send', ...draft }, () => {
          const { from, to, token, amount, ...place } = draft;
          if (to.toLowerCase() === FAILING_ADDRESS) throw new Error('The network refused the transaction.');
          const { network, address, owner } = placeOf(place);
          const own = ownerOf(to);
          return {
            holdings: moved(network, [{ symbol: token, owner: owner(from), by: -amount }, ...(own ? [{ symbol: token, owner: own, by: amount }] : [])]),
            activity: { kind: 'send', side: from, counterparty: to, token, amount, usd: amount * tokenOf(token).price, network, ...(from === 'public' && { address }) },
          };
        }),
      // Only the way out of the private balance needs a proof.
      move: (draft) =>
        void perform(draft.to === 'public', { kind: 'move', ...draft }, () => {
          const { to, token, amount, ...place } = draft;
          const { network, address, owner } = placeOf(place);
          const from: Side = to === 'private' ? 'public' : 'private';
          return {
            holdings: moved(network, [
              { symbol: token, owner: owner(from), by: -amount },
              { symbol: token, owner: owner(to), by: amount },
            ]),
            activity: { kind: to === 'private' ? 'shield' : 'unshield', side: from, token, amount, usd: amount * tokenOf(token).price, network, address },
          };
        }),
      swap: (asked) =>
        void perform(asked.side === 'private', { kind: 'swap', ...asked }, () => {
          const { network: on, address: at, ...draft } = asked;
          const { network, address, owner } = placeOf({ network: on, address: at });
          const { toAmount } = quote(draft);
          return {
            holdings: moved(network, [
              { symbol: draft.from, owner: owner(draft.side), by: -draft.amount },
              { symbol: draft.to, owner: owner(draft.side), by: toAmount },
            ]),
            activity: { kind: 'swap', side: draft.side, token: draft.from, amount: draft.amount, toToken: draft.to, toAmount, usd: draft.amount * tokenOf(draft.from).price, network, ...(draft.side === 'public' && { address }) },
          };
        }),
      quote: async (draft) => {
        await sleep(150);
        return quote(draft);
      },
      fee: (side) => (side === 'private' ? 'Sponsored' : 'About $0.42'),
      clear: () => {
        const { phase } = transfers.getState();
        if (phase === 'done' || phase === 'failed') transfers.set(IDLE);
      },
    },
  };
};
