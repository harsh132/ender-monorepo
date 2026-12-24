import { createAccounts } from './accounts';
import { createArrivals } from './arrivals';
import { createBalances } from './balances';
import { createBatch } from './batch';
import { createBrowser } from './browser';
import { createIcons } from './icons';
import { createNetworks } from './networks';
import { createNftDiscovery, createNfts } from './nfts';
import { createPrices, type PriceSource } from './prices';
import { createPay } from './pay';
import type { DeleteSql, Engine, OpenSql, PasswordGate, SecretStore, WalletPasskey } from './ports';
import { createPrivateHistory } from './private-history';
import { createPublicBalances } from './public-balances';
import { createPublicSwap } from './public-swap';
import { createRefunds } from './refunds';
import { createSend } from './send';
import { createSession, type AppService, type WalletService } from './session';
import { createShield } from './shield';
import { createSiteRequests } from './site-requests';
import { createSites } from './sites';
import { createSpend, type SponsorOptions } from './spend';
import type { SwapRouter } from './swap-router';
import { createTokenDiscovery } from './token-discovery';
import { createTokens } from './tokens';
import { createTransport, type HttpFetch } from './transport';
import { createVault } from './vault';
import { createWalletConnect, type WalletConnectOptions } from './walletconnect';
import { createWalletName } from './wallet-name';

/**
 * Every service of the SDK, wired to each other in one place, from the host's ports: the engine
 * document's channel, the secure store and the password gate, and SQL. Each host (the extension's
 * offscreen document, the phone's realm) calls it once; what differs between the platforms is in the
 * ports, not in the wiring. The session opens and closes the wallet's services at each unlock and
 * lock; the app database's services (`app`) open with the session when `appKey` is given (a host
 * with no secure store that opens before an unlock: the extension), else the host opens them itself
 * at start (`openApp`; the phone, with a key from its keystore).
 */

export type WalletOptions = {
  /** Let an active transfer finish before replacing a private scan provider. */
  beforeScanRestart?: () => Promise<void>;
  /** The engine document's client (`createEngineChannel(...).engine`). */
  engine: Engine;
  secrets: SecretStore;
  /** Quick unlock (biometrics, a passkey); none: the password only. */
  gate?: PasswordGate;
  /** Wallets that a passkey alone makes and opens; none: a phrase and a password only. */
  passkey?: WalletPasskey;
  openSql: OpenSql;
  deleteSql: DeleteSql;
  /** The app database's key from the phrase (`appDbKeyFromPhrase`): the session opens it at each unlock. None: the host opens it (`openApp`). */
  appKey?: (phrase: string) => string;
  /** Keyed RPCs from the build, by network key: first for their network. */
  rpcOverrides?: Record<string, string[]>;
  /** The testnets show at first (a test host); the user's setting then holds. */
  showTestnets?: boolean;
  /** Canon's sponsor for a private spend's gas; none: an address or a RAILGUN broadcaster pays it. */
  sponsor?: SponsorOptions;
  /** The swap services (`@ender/swap`), over the wallet's own transport; none: only Uniswap's pools of the native currency and USDC. */
  swaps?: (fetch: HttpFetch) => SwapRouter;
  /** WalletConnect, with the host's project ID, what sites see, its store and its log; none: no WalletConnect. */
  walletConnect?: Pick<WalletConnectOptions, 'projectId' | 'metadata' | 'log'>;
  /** The engine's log lines. */
  engineLog?: (level: 'log' | 'error', message: string) => void;
  /** Where NFTs' `ipfs://` metadata and images are read (a URL that ends in `/ipfs/`); none: ipfs.io. */
  ipfsGateway?: string;
  /** Where the US dollar prices come from; none: `fixedPrices`. `refreshMs`: ask again after this time; none: no periodic refresh. */
  prices?: { source?: PriceSource; refreshMs?: number };
};

