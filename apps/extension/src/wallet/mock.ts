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
import { fromUnits, sumAmounts, toUnits } from '@ender/design';
import { BUILT_IN_NETWORKS, colorForChainId } from '@ender/sdk';
import { nativeTokenOf, networksOf, onNetwork } from './adapt';
import type { NetworkForm } from './index';
import { fetchDirectory } from '../network-directory';
import { withListing } from '../registry';
import type { Account, SessionState, VaultState } from '@ender/sdk';

import { createLocker } from '../core/lock';
import { NotYet, PRIVATE } from './index';
import type { AccountsState, Activity, Holding, Network, NetworksState, Nft, NftsState, Place, PortfolioState, Review, RpcState, Side, Site, SiteRequest, SitesState, SwapDraft, TokenInfo, Transfer, TransferState, TxPreview, Wallet } from './index';
import { PRIVATE_NFT, SITE_NFT, nftKey } from './nfts';

const KEY = 'ender.mock.v13';

/** Shown as the new wallet's phrase, and by "show the recovery phrase". Sample words: not a wallet. */
export const SAMPLE_PHRASE = 'orbit lamp cradle visa harbor empty jelly raven sketch tunnel maple dawn';
/** The password that the mock refuses. */
export const WRONG_PASSWORD = 'wrong';
/** A payment to this address fails, to show the error path. */
export const FAILING_ADDRESS = '0x000000000000000000000000000000000000dead';
/** The most network fee of a public transaction, in the native currency: a fixed value. The mock takes no fee from a balance. */
export const MOCK_FEE = '0.000123';
/** RAILGUN's fee on a make private, in parts of 10 000, as on the real networks (0.25%). It comes off what arrives. */
export const MOCK_RAILGUN_BPS = 25n;

const NETWORKS: Network[] = BUILT_IN_NETWORKS.map((n) => ({
  ...n, rpcUrls: [], scanRpcUrls: undefined, rpcHost: new URL(n.rpcUrls[0]!).host,
}));
const ETHEREUM = NETWORKS[0]!;

/** A built-in token of the two networks that the sample wallet uses, with a price that does not move. */
const builtIn = (symbol: string, name: string, decimals: number, price: number, addresses: Record<'ethereum' | 'arbitrum', string | null>): TokenInfo[] =>
  (['ethereum', 'arbitrum'] as const).map((network) => ({ network, address: addresses[network], symbol, name, decimals, builtIn: true, price }));

/**
 * The tokens that the mock knows: the SDK's built-in contracts (`BUILT_IN_TOKENS`), and the tokens
 * that are not built in (`Saved.tokens`). The sample has one: it calls itself "USDC", as a token that
 * anyone deploys can, and it has no price: the screens must keep it apart from the real USDC.
 */