export const createWallet = (o: WalletOptions) => {
  const { engine } = o;
  const vault = createVault({ secrets: o.secrets, gate: o.gate, passkey: o.passkey });
  // Before any service reads: every ethers request of this realm goes through it.
  const transport = createTransport({ engine });
  const accounts = createAccounts();
  const sites = createSites();
  const networks = createNetworks({ rpcOverrides: o.rpcOverrides, showTestnets: o.showTestnets });
  const tokens = createTokens({ networks });
  const balances = createBalances({ engine, networks, tokens, log: o.engineLog, unlockPhrase: () => vault.phrase(), beforeRestart: o.beforeScanRestart });
  const privateHistory = createPrivateHistory({ engine, balances, tokens, networks });
  const publicBalances = createPublicBalances({ networks, accounts, tokens, rpc: transport });
  const tokenDiscovery = createTokenDiscovery({ networks, accounts, tokens });
  const send = createSend({ networks, accounts, tokens });
  const batch = createBatch({ networks, accounts });
  // Through the transport: a swap service learns the trade, not the device's IP.
  const swaps = o.swaps?.(transport.fetch);
  const siteRequests = createSiteRequests({ sites, networks, send });
  // Sites' icons through the transport (Nox): what a request shows of the site.
  const icons = createIcons({ transport });
  // NFTs: their metadata and images through the transport too (always Nox), and larger images than icons.
  const nfts = createNfts({ networks, accounts, send, transport, ipfsGateway: o.ipfsGateway });
  const nftDiscovery = createNftDiscovery({ networks, accounts, nfts });
  const nftImages = createIcons({ transport, maxBytes: 2_000_000 });
  const walletConnect = o.walletConnect ? createWalletConnect({ ...o.walletConnect, sites, siteRequests, networks }) : null;
  const shield = createShield({ engine, networks, tokens, accounts, balances });
  const publicSwap = createPublicSwap({ networks, tokens, accounts, send, batch, swaps, shield });
  // The sponsor through the transport too: it sees the calldata, which goes on chain anyway, not the device's IP.
  const spend = createSpend({ engine, networks, tokens, accounts, balances, send, sponsor: o.sponsor, swaps, fetch: transport.fetch });
  const refunds = createRefunds({ engine, networks, tokens, balances, send });
  if (swaps) createArrivals({ send, swaps, refunded: () => void refunds.check().catch(() => {}) });
  // The one way to pay, move and swap, for the screens: it chooses among the services above.
  const pay = createPay({ engine, networks, tokens, accounts, balances, send, shield, spend, publicSwap, sponsor: o.sponsor, swaps });
  // A price provider's requests through the transport too (Nox): it must not learn the device's IP.
  const prices = createPrices({ networks, fetch: transport.fetch, source: o.prices?.source, refreshMs: o.prices?.refreshMs });
  const browser = createBrowser();
  const walletName = createWalletName();
  const app: AppService[] = [networks, transport, walletName];
  const services: WalletService[] = [accounts, sites, balances, privateHistory, tokens, tokenDiscovery, publicBalances, send, spend, refunds, siteRequests, icons, nfts, nftDiscovery, nftImages, prices, browser, ...(walletConnect ? [walletConnect] : [])];
  const session = createSession({ vault, openSql: o.openSql, deleteSql: o.deleteSql, services, app: o.appKey ? { key: o.appKey, services: app } : undefined });
  return {
    vault,
    session,
    transport,
    accounts,
    sites,
    networks,
    tokens,
    balances,
    privateHistory,
    publicBalances,
    tokenDiscovery,
    send,
    batch,
    publicSwap,
    siteRequests,
    icons,
    nfts,
    nftDiscovery,
    nftImages,
    walletConnect,
    shield,
    spend,
    refunds,
    pay,
    prices,
    browser,
    walletName,
    /** The app database's services, for a host that opens it itself (no `appKey`): open each with it, at start. */
    app,
  };
};

export type Wallet = ReturnType<typeof createWallet>;