export const UNLISTED_USDC = '0x7a3b5c9d1e2f4a6b8c0d2e4f6a8b0c1d3e5f7a9b';
const UNLISTED: TokenInfo = { network: 'arbitrum', address: UNLISTED_USDC, symbol: 'USDC', name: 'USD Coin', decimals: 6, builtIn: false, price: null };
const TOKENS: TokenInfo[] = [
  ...builtIn('ETH', 'Ether', 18, 3412.5, { ethereum: null, arbitrum: null }),
  ...builtIn('USDC', 'USD Coin', 6, 1, { ethereum: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', arbitrum: '0xaf88d065e77c8cc2239327c5edb3a432268e5831' }),
  ...builtIn('WETH', 'Wrapped Ether', 18, 3412.5, { ethereum: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', arbitrum: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1' }),
  ...builtIn('DAI', 'Dai', 18, 1, { ethereum: '0x6b175474e89094c44da98b954eedeac495271d0f', arbitrum: '0xda10009cbd5d07dd0cecc66161fc93d7c9000da1' }),
];

/**
 * What the mock "reads" from a contract that the user adds: a token that calls itself USDC, as a
 * copy can. A contract that ends in `dead` is no token, to show a refusal.
 */
export const MOCK_READ = { symbol: 'USDC', name: 'USD Coin', decimals: 6 };
/** What the first account has of a token that the user adds: the lists show it at once. */
export const MOCK_ADDED_AMOUNT = '125.5';
/** An RPC URL with this in its host does not answer, and one with `other` answers for chain ID 1: the refusals of the network's form. */
export const DEAD_RPC = 'dead';
/** The address of a built-in token on a network: the sample data names tokens by their symbol. */
const at = (symbol: string, network: string): string | null => TOKENS.find((t) => t.builtIn && t.symbol === symbol && t.network === network)!.address;

/** The site that the developer part of the settings lets ask. */
const SAMPLE_SITE = 'https://app.example.org';
const SAMPLE_MESSAGE = 'app.example.org wants you to sign in.\n\nNonce: 8f3a1c\nIssued at: 2026-11-12T10:00:00Z';

const PRIVATE_ADDRESS = '0zk1qy8f3mpl0x7vd2c9h4ks6t5wajr8eun3zgq0y2x7lc5v9d4hm6tk8s3pqqqw0fj2ar7ne5zq4yx9lg6cv3dh8mt2ks5pw7fj0ar4ne9zq6yx3lg8cv5dh2mk4x9';

type Saved = {
  status: 'none' | 'locked' | 'unlocked';
  quickUnlock: boolean;
  /** A wallet that a passkey opens. Not in a wallet that an older build stored: then a password opens it. */
  passkey?: { synced: boolean; saved: boolean } | null;
  /** Not in a wallet that an older build stored: then the wallet has no name. */
  name?: string | null;
  accounts: Account[];
  active: number;
  network: string;
  /** Additions and overrides, without RPC keys. */
  networks: Network[];
  removedDefaults?: string[];
  /** Sepolia stays hidden when "Show testnets" is off or absent in an older sample. */
  showTestnets?: boolean;
  autoEns?: boolean;
  /** The tokens that are not built in: added, or found. A network that is not in the list hides its own. */
  tokens: TokenInfo[];
  units?: Record<string, number>;
  holdings: Holding[];
  activity: Activity[];
  sites: Site[];
  requests: SiteRequest[];
  /** The NFTs of the public addresses: one entry for each address that holds one. */
  nfts: Nft[];
  /** The NFTs that the user hid (`nftKey`): an add brings one back. */
  hiddenNfts: string[];
  /** The reads of the private balance, for the walk: the mock reads no network, and the sample has none. */
  scans?: PortfolioState['scans'];
  /** Networks whose public balances did not load, for the walk: the sample has none. */
  unread?: PortfolioState['unread'];
  /** Private funds that proof of innocence refused, for the walk: the sample has none. */
  blocked?: PortfolioState['blocked'];
  /** The icons of sites, by origin, as `data:image/…` URLs, for the walk: the mock reads no site, and the sample has none. */
  siteIcons?: Record<string, string>;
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
/** An address as the SDK's preview writes it. */
const shortOf = (address: string): string => `${address.slice(0, 6)}…${address.slice(-4)}`;

/** The contract that the sample site's transactions call: an address that the mock makes. */
const SITE_ROUTER = fakeAddress('Example router');
const USDC_ETHEREUM = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
/** The time before the sample preview ends: long enough to see that it runs. */
const PREVIEW_MS = 3000;
/**
 * The sample transaction and batch of a site, as the SDK gives them: a swap of ETH, and an unlimited
 * approve with a swap of USDC in one batch, whose preview has a warning with danger.
 */
const sampleSends = (): Array<{ kind: 'transaction' | 'calls'; request: Record<string, unknown>; done: TxPreview }> => [
  {
    kind: 'transaction',
    request: {
      network: 'ethereum',
      to: SITE_ROUTER,
      value: '0.05',
      data: `0x7ff36ab5${'0'.repeat(58)}a2c1f7${'0'.repeat(62)}80`,
      fee: MOCK_FEE,
    },
    done: { status: 'done', simulated: true, ok: true, calls: [`Call swapExactETHForTokens on ${shortOf(SITE_ROUTER)} with 0.05 ETH`], changes: [{ text: '−0.05 ETH', in: false }, { text: '+170.4 USDC', in: true }], warnings: [] },
  },
  {
    kind: 'calls',
    request: {
      network: 'ethereum',
      calls: [
        { to: USDC_ETHEREUM, value: '0', data: `0x095ea7b3${'0'.repeat(24)}${SITE_ROUTER.slice(2)}${'f'.repeat(64)}` },
        { to: SITE_ROUTER, value: '0', data: `0x38ed1739${'0'.repeat(56)}5f5e100${'0'.repeat(57)}` },
      ],
      delegates: true,
      fee: MOCK_FEE,
    },
    done: {
      status: 'done',
      simulated: true,
      ok: true,
      calls: [`Allow ${shortOf(SITE_ROUTER)} to spend unlimited USDC`, `Call swapExactTokensForTokens on ${shortOf(SITE_ROUTER)}`],
      changes: [{ text: '−100 USDC', in: false }, { text: '+0.0293 ETH', in: true }],
      warnings: [{ text: `Unlimited USDC allowance to ${shortOf(SITE_ROUTER)}`, danger: true }],
    },
  },
];
/** The RAILGUN contract that a move of the mock names: an address that the mock makes. */
const RAILGUN = fakeAddress('RAILGUN');
/** The contract that a public swap goes through. */
const ROUTER = fakeAddress('Uniswap router');

// The sample wallet's public addresses: three accounts, and the address of the one site that it is
// connected to. Each site has its own address: it comes from the site's name.
const ACCOUNT_1 = '0x4f2a9c1b7e3d5a6082f1b4c7d9e0a3b5c6d7c81e';
const NFT_DROPS = '0x9e3c5b1a7d2f4e6088c1a3b5d7f90e2c4a6bb0d4';
const PAYROLL = '0x2b7d8e1f3a5c7092b4d6f8e0a1c3e5072b9d0a17';
const UNISWAP_SITE = 'https://app.uniswap.org';
const UNISWAP = fakeAddress(UNISWAP_SITE);

/**
 * A sample NFT's image, which the mock makes: a `data:` SVG, as the real wallet gives a page. No file
 * from the web. Its SVG has a script, which an `<img>` never runs.
 */
const picture = (a: string, b: string, mark: string): string =>
  `data:image/svg+xml;base64,${btoa(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><script>alert(1)</script><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs><rect width="64" height="64" fill="url(#g)"/><text x="32" y="41" font-family="sans-serif" font-size="22" font-weight="700" text-anchor="middle" fill="#fff">${mark}</text></svg>`,
  )}`;
/** The sample NFTs' contracts, and their images by `nftKey` (the real wallet's are in the core). */
const HARBOR = fakeAddress('Quiet Harbor');
const TICKETS = fakeAddress('Harbor Tickets');
const NOTES = fakeAddress('Field Notes');
const LONG = fakeAddress('Long name');
const POOLS = fakeAddress('Pool position');
/** What the mock "reads" of an NFT that the user adds: an ERC-721 that the first account holds. A contract that ends in `dead` is no NFT, and one that ends in `beef` is held by no address of the wallet. */
export const MOCK_NFT_COLLECTION = 'Added Art';
const IMAGES: Record<string, string> = {
  [`ethereum ${HARBOR} 12`]: picture('#2f6f73', '#a3c9a8', 'QH'),
  [`ethereum ${HARBOR} 3`]: picture('#5b3f8c', '#c9a3d6', 'QH'),
  [`arbitrum ${TICKETS} 1`]: picture('#b4532a', '#f2c46d', '5'),
  [`ethereum ${LONG} 88`]: picture('#264653', '#e9c46a', 'LN'),
  [`ethereum ${POOLS} 4021`]: picture('#ff007a', '#ffd1e8', 'U'),
};
/** The image of an NFT that the user adds in the mock. */
const ADDED_IMAGE = picture('#3d405b', '#81b29a', '+');
/** The sample: two networks, two accounts, an ERC-1155 with more than 1, one with no image, one with a long name, and one that a site's address holds. */
const sampleNfts = (): Nft[] => {
  const nft = (network: string, contract: string, tokenId: string, owner: string, x: Partial<Nft>): Nft => ({ network, contract, tokenId, standard: 'erc721', owner, count: '1', name: null, collection: null, image: true, metadata: true, ...x });
  return [
    nft('ethereum', HARBOR, '12', ACCOUNT_1, { name: 'Quiet Harbor #12', collection: 'Quiet Harbor' }),
    nft('arbitrum', TICKETS, '1', NFT_DROPS, { standard: 'erc1155', count: '5', name: 'Harbor Day Ticket', collection: 'Harbor Tickets' }),
    // No image in its metadata, and no name: the collection and its ID.
    nft('arbitrum', NOTES, '7', NFT_DROPS, { collection: 'Field Notes', image: false }),
    nft('ethereum', LONG, '88', ACCOUNT_1, { name: 'The very long name of an NFT whose metadata says much more than a row of a list can hold', collection: 'Long Names of the Open Sea' }),
    // A site's address holds it: the wallet does not send from such an address yet.
    nft('ethereum', POOLS, '4021', UNISWAP, { name: 'Pool position #4021', collection: 'Pool Positions' }),
  ];
};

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
    networks: [],
    tokens: [UNLISTED],
    sites: [{ origin: UNISWAP_SITE, address: UNISWAP, since: now - 400 * HOUR, connected: true }],
    requests: [],
    nfts: sampleNfts(),
    hiddenNfts: [],
    // Two networks, the private balance on each, and three public addresses that have funds. Payroll
    // has none: what arrives there goes to the private balance. NFT drops also has the token that is
    // not built in: it has no price, so no total counts it.
    holdings: [
      { token: at('ETH', 'ethereum'), network: 'ethereum', owner: PRIVATE, amount: '1.2' },
      { token: at('ETH', 'ethereum'), network: 'ethereum', owner: ACCOUNT_1, amount: '0.15' },
      { token: at('ETH', 'arbitrum'), network: 'arbitrum', owner: PRIVATE, amount: '0.64113' },
      { token: at('ETH', 'arbitrum'), network: 'arbitrum', owner: NFT_DROPS, amount: '0.06587' },
      { token: at('USDC', 'ethereum'), network: 'ethereum', owner: PRIVATE, amount: '1000' },
      { token: at('USDC', 'ethereum'), network: 'ethereum', owner: UNISWAP, amount: '316.29' },
      { token: at('USDC', 'arbitrum'), network: 'arbitrum', owner: PRIVATE, amount: '544.21' },
      { token: at('WETH', 'arbitrum'), network: 'arbitrum', owner: PRIVATE, amount: '0.12' },
      { token: at('DAI', 'ethereum'), network: 'ethereum', owner: PRIVATE, amount: '176.04' },
      { token: at('DAI', 'ethereum'), network: 'ethereum', owner: ACCOUNT_1, amount: '183.23' },
      { token: UNLISTED_USDC, network: 'arbitrum', owner: NFT_DROPS, amount: '500' },
    ],
    activity: [
      { id: 'a5', kind: 'send', side: 'private', counterparty: '0zk1qz7m4t9x2kd8w5ps0jc3vy6ha8ul4nf2re7gb5qx9d0wm3kt6sy8ph2cj4vn7la5zr9ex3gu6fd8wq2mb4tk7hs9yp5jc0vn3lx6ar8ze2gd4uf7wq9mk5tt7e2', token: at('USDC', 'ethereum'), amount: '250', usd: 250, network: 'ethereum', at: now - 2 * HOUR, hash: '0x9c41e07a5b2d8f3c6e1a4b7d0f2c5e8a1b4d7f0a3c6e9b2d5f8a1c4e7b0d3f69', status: 'confirmed' },
      // A private payment: its sender's 0zk address and text are what the sender wrote. The text has markup and a site's name, which must show as plain text.
      { id: 'a4', kind: 'receive', side: 'private', counterparty: '0zk1qyn4x8w2ks6pj3vd9ha5ul7mf0re2gb8qt4zc6wy1sk3dh9pl5jf7xn2qqqqqqqqqqqqqqqqqqqqva8mr4ue6zq0ty3gc5kd7wh9sp1nb3lj6xa8vr2me4u7rv9', memo: 'Rent for June <b>thanks</b> example.com', token: at('USDC', 'arbitrum'), amount: '1200', usd: null, network: 'arbitrum', at: now - 5 * HOUR, hash: '0x3be8d1f47a0c2e5b8d1f4a7c0e3b6d9f2a5c8e1b4d7f0a3c6e9b2d5f8a1c47d2', status: 'confirmed' },
      { id: 'a3', kind: 'swap', side: 'private', token: at('ETH', 'ethereum'), amount: '0.3', toToken: at('USDC', 'ethereum'), toAmount: '1021.4', usd: 1023.75, network: 'ethereum', at: now - 26 * HOUR, hash: '0x71f0a3c6e9b2d5f8a1c4e7b0d3f69c41e07a5b2d8f3c6e1a4b7d0f2c5e8a1be4', status: 'confirmed' },
      { id: 'a2', kind: 'shield', side: 'public', token: at('ETH', 'ethereum'), amount: '0.2148', usd: 733, network: 'ethereum', address: ACCOUNT_1, at: now - 30 * HOUR, hash: '0xe5b8d1f4a7c0e3b6d9f2a5c8e1b4d7f0a3c6e9b2d5f8a1c47d23be8d1f47a0c2', status: 'confirmed' },
      { id: 'a1', kind: 'send', side: 'public', counterparty: 'mira.eth', token: at('DAI', 'ethereum'), amount: '40', usd: 40, network: 'ethereum', address: ACCOUNT_1, at: now - 74 * HOUR, hash: '0x0d3f69c41e07a5b2d8f3c6e1a4b7d0f2c5e8a1b4d7f0a3c6e9b2d5f8a1c4e7b8', status: 'confirmed' },
      // A transaction that the wallet sent for the connected site, from the site's own address, to a contract.
      { id: 'a6', kind: 'site', side: 'public', site: { origin: UNISWAP_SITE, to: fakeAddress('Uniswap router'), calls: false }, token: null, amount: '0.02', usd: 68.25, network: 'ethereum', address: UNISWAP, at: now - 50 * HOUR, hash: '0x4a7c0e3b6d9f2a5c8e1b4d7f0a3c6e9b2d5f8a1c47d23be8d1f47a0c2e5b8d1f', status: 'confirmed' },
      // An NFT that Account 1 sent: the row names it and the receiver, with no amount and no dollar value.
      { id: 'a7', kind: 'nft', side: 'public', counterparty: fakeAddress('A friend'), nft: { contract: HARBOR, tokenId: '3', name: 'Quiet Harbor' }, token: null, amount: '1', usd: null, network: 'ethereum', address: ACCOUNT_1, at: now - 28 * HOUR, hash: '0x6e9b2d5f8a1c47d23be8d1f47a0c2e5b8d1f4a7c0e3b6d9f2a5c8e1b4d7f0a3c', status: 'confirmed' },
      // An old private note that the engine has no time for: of an unknown time, and last. It moved an NFT too.
      { id: 'a0', kind: 'receive', side: 'private', token: at('DAI', 'ethereum'), amount: '25', usd: null, network: 'ethereum', at: null, hash: '0x5d2a8c1f4e7b0a3d6c9f2e5b8a1d4c7f0e3b6a9d2c5f8e1b4a7d0c3f6e9b2a58', status: 'confirmed', nfts: true },
    ],
  };
};

const read = (): Saved => {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Saved | null;
    if (saved && [saved.accounts, saved.networks, saved.tokens, saved.holdings, saved.activity, saved.sites, saved.requests, saved.nfts, saved.hiddenNfts].every(Array.isArray)) return saved;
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
/** Half a percent of a swap can go to a price that moves: the least is 995 parts in 1000. */
const SLIPPAGE = 5n;
/** The pool keeps 0.3% of a swap. */
const POOL_FEE = 3n;
/** A price as an integer of 18 decimals, for the swap's arithmetic. The mock's prices have few digits. */
const priceUnits = (price: number): bigint => toUnits(String(price), 18)!;

/** `pace` scales every wait: 1 for a person, 0 for a test. */
export const createMockWallet = (pace = 1): Wallet => {
  const sleep = (ms: number): Promise<void> => wait(ms * pace);
  let saved = read();

  // As the real vault: a locked vault gives no address.
  const address = (): string | null => (saved.status === 'unlocked' ? (saved.accounts[0]?.address ?? null) : null);
  const vault = cell<VaultState>({ status: saved.status, address: address(), quickUnlock: saved.quickUnlock, passkey: saved.passkey ?? null, busy: null, progress: null, error: null });
  // The mock's data opens with the vault, at once.
  const sessionOf = (): SessionState => ({ status: saved.status === 'unlocked' ? 'open' : 'locked', error: null });
  const session = cell<SessionState>(sessionOf());
  const walletName = cell<{ name: string | null }>({ name: saved.name ?? null });
  const rpc = cell<RpcState>({ autoEns: saved.autoEns === true, mode: 'nox', worker: 'ready', error: null });
  const accounts = cell<AccountsState>({ accounts: saved.accounts, active: saved.active, privateAddress: PRIVATE_ADDRESS });
  const configured = (): Network[] => [
    ...NETWORKS.filter((n) => !saved.removedDefaults?.includes(n.key)).map((n) => saved.networks.find((x) => x.key === n.key) ?? n),
    ...saved.networks.filter((n) => !n.builtIn),
  ];
  const allNetworks = () => configured().filter((n) => saved.showTestnets || !n.isTestnet);
  const networkState = (): NetworksState => networksOf({
    phase: 'ready', networks: configured(), showTestnets: !!saved.showTestnets, error: null,
    active: allNetworks().find((n) => n.key === saved.network) ?? allNetworks()[0] ?? null,
  });
  const allTokens = (every = false): TokenInfo[] => {
    const list = every ? configured() : allNetworks();
    return list.flatMap((n) => {
      const native = TOKENS.find((t) => t.network === n.key && !t.address);
      const contracts = [...TOKENS, ...saved.tokens].filter((t) => t.network === n.key && t.address);
      return [nativeTokenOf(n, native?.price ?? null), ...contracts].map((t) => {
        const decimals = saved.units?.[`${n.key}:${t.address}`] ?? t.decimals;
        return onNetwork(n, { ...t, decimals });
      });
    });
  };
  const activeAddress = (): string => (saved.accounts.find((a) => a.index === saved.active) ?? saved.accounts[0])?.address ?? '';
  // The mock reads no network: all is read, and nothing waits, but for the reads that the walk stores. What is on a network that is not in the list does not show.
  const shown = <T extends { network: string }>(list: T[]): T[] => list.filter((x) => allNetworks().some((n) => n.key === x.network));
  const portfolioOf = (): PortfolioState => ({ tokens: allTokens(), allTokens: allTokens(true), holdings: shown(saved.holdings), pending: [], blocked: shown(saved.blocked ?? []), loading: false, unread: shown(saved.unread ?? []), scans: shown(saved.scans ?? []) });
  const networks = cell<NetworksState>(networkState());
  const sites = cell<SitesState>({ sites: saved.sites, requests: saved.requests, held: [], failed: [] });
  const portfolio = cell<PortfolioState>(portfolioOf());
  const shownActivity = () => shown(saved.activity).sort((a, b) => (b.at ?? -1) - (a.at ?? -1));
  const activity = cell<Activity[]>(shownActivity());
  const nftsOf = (): NftsState => ({ nfts: shown(saved.nfts), loading: false, error: null });
  const nfts = cell<NftsState>(nftsOf());
  const IDLE: TransferState = { draft: null, phase: 'idle', progress: null, error: null, unclear: false, activity: null, approve: null };
  const transfers = cell<TransferState>(IDLE);
  /** The sites' transactions that the user approved and that are on their way. */
  const siteSends = cell({ sending: 0 });
  const lock = (): void => {
    if (saved.status === 'unlocked') save({ status: 'locked' });
  };
  const locker = createLocker({ own: transfers, sites: siteSends, vault: { ...vault, lock } });

  const setVault = (patch: Partial<VaultState>): void => vault.set({ ...vault.getState(), ...patch });
  /** Shows `saved` in every store. */
  const publish = (): void => {
    setVault({ status: saved.status, address: address(), quickUnlock: saved.quickUnlock, passkey: saved.passkey ?? null });
    if (session.getState().status !== sessionOf().status) session.set(sessionOf());
    walletName.set({ name: saved.name ?? null });
    if (rpc.getState().autoEns !== !!saved.autoEns) rpc.set({ ...rpc.getState(), autoEns: !!saved.autoEns });
    accounts.set({ accounts: saved.accounts, active: saved.active, privateAddress: PRIVATE_ADDRESS });
    networks.set(networkState());
    portfolio.set(portfolioOf());
    activity.set(shownActivity());
    nfts.set(nftsOf());
    sites.set({ sites: saved.sites, requests: saved.requests, held: [], failed: [] });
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
  const withPasskey = (): Promise<boolean> =>
    run('create', 900, () => {
      if (saved.status !== 'none') throw new Error('A wallet already exists.');
      save({ ...sample(), status: 'unlocked', passkey: { synced: true, saved: false } });
      return true;
    });
  const check = (password: string): void => {
    if (password === WRONG_PASSWORD) throw new Error('Incorrect password.');
  };
  // An operation must not write over what another page did during its wait.
  const mustExist = (): void => {
    if (saved.status === 'none') throw new Error('There is no wallet.');
  };

  const tokenOf = (network: string, address: string | null): TokenInfo => {
    const token = allTokens().find((t) => t.network === network && t.address === address);
    if (!token) throw new Error('The wallet does not have this token on this network.');
    return token;
  };
  /** An amount of a draft in base units. It refuses text that is not an amount of the token. */
  const unitsOf = (token: TokenInfo, text: string): bigint => {
    const units = toUnits(text, token.decimals);
    if (units === null) throw new Error(`"${text}" is not an amount of ${token.symbol}. It can have ${token.decimals} decimals at most.`);
    if (units <= 0n) throw new Error('The amount must be more than zero.');
    return units;
  };
  const usdOf = (token: TokenInfo, amount: string): number | null => (token.price === null ? null : Number(amount) * token.price);
  /** The network of a transaction, and the holder on each of its two sides. It refuses a network or an address that is not the wallet's. */
  const placeOf = ({ network, address }: Required<Place>) => {
    if (!allNetworks().some((n) => n.key === network)) throw new Error('The wallet does not have this network.');
    if (![...saved.accounts, ...saved.sites].some((a) => a.address === address)) throw new Error('The wallet does not have this address.');
    return { network, address, owner: (side: Side): string => (side === 'private' ? PRIVATE : address) };
  };
  /** The holdings after `changes` (in base units) to one holding each. It refuses a holding below zero. A holding of nothing is no holding. */
  const moved = (network: string, changes: { token: string | null; owner: string; by: bigint }[]): Holding[] =>
    changes.reduce((holdings, { token, owner, by }) => {
      const info = tokenOf(network, token);
      const is = (h: Holding): boolean => h.token === token && h.network === network && h.owner === owner;
      const at = holdings.findIndex(is);
      const next = (at < 0 ? 0n : (toUnits(holdings[at]!.amount, info.decimals) ?? 0n)) + by;
      if (next < 0n) throw new Error(`Not enough ${info.symbol} in the ${owner === PRIVATE ? 'private' : 'public'} balance.`);
      if (next === 0n) return holdings.filter((h) => !is(h));
      const made: Holding = { token, network, owner, amount: fromUnits(next, info.decimals) };
      return at < 0 ? [...holdings, made] : holdings.map((h, i) => (i === at ? made : h));
    }, saved.holdings);
  /** In base units: the `to` tokens that are worth the `from` tokens, less the pool's part, rounded down. */
  const quote = (draft: SwapDraft): { units: bigint; toAmount: string; minimum: string } => {
    const network = draft.network ?? saved.network;
    const [from, to] = [tokenOf(network, draft.from), tokenOf(network, draft.to)];
    if (!from.price || !to.price) throw new Error('The wallet has no price for this swap.');
    const units = (unitsOf(from, draft.amount) * priceUnits(from.price) * 10n ** BigInt(to.decimals) * (1000n - POOL_FEE)) / (priceUnits(to.price) * 10n ** BigInt(from.decimals) * 1000n);
    return {
      units,
      toAmount: fromUnits(units, to.decimals),
      minimum: fromUnits((units * (1000n - SLIPPAGE)) / 1000n, to.decimals),
    };
  };

  const placed = (draft: Place) => placeOf({ network: draft.network ?? saved.network, address: draft.address ?? activeAddress() });
  const previewSwap = (draft: SwapDraft, { network, owner }: Pick<ReturnType<typeof placeOf>, 'network' | 'owner'>) => {
    const info = tokenOf(network, draft.from);
    const fee = draft.side === 'public' ? MOCK_FEE : null;
    let units = unitsOf(info, draft.amount);
    if (draft.max && fee !== null && draft.from === null) units -= toUnits(fee, info.decimals)!;
    if (units <= 0n) throw new Error(`There is not enough ${info.symbol} to pay the network fee.`);
    moved(network, [{ token: draft.from, owner: owner(draft.side), by: -units }]);
    const amount = fromUnits(units, info.decimals);
    const { toAmount, minimum } = quote({ ...draft, amount, network });
    return { amount, fee, swap: { token: draft.to, service: 'Uniswap', quote: toAmount, least: minimum, backFee: null, arrives: minimum } };
  };

  /**
   * One transaction: the proof for a private one, then the way to the network, then `apply` changes
   * the balances at the transaction's place and gives the activity, which waits for a block for a
   * short time. A real one takes longer: these times only show the steps.
   */
  const perform = async (proof: boolean, asked: Transfer, apply: (at: ReturnType<typeof placeOf>) => { holdings: Holding[]; activity: Omit<Activity, 'id' | 'at' | 'hash' | 'status'> }): Promise<void> => {
    const { phase } = transfers.getState();
    if (phase === 'proving' || phase === 'sending') return;
    // The place as it is at the start: the network and the address in use can change while it runs.
    // The screens show this place, so the balances change there and in no other place.
    const draft = { ...asked, network: asked.network ?? saved.network, address: asked.address ?? activeAddress() };
    transfers.set({ ...IDLE, draft, phase: proof ? 'proving' : 'sending', progress: proof ? 0 : null });
    if (proof) {
      for (let step = 1; step <= 10; step++) {
        await sleep(260);
        transfers.set({ ...transfers.getState(), progress: step / 10 });
      }
      transfers.set({ ...transfers.getState(), phase: 'sending', progress: null });
    }
    await sleep(1100);
    let sent: Activity;
    try {
      // As in `run`: on what the storage holds now.
      reread();
      if (saved.status !== 'unlocked') throw new Error('The wallet is locked.');
      const result = apply(placeOf(draft));
      sent = { ...result.activity, id: `a${Date.now()}-${randomHash().slice(2, 8)}`, at: Date.now(), hash: randomHash(), status: 'pending' };
      if (sent.counterparty) typed.add(sent.id);
      save({ holdings: result.holdings, activity: [sent, ...saved.activity] });
      transfers.set({ ...IDLE, draft, phase: 'pending', activity: sent });
    } catch (e) {
      transfers.set({ ...IDLE, draft, phase: 'failed', error: e instanceof Error ? e.message : String(e) });
      return;
    }
    // A block: another transaction can start while this one waits for it.
    await sleep(900);
    reread();
    const done: Activity = { ...sent, status: 'confirmed' };
    save({ activity: saved.activity.map((a) => (a.id === sent.id ? done : a)) });
    if (transfers.getState().draft === draft) transfers.set({ ...IDLE, draft, phase: 'done', activity: done });
  };
  /** The transactions that the user checked, by the ID of their review: what `send` sends, with the amount of the review and RAILGUN's fee in base units. */
  const reviews = new Map<string, Transfer & Required<Place> & { railgunFee: bigint }>();
  /** The holder of an address that is the wallet's own: a payment to it moves the funds inside the wallet. */
  const ownerOf = (to: string): string | null =>
    to === PRIVATE_ADDRESS ? PRIVATE : ([...saved.accounts, ...saved.sites].find((a) => a.address.toLowerCase() === to.toLowerCase())?.address ?? null);

  const saveNetwork = async (form: NetworkForm, key?: string) => {
    const { name, chainId, rpcUrl, symbol, explorer, decimals = 18, isTestnet = false } = form;
    const before = configured().find((n) => n.key === key);
    if (key !== undefined && !before) throw new Error('That network is not in the list.');
    if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error('The chain ID must be a whole number above 0.');
    if (!name.trim() || name.trim().length > 64) throw new Error('The name must have 1 to 64 characters.');
    if ((form.shortName?.trim().length ?? 0) > 64) throw new Error('The short name must have at most 64 characters.');
    if (!symbol.trim() || symbol.trim().length > 12) throw new Error('The currency symbol must have 1 to 12 characters.');
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw new Error('Use 0 to 36 decimals.');
    const taken = configured().find((n) => n.key !== key && n.chainId === chainId);
    if (taken) throw new Error(`Chain ID ${chainId} is already in the list: ${taken.name}.`);
    let host = before?.chainId === chainId ? before.rpcHost : null;
    if (rpcUrl.trim()) {
      const m = /^(https?):\/\/([^/?#\s@]+)(?:[/?#]\S*)?$/i.exec(rpcUrl.trim());
      if (!m || (m[1]!.toLowerCase() !== 'https' && !/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(m[2]!))) throw new Error(`Not an HTTPS URL: ${m?.[2] ?? 'that URL'}`);
      host = m[2]!;
      await sleep(1200);
      if (host.includes(DEAD_RPC)) throw new Error(`${host} did not answer: no answer in 8 s`);
      if (host.includes('other')) throw new Error(`${host} is an RPC of chain ID 1, not ${chainId}.`);
    }
    if (!host) throw new Error('Give at least one RPC URL.');
    if (explorer.trim() && !/^https:\/\/[^/?#\s]+/i.test(explorer.trim())) throw new Error(`Not an HTTPS URL: ${explorer.trim().replace(/^\w+:\/\//, '').split(/[/?#]/)[0]}`);
    reread();
    const original = NETWORKS.find((n) => n.chainId === chainId);
    const made: Network = {
      key: original?.key ?? `custom-${chainId}`, chainId, name: name.trim(), shortName: form.shortName?.trim() || name.trim(),
      nativeCurrency: { symbol: symbol.trim(), name: form.currencyName?.trim() || `${name.trim()} ${symbol.trim()}`, decimals },
      rpcUrls: [], blockExplorer: explorer.trim().replace(/\/+$/, ''), color: original?.color ?? colorForChainId(chainId),
      isTestnet, builtIn: !!original, userConfigured: true, rpcHost: host,
    };
    const removed = new Set(saved.removedDefaults);
    if (before?.builtIn) removed.add(before.key);
    removed.delete(made.key);
    save({ networks: [...saved.networks.filter((n) => n.key !== key), made], removedDefaults: [...removed],
      ...(saved.network === key && { network: made.key }) });
    return made.key;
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
      // No prompt: the mock's passkey always answers, and it is in the user's account.
      createWithPasskey: () => withPasskey(),
      restoreWithPasskey: () => withPasskey(),
      unlockWithPasskey: () =>
        run('unlock', 400, () => {
          mustExist();
          save({ status: 'unlocked' });
          return true;
        }),
      phraseSaved: () =>
        run('phrase-saved', 100, () => {
          mustExist();
          if (saved.passkey) save({ passkey: { ...saved.passkey, saved: true } });
        }),
      revealPhraseWithPasskey: () =>
        run('reveal', 400, () => {
          mustExist();
          return SAMPLE_PHRASE;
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
      lock,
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
    locker,
    session: { getState: session.getState, subscribe: session.subscribe },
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
    // The mock sends no request: the choice shows, and a mixnet "starts" for a moment, as the real worker does.
    // ponytail: in this page's memory only. Keep it in `saved` when a sample flow needs it after a reload.
    rpc: {
      getState: rpc.getState,
      subscribe: rpc.subscribe,
      setAutoEns: async (on) => {
        reread();
        save({ autoEns: on });
      },
      setMode: async (mode) => {
        rpc.set({ ...rpc.getState(), mode, worker: mode === 'direct' ? 'off' : 'booting', error: null });
        if (mode !== 'direct') void sleep(1200).then(() => rpc.getState().mode === mode && rpc.set({ ...rpc.getState(), mode, worker: 'ready', error: null }));
      },
    },
    // The settings' changes are small and at once. Each reads the storage first, as the vault's do.
    accounts: {
      getState: accounts.getState,
      subscribe: accounts.subscribe,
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
    // The SDK's checks and refusals, with a moment for the RPC's answer. The funds of a removed
    // network stay in the stored sample, as on a chain: the network's add shows them again.
    networks: {
      getState: networks.getState,
      subscribe: networks.subscribe,
      directory: fetchDirectory,
      supportsScan: async (url) => !url.startsWith('https://no-logs.example/'),
      add: (form) => saveNetwork(form),
      update: (key, form) => saveNetwork(form, key),
      restore: async (key) => {
        reread();
        if (!NETWORKS.some((n) => n.key === key)) throw new Error('That network has no default settings.');
        save({ networks: saved.networks.filter((n) => n.key !== key), removedDefaults: saved.removedDefaults?.filter((k) => k !== key) });
      },
      remove: async (key) => {
        await sleep(300);
        reread();
        const n = configured().find((x) => x.key === key);
        if (!n) throw new Error('That network is not in the list.');
        save({ networks: saved.networks.filter((x) => x.key !== key),
          ...(n.builtIn && { removedDefaults: [...(saved.removedDefaults ?? []), key] }),
          ...(saved.network === key && { network: ETHEREUM.key }) });
      },
      setShowTestnets: async (on) => {
        reread();
        save({ showTestnets: on });
      },
    },
    sites: {
      getState: sites.getState,
      subscribe: sites.subscribe,
      answer: async (id, approve) => {
        reread();
        const request = saved.requests.find((r) => r.id === id);
        if (!request) return;
        if (approve && (request.kind === 'transaction' || request.kind === 'calls')) {
          // The question goes at once; the network's answer comes a moment later. The site's own
          // address paid: no balance of the sample changes.
          save({ requests: saved.requests.filter((r) => r.id !== id) });
          siteSends.set({ sending: siteSends.getState().sending + 1 });
          await sleep(1000);
          reread();
          const value = request.kind === 'transaction' ? request.value : sumAmounts(request.calls.map((c) => c.value));
          const to = request.kind === 'transaction' ? request.to : null;
          const row: Activity = { id: `s${Date.now()}`, kind: 'site', side: 'public', site: { origin: request.origin, to, calls: request.kind === 'calls' }, token: null, amount: value, usd: null, network: request.network, address: request.address, at: Date.now(), hash: randomHash(), status: 'confirmed' };
          save({ activity: [row, ...saved.activity] });
          siteSends.set({ sending: siteSends.getState().sending - 1 });
          return;
        }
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
      // The sample network refuses nothing.
      dismiss: async () => {},
      disconnect: async (origin) => {
        reread();
        // The site keeps its address: it can have funds, and the site gets it again at its next connect.
        save({ sites: saved.sites.map((s) => (s.origin === origin ? { ...s, connected: false } : s)) });
      },
      icon: async (origin) => {
        reread();
        return saved.siteIcons?.[origin] ?? null;
      },
    },
    mock: {
      request: (kind) => {
        reread();
        const id = `r${Date.now()}-${randomHash().slice(2, 8)}`;
        const address = fakeAddress(SAMPLE_SITE);
        const known = saved.sites.some((s) => s.origin === SAMPLE_SITE);
        const base = { id, origin: SAMPLE_SITE, address, risk: null };
        const sends = sampleSends().find((x) => x.kind === kind);
        if (sends) {
          // The preview runs while the question waits, as the SDK's does.
          save({ requests: [...saved.requests, { ...base, kind: sends.kind, ...sends.request, preview: { status: 'pending' } } as SiteRequest] });
          setTimeout(() => {
            reread();
            if (saved.requests.some((r) => r.id === id)) save({ requests: saved.requests.map((r) => (r.id === id ? ({ ...r, preview: sends.done } as SiteRequest) : r)) });
          }, PREVIEW_MS * pace);
          return;
        }
        save({ requests: [...saved.requests, kind === 'connect' ? { ...base, kind, name: 'Example app', known } : { ...base, kind: 'sign', message: SAMPLE_MESSAGE, typed: null }] });
      },
      reset: () => {
        reread();
        const { holdings, activity: samples, sites: first, requests, nfts: firstNfts, hiddenNfts } = sample();
        typed.clear();
        save({ holdings, activity: samples, sites: first, requests, nfts: firstNfts, hiddenNfts });
      },
    },
    portfolio: {
      ...portfolio,
      refresh: async () => {},
      // The SDK's refusals, with a moment for the read on the chain.
      addToken: async (key, input) => {
        const n = allNetworks().find((x) => x.key === key);
        if (!n) throw new Error('That network is not in the list.');
        if (!/^0x[0-9a-f]{40}$/i.test(input.trim())) throw new Error('That is not a valid token address.');
        const address = input.trim().toLowerCase();
        if (allTokens().some((t) => t.network === key && t.address === address)) throw new Error('That token is already in the list.');
        await sleep(1500);
        if (address.endsWith('dead')) throw new Error(`That address is not an ERC-20 token on ${n.shortName}.`);
        reread();
        const token: TokenInfo = { network: key, address, ...MOCK_READ, builtIn: false, price: null };
        const owner = saved.accounts[0]!.address;
        save({ tokens: [...saved.tokens, token], holdings: [...saved.holdings.filter((h) => !(h.network === key && h.token === address)), { network: key, token: address, owner, amount: MOCK_ADDED_AMOUNT }] });
        return withListing(n.chainId, token);
      },
      setDecimals: async (key, address, decimals) => {
        await sleep(300);
        reread();
        const current = tokenOf(key, address);
        const holdings = saved.holdings.map((h) => h.network === key && h.token === address
          ? { ...h, amount: fromUnits(toUnits(h.amount, current.decimals)!, decimals) } : h);
        save({ holdings, units: { ...saved.units, [`${key}:${address}`]: decimals } });
      },
      removeToken: async (key, address) => {
        await sleep(300);
        reread();
        if (!saved.tokens.some((t) => t.network === key && t.address === address)) throw new Error('Only a token that you added can be removed.');
        // As the SDK: its public amounts go from the cache. A private balance that holds it brings it back.
        save({ tokens: saved.tokens.filter((t) => !(t.network === key && t.address === address)), holdings: saved.holdings.filter((h) => !(h.network === key && h.token === address && h.owner !== PRIVATE)) });
      },
    },
    // The SDK's refusals, with a moment for the read on the chain. The images are the mock's own `data:` URLs.
    nfts: {
      getState: nfts.getState,
      subscribe: nfts.subscribe,
      add: async (key, input, idInput) => {
        const n = allNetworks().find((x) => x.key === key);
        if (!n) throw new Error('That network is not in the list.');
        if (!/^0x[0-9a-f]{40}$/i.test(input.trim())) throw new Error('That is not a valid contract address.');
        if (!/^\d+$/.test(idInput.trim())) throw new Error('The token ID must be a whole number.');
        const contract = input.trim().toLowerCase();
        const tokenId = BigInt(idInput.trim()).toString();
        await sleep(1500);
        if (contract.endsWith('dead')) throw new Error(`That address is not an ERC-721 or ERC-1155 contract on ${n.shortName}.`);
        if (contract.endsWith('beef')) throw new Error("None of the wallet's addresses holds that NFT.");
        reread();
        const id = { network: key, contract, tokenId };
        const had = saved.nfts.filter((x) => nftKey(x) === nftKey(id));
        const added: Nft[] = had.length ? had : [{ ...id, standard: 'erc721', owner: saved.accounts[0]!.address, count: '1', name: `${MOCK_NFT_COLLECTION} #${tokenId}`, collection: MOCK_NFT_COLLECTION, image: true, metadata: true }];
        save({ nfts: [...saved.nfts.filter((x) => nftKey(x) !== nftKey(id)), ...added], hiddenNfts: saved.hiddenNfts.filter((k) => k !== nftKey(id)) });
        return added;
      },
      hide: async (id) => {
        await sleep(300);
        reread();
        save({ nfts: saved.nfts.filter((x) => nftKey(x) !== nftKey(id)), hiddenNfts: [...new Set([...saved.hiddenNfts, nftKey(id)])] });
      },
      refresh: async () => {},
      image: async (id) => {
        await sleep(200);
        const x = saved.nfts.find((y) => nftKey(y) === nftKey(id));
        return x?.image ? (IMAGES[nftKey(id)] ?? ADDED_IMAGE) : null;
      },
    },
    activity,
    transfers: {
      getState: transfers.getState,
      subscribe: transfers.subscribe,
      // The checks of a real review, with a fixed fee. A payment to `FAILING_ADDRESS` passes them,
      // and fails on its way to the network. A make private of a token is one transaction here: the
      // approve before it is the real wallet's, and its check proves it.
      reverse: async (address) => {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new Error('Offline');
        return address.toLowerCase() === fakeAddress('mira.eth').toLowerCase() ? 'mira.eth' : null;
      },
      estimateSwap: async (draft) => {
        await sleep(800);
        reread();
        return previewSwap(draft, placed(draft)).swap;
      },
      review: async (draft) => {
        await sleep(300);
        reread();
        const { network, address, owner } = placed(draft);
        // An NFT: from the account that holds it, which pays the fee; never to a private address.
        if (draft.kind === 'nft') {
          if (!saved.accounts.some((a) => a.address === address)) throw new NotYet(SITE_NFT);
          if (draft.to.trim().startsWith('0zk')) throw new Error(PRIVATE_NFT);
          const held = saved.nfts.find((x) => x.network === network && x.contract === draft.contract && x.tokenId === draft.tokenId && x.owner === address);
          if (!held) throw new Error('That address does not hold that NFT.');
          if (!/^\d+$/.test(draft.amount) || BigInt(draft.amount) === 0n) throw new Error('Enter a whole number, more than zero.');
          if (BigInt(draft.amount) > BigInt(held.count)) throw new Error(`The address holds ${held.count} of it.`);
          const id = `r${Date.now()}-${randomHash().slice(2, 8)}`;
          reviews.set(id, { ...draft, network, address, railgunFee: 0n });
          return { id, kind: 'nft', to: /\.eth$/i.test(draft.to) ? fakeAddress(draft.to) : draft.to, from: address, amount: draft.amount, fee: MOCK_FEE, railgunFee: null, left: 1 };
        }
        // A swap of any two tokens with a price. Its quote is the mock's prices, less the pool's part.
        if (draft.kind === 'swap') {
          const { amount, fee, swap } = previewSwap(draft, { network, owner });
          const id = `r${Date.now()}-${randomHash().slice(2, 8)}`;
          reviews.set(id, { ...draft, amount, network, address, railgunFee: 0n });
          return {
            id,
            kind: 'swap',
            to: draft.side === 'private' ? RAILGUN : ROUTER,
            from: draft.side === 'public' ? address : null,
            amount,
            fee,
            railgunFee: null,
            left: 1,
            swap,
          };
        }
        const info = tokenOf(network, draft.token);
        const from: Side = draft.kind === 'send' ? draft.from : draft.to === 'private' ? 'public' : 'private';
        const fee = from === 'public' ? MOCK_FEE : null;
        let units = unitsOf(info, draft.amount);
        // "Max" of the native currency from a public address: its fee comes out of the same balance.
        if (draft.max && fee !== null && draft.token === null) units -= toUnits(fee, info.decimals)!;
        if (units <= 0n) throw new Error(`There is not enough ${info.symbol} to pay the network fee.`);
        moved(network, [{ token: draft.token, owner: owner(from), by: -units }]);
        const amount = fromUnits(units, info.decimals);
        // ponytail: the mock takes RAILGUN's fee on the way in only; the real wallet's check proves the fee on the way out.
        const railgunFee = draft.kind === 'move' && draft.to === 'private' ? (units * MOCK_RAILGUN_BPS) / 10_000n : 0n;
        const toPrivate = draft.kind === 'send' && draft.to.startsWith('0zk');
        const id = `r${Date.now()}-${randomHash().slice(2, 8)}`;
        reviews.set(id, { ...draft, amount, network, address, railgunFee });
        const review: Review =
          draft.kind === 'send'
            ? // A name stands for an address: the mock's is made from the name.
              {
                id,
                // A payment from the private balance: a private send to a 0zk address, else a make public to the receiver.
                kind: from === 'public' ? 'send' : toPrivate ? 'transfer' : 'unshield',
                to: /\.eth$/i.test(draft.to) ? fakeAddress(draft.to) : draft.to,
                from: from === 'public' ? address : null,
                amount,
                fee,
                railgunFee: null,
                left: 1,
              }
            : {
                id,
                kind: draft.to === 'private' ? 'shield' : 'unshield',
                to: RAILGUN,
                from: from === 'public' ? address : null,
                amount,
                fee,
                railgunFee: railgunFee ? fromUnits(railgunFee, info.decimals) : null,
                left: 1,
              };
        return review;
      },
      // Each activity has the wallet's public address only when a side of the transaction is public.
      send: async (id) => {
        const draft = reviews.get(id);
        const { phase } = transfers.getState();
        if (!draft) throw new Error('This review is not valid any more. Check it again.');
        if (phase === 'proving' || phase === 'sending') throw new Error('Another transaction is on its way. Wait until it is over.');
        reviews.delete(id);
        if (draft.kind === 'nft') {
          const { railgunFee: _, ...nft } = draft;
          void perform(false, nft, ({ network, address }) => {
            if (nft.to.toLowerCase() === FAILING_ADDRESS) throw new Error('The network refused the transaction.');
            const left = (x: Nft): Nft[] => {
              if (x.network !== network || x.contract !== nft.contract || x.tokenId !== nft.tokenId || x.owner !== address) return [x];
              const count = BigInt(x.count) - BigInt(nft.amount);
              return count > 0n ? [{ ...x, count: count.toString() }] : [];
            };
            // The holdings do not change: an NFT is not one. The list loses what left.
            saved = { ...saved, nfts: saved.nfts.flatMap(left) };
            return {
              holdings: saved.holdings,
              activity: { kind: 'nft', side: 'public', counterparty: nft.to, nft: { contract: nft.contract, tokenId: nft.tokenId, name: nft.name }, token: null, amount: nft.amount, usd: null, network, address },
            };
          });
          return;
        }
        if (draft.kind === 'swap') {
          const { railgunFee: _, ...swap } = draft;
          void perform(draft.side === 'private', swap, ({ network, address, owner }) => {
            const { units, toAmount } = quote(draft);
            const info = tokenOf(network, draft.from);
            const paid = unitsOf(info, draft.amount);
            return {
              holdings: moved(network, [
                { token: draft.from, owner: owner(draft.side), by: -paid },
                { token: draft.to, owner: owner(draft.side), by: units },
              ]),
              activity: { kind: 'swap', side: draft.side, token: draft.from, amount: fromUnits(paid, info.decimals), toToken: draft.to, toAmount, usd: usdOf(info, draft.amount), network, ...(draft.side === 'public' && { address }) },
            };
          });
          return;
        }
        if (draft.kind === 'move') {
          const { railgunFee, ...move } = draft;
          // Only the way out of the private balance needs a proof.
          void perform(draft.to === 'public', move, ({ network, address, owner }) => {
            const { to, token, amount } = draft;
            const info = tokenOf(network, token);
            const units = unitsOf(info, amount);
            const from: Side = to === 'private' ? 'public' : 'private';
            return {
              holdings: moved(network, [
                { token, owner: owner(from), by: -units },
                // RAILGUN's fee does not arrive.
                { token, owner: owner(to), by: units - railgunFee },
              ]),
              activity: { kind: to === 'private' ? 'shield' : 'unshield', side: from, token, amount: fromUnits(units, info.decimals), usd: usdOf(info, amount), network, address },
            };
          });
          return;
        }
        const { railgunFee: _, ...payment } = draft;
        void perform(draft.from === 'private', payment, ({ network, address, owner }) => {
          const { from, to, token, amount } = draft;
          if (to.toLowerCase() === FAILING_ADDRESS) throw new Error('The network refused the transaction.');
          const info = tokenOf(network, token);
          const units = unitsOf(info, amount);
          const own = ownerOf(to);
          return {
            holdings: moved(network, [{ token, owner: owner(from), by: -units }, ...(own ? [{ token, owner: own, by: units }] : [])]),
            activity: { kind: 'send', side: from, counterparty: to, token, amount: fromUnits(units, info.decimals), usd: usdOf(info, amount), network, ...(from === 'public' && { address }) },
          };
        });
      },
      clear: () => {
        const { phase } = transfers.getState();
        if (phase === 'done' || phase === 'failed') transfers.set(IDLE);
      },
    },
  };
};
