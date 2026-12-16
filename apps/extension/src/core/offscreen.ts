/**
 * The core: the SDK, in the offscreen document, with the engine host in a frame of it. It stays open
 * when the side panel closes, so a scan and the state continue. The pages reach it only through the
 * link (`../link.ts`) and the registry at the end of this file.
 *
 * The web build runs this file in the wallet's own page (`../web.tsx`): the same core, with no
 * Chrome API. Its files are next to the page, as the extension's are next to this document.
 */
import { fromUnits } from '@ender/design';
import { RAILGUN_NETWORKS, RAILGUN_WRAPPED, SendError, appDbKeyFromPhrase, createEngineChannel, createWallet, providerFor, resolveName, type NetworkDraft, type NetworkInfo, type Nft, type NftSendDraft, type NftsState, type PasswordGate, type SecretStore, type SendDraft, type IconsService, type SendPreview, type ShieldDraft, type SitesState, type SpendDraft, type Store } from '@ender/sdk';
import { createWebSqlite } from '@ender/web-sqlite';
import { scrypt, scryptSync } from 'ethers';

import { ask, expose, serve, type Port } from '../link';
import type { PageNfts } from '../wallet/adapt';
import type { RpcMode, RpcState } from '../wallet/index';
import { nftImageSrc } from '../wallet/nfts';
import { createLocker } from './lock';
import { draftError, hideQuestions, hostOf, keyHider, serveSites, words } from './site';
import { IDLE, candidatesOf, clearable, maxCall, maxPreview, maxSpend, outcomeOf, payerOf, recordOf, reviewOf, richest, roomFor, runningOf, type Kept, type Running, type SwapAsk } from './payment';

/**
 * ethers' async scrypt pauses on a timer every few milliseconds to report progress, and Chrome
 * slows timers in hidden documents such as this one: the vault's scrypt (N = 2^17) took about
 * 30 s here. The sync version does the same work with no pauses, in about a second, and blocks this
 * document for that time, only at create and unlock. The web build's page is the one that the user
 * sees: its timers run, and the async version does not stop the screen.
 */
if (!__WEB__) scrypt.register(async (passwd, salt, N, r, p, dkLen, progress) => {
  progress?.(0);
  const key = scryptSync(passwd, salt, N, r, p, dkLen);
  progress?.(1);
  return key;
});

// The SDK's encrypted SQLite worker, with the pool `ender`. The engine frame has its own worker and
// pool: a pool VFS holds every file of its folder.
const { openSql, deleteSql } = createWebSqlite(
  new Worker(new URL('/sql-worker.js', location.href), { type: 'module' }),
  new URL('/mc-wa-sqlite.wasm', location.href).href,
);

/**
 * The engine host runs in a frame, as in the mobile WebView, so that a lock can replace its whole
 * document: the RAILGUN wallet's keys and decrypted notes leave memory with it. RAILGUN cannot start
 * again in one document. Each document gets a new frame element and its own listener: a reload of
 * one element keeps its window, and the old document's late messages would pass the checks.
 */
let frame: HTMLIFrameElement | null = null;
let unlisten = (): void => {};
const loadEngine = (doc: number): void => {
  unlisten();
  frame?.remove();
  const own = document.createElement('iframe');
  own.src = new URL('/engine.html', location.href).href;
  // The web build's page shows the wallet: the frame is not seen.
  own.hidden = true;
  // The offscreen page has no body element.
  document.documentElement.append(own);
  const listener = (e: MessageEvent): void => {
    if (e.source === own.contentWindow && e.origin === location.origin && typeof e.data === 'string') channel.receive(e.data, doc);
  };
  window.addEventListener('message', listener);
  unlisten = () => window.removeEventListener('message', listener);
  frame = own;
};
const channel = createEngineChannel((json) => frame?.contentWindow?.postMessage(json, location.origin), loadEngine);
loadEngine(0);

/**
 * The vault's store in the extension: this document's local storage (the offscreen reason
 * LOCAL_STORAGE). The keystore is scrypt-protected ciphertext.
 */
const secrets: SecretStore = {
  get: async (key) => localStorage.getItem(key),
  set: async (key, value) => localStorage.setItem(key, value),
  delete: async (key) => localStorage.removeItem(key),
};

/**
 * Quick unlock in the extension: a passkey. Its PRF output, which the authenticator gives only after
 * the user's touch or PIN, is an AES-GCM key that seals the password. A hidden document cannot show
 * the passkey prompt, so the gate asks the page whose action runs (`../wallet/passkey.ts`), and
 * waits for its answer. The prompt is then inside the vault's operation, as on mobile: a lock during
 * it wins.
 */
const SEALED_KEY = 'wallet.passkey.v1';
type Sealed = { id: string; iv: string; data: string };
/** The core asks the page for a passkey prompt. */
export type PasskeyAsk = { ask: 'create' } | { ask: 'get'; id: string };
/** The credential and its PRF output (base64), or null when the user closed the prompt. */
export type PasskeyResult = { id: string; key: string } | null;

const b64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));
const unb64 = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const aes = (key: string): Promise<CryptoKey> => crypto.subtle.importKey('raw', unb64(key), 'AES-GCM', false, ['encrypt', 'decrypt']);
/** The sealed record, or null when there is none or it is damaged: then the vault turns quick unlock off. */
const sealed = (): Sealed | null => {
  try {
    const s = JSON.parse(localStorage.getItem(SEALED_KEY) ?? 'null') as Partial<Sealed> | null;
    return typeof s?.id === 'string' && typeof s.iv === 'string' && typeof s.data === 'string' ? (s as Sealed) : null;
  } catch {
    return null;
  }
};

/** The page whose quick-unlock action runs. One at a time. */
let asker: Port | null = null;
const askPage = (question: PasskeyAsk): Promise<PasskeyResult> => {
  if (!asker) return Promise.reject(new Error('No page to ask.'));
  return ask<NonNullable<PasskeyResult>>(asker, question);
};
const fromPage = <T>(page: Port, action: () => Promise<T>): Promise<T> => {
  if (asker) return Promise.reject(new Error('A passkey action is running.'));
  asker = page;
  return action().finally(() => (asker = null));
};

const gate: PasswordGate = {
  set: async (password) => {
    const made = await askPage({ ask: 'create' });
    if (!made) return false;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aes(made.key), new TextEncoder().encode(password));
    localStorage.setItem(SEALED_KEY, JSON.stringify({ id: made.id, iv: b64(iv), data: b64(new Uint8Array(data)) } satisfies Sealed));
    return true;
  },
  get: async () => {
    const s = sealed();
    if (!s) throw new Error('No sealed password.');
    const got = await askPage({ ask: 'get', id: s.id });
    if (!got) return null;
    // A wrong key fails the AES-GCM tag check; the vault then turns quick unlock off.
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(s.iv) }, await aes(got.key), unb64(s.data));
    return new TextDecoder().decode(plain);
  },
  delete: async () => localStorage.removeItem(SEALED_KEY),
};

/**
 * Keyed RPCs from the build (`.env`), by network key. A network with none uses its free RPCs. The
 * RAILGUN scan asks for 500 blocks in one `eth_getLogs`: when a free RPC refuses that, the scan fails.
 */
const keyed: Record<string, string> = {
  ethereum: process.env.ETHEREUM_RPC ?? '',
  arbitrum: process.env.ARBITRUM_RPC ?? '',
  polygon: process.env.POLYGON_RPC ?? '',
  sepolia: process.env.SEPOLIA_RPC ?? '',
};
const rpcOverrides = Object.fromEntries(Object.entries(keyed).filter(([, url]) => url).map(([key, url]) => [key, [url]]));

/**
 * Ender's sponsor, from the build (`SPONSOR_URL` and `SPONSOR_CHAINS`): it pays the network fee of a
 * private spend on the networks that it serves. None: an account pays it. A check builds with a local
 * stand-in, or with none.
 */
const SPONSOR = process.env.SPONSOR_URL ? { url: process.env.SPONSOR_URL, chainIds: (process.env.SPONSOR_CHAINS ?? '').split(',').filter(Boolean).map(Number) } : undefined;

// Every service, wired by the SDK. The extension has no secure store that opens before an unlock, so
// the session opens the app database (the network list, the wallet's name) at each unlock too.
const wallet = createWallet({
  engine: channel.engine,
  secrets,
  gate,
  openSql,
  deleteSql,
  appKey: appDbKeyFromPhrase,
  rpcOverrides,
  // The test networks (Sepolia) show only after "Enable test networks" in the settings (the SDK keeps it for each wallet).
  sponsor: SPONSOR,
  engineLog: (level, text) => (level === 'error' ? console.error : console.log)('[engine]', text.slice(0, 400)),
});
const { vault, session, walletName, accounts, networks, tokens, prices, publicBalances, balances, privateHistory, sites, siteRequests, send, shield, spend, publicSwap, nfts, nftImages, icons, transport } = wallet;
/** The vault's first load. The web page waits for it, and shows that the wallet did not start when it fails. */
export const started = vault.load();
started.catch(() => {});

/**
 * The address book starts empty, and the vault's own address (index 0) is the one that the public
 * flows use. The first unlock writes it as "Account 1", so that the lists show it and the user can
 * rename it.
 */
let adding = false;
accounts.subscribe(() => {
  const s = accounts.getState();
  if (s.phase !== 'ready' || s.accounts.length || adding) return;
  adding = true;
  accounts
    .create({ label: '' })
    .catch((e: unknown) => console.error('The first address was not written:', e))
    .finally(() => (adding = false));
});

/** A store with each state changed for the pages. */
const view = <S, T>(store: Store<S>, change: (state: S) => T): Store<T> => ({ getState: () => change(store.getState()), subscribe: store.subscribe });

/**
 * The keyed RPCs are build secrets, and the RPC of a network that the user added can have a key too:
 * no state that goes to a page names one. The networks go without their RPCs, and an error, which can
 * quote the URL that failed, names only its host. The user's URLs stay in this set after a remove,
 * until the core closes: a late error can still quote one.
 */
const userUrls = new Set<string>();
networks.subscribe(() => {
  for (const n of networks.getState().networks) if (!n.builtIn) for (const url of n.rpcUrls) userUrls.add(url);
});
const buildKeys = Object.values(keyed).filter(Boolean);
const hideKeyed = (text: string): string => keyHider([...buildKeys, ...userUrls])(text);
const hideKeys = (text: string | null): string | null => (text === null ? null : hideKeyed(text));

/**
 * Where the RPC requests go, for the pages: the user's choice, and how the worker of the chosen
 * mixnet is. Not the SDK's counts of requests: they change at each request, and no page shows them.
 * A page hears only of a change of what it gets. An error can quote a URL.
 */
const RPC_MODES: readonly RpcMode[] = ['nox', 'nym', 'direct'];
const rpcOf = (): RpcState => {
  const s = transport.getState();
  return { mode: s.mode, worker: s.nox, error: hideKeys(s.error) };
};
let rpcShown = rpcOf();
const rpcListeners = new Set<() => void>();
transport.subscribe(() => {
  const next = rpcOf();
  if (next.mode === rpcShown.mode && next.worker === rpcShown.worker && next.error === rpcShown.error) return;
  rpcShown = next;
  for (const l of rpcListeners) l();
});
const rpcForPage: Store<RpcState> = {
  getState: () => rpcShown,
  subscribe: (l) => {
    rpcListeners.add(l);
    return () => rpcListeners.delete(l);
  },
};

/** The provider requests of the pages of the web, and the questions that wait for the user (`./site.ts`). */
const siteQuestions = serveSites({ siteRequests, sites, vault, networks, hideKeys: hideKeyed });

/**
 * The user's yes to a site's question. The site gets its answer from the SDK; the page that said yes
 * gets the same error. A transaction that was not sent also waits in the questions (`failed`), for each page.
 */
const approveSite = async (id: string): Promise<void> => {
  const error = await siteQuestions.approve(id);
  if (error) throw new Error(hideKeyed(words(error.message)));
};

/** The errors of the payment's actions: an RPC's error can quote its URL. */
const hidden = <T>(p: Promise<T>): Promise<T> => p.catch((e: unknown) => Promise.reject(new Error(hideKeys(e instanceof Error ? e.message : String(e)) ?? '')));

/**
 * The previews of public transactions, by a random ID. A page gets what its review shows and the ID,
 * and confirms by the ID: the core sends only its own previews, never an object that a page gives.
 * One use each. A lock forgets them: a preview is for the keys of one unlock.
 */
const previews = new Map<string, Kept>();

/**
 * The transaction that runs, or the last one. It is the core's: a page can close while it runs (a
 * make private of a token is two transactions), and each page, also one that opens later, shows it.
 * The result stays until a page clears it. A lock ends it: the next unlock can be of another wallet,
 * and the record of what was sent is in the activity.
 */
let running: Running = IDLE;
const runningListeners = new Set<() => void>();
const runningStore: Store<Running> = {
  getState: () => running,
  subscribe: (l) => {
    runningListeners.add(l);
    return () => runningListeners.delete(l);
  },
};
const setRunning = (next: Running): void => {
  running = next;
  for (const l of runningListeners) l();
};
send.subscribe(() => {
  if (send.getState().phase !== 'locked') return;
  previews.clear();
  if (running !== IDLE) setRunning(IDLE);
});

const locker = createLocker({ own: runningStore, sites: siteRequests, vault });

/** A network as a page gets it: no RPC URL, and for a network that the user added, the host that it reads from. */
const forPage = (n: NetworkInfo) => ({ ...n, rpcUrls: [], scanRpcUrls: undefined, rpcHost: n.builtIn ? null : hostOf(n.rpcUrls[0] ?? '') });

/** The networks list, with its RPCs: only the core reads it. */
const networkOf = (key: string) => {
  const n = networks.getState().networks.find((x) => x.key === key);
  if (!n) throw new Error('That network is not in the list.');
  return n;
};

/** Keeps a preview for its confirmation, and gives its review. `amount`: of the move or the swap that an approve is for. `backFee`: as `reviewOf`. */
const keep = (p: SendPreview, amount: string, nativeDecimals: number, backFee: number | null = null) => {
  const id = crypto.randomUUID();
  previews.set(id, { preview: p, amount });
  return reviewOf(id, p, nativeDecimals, backFee);
};

/** The balance of the native currency at an address, as the network has it now. */
const balanceAt = async (n: ReturnType<typeof networkOf>, address: string): Promise<bigint> => {
  const provider = providerFor(n);
  try {
    return await provider.getBalance(address);
  } finally {
    provider.destroy();
  }
};

/** A public payment's preview. "Max" of the native currency leaves the most fee at the address (`maxPreview`). */
const previewPayment = async (draft: SendDraft, max: boolean) => {
  const n = networkOf(draft.network);
  let p: SendPreview;
  if (max && draft.token === null) {
    // The gas and the fees, with the smallest amount; then the balance as the network has it now.
    const first = await send.preview({ ...draft, amount: fromUnits(1n, n.nativeCurrency.decimals) });
    p = maxPreview(first, await balanceAt(n, first.fromAddress!));
  } else p = await send.preview(draft);
  return keep(p, fromUnits(BigInt(p.amount), p.decimals), n.nativeCurrency.decimals);
};

/**
 * The next transaction of a make private: for a token, an approve first (`shield.preview` gives
 * it). "Max" of the native currency leaves the most fee at the address (`maxCall`).
 */
const previewShield = async (draft: ShieldDraft, max: boolean) => {
  const n = networkOf(draft.network);
  const decimals = n.nativeCurrency.decimals;
  let p: SendPreview;
  if (max && draft.token === null) {
    // ponytail: a fee that rises between the two previews makes the second one fail with "not
    // enough"; the user checks again. A loop that tries again with the new fee if that is seen.
    const first = roomFor(await shield.preview({ ...draft, amount: fromUnits(1n, decimals) }));
    const balance = await balanceAt(n, first.fromAddress!);
    const amount = balance - BigInt(first.maxFee);
    if (amount <= 0n) throw new SendError(`There is not enough ${n.nativeCurrency.symbol} to pay the network fee.`, 'insufficient-funds');
    p = maxCall(first, await shield.preview({ ...draft, amount: fromUnits(amount, decimals) }), balance);
  } else p = await shield.preview(draft);
  // An approve's amount is its allowance: the move keeps the draft's amount.
  return keep(p, p.kind === 'shield' ? fromUnits(BigInt(p.amount), p.decimals) : draft.amount, decimals);
};

/** A spend of the private balance as a page asks for it: the core chooses who pays the network fee. */
export type SpendAsk = Omit<SpendDraft, 'from'>;

/** No one can pay the network fee of a spend: the form says it (the owner's rule, `payerOf`). */
const noPayer = (symbol: string): SendError =>
  new SendError(`Ender's sponsor does not pay the network fee on this network, and no account has enough ${symbol} to pay it. Add ${symbol} to an account.`, 'insufficient-funds');

/** The decimals of a token of a network (null: its native currency), from the token list. */
const decimalsOf = (n: ReturnType<typeof networkOf>, token: string | null): number => {
  const decimals = token ? tokens.getState().tokens.find((t) => t.chainId === n.chainId && t.address === token)?.decimals : n.nativeCurrency.decimals;
  if (decimals === undefined) throw new SendError('That token is not in the list of this network.', 'invalid');
  return decimals;
};

/** What the private balance can spend of a token (the wrapped token for the native currency), as the core has it now. */
const spendableOf = (n: ReturnType<typeof networkOf>, token: string | null): bigint => {
  const spent = token ?? RAILGUN_WRAPPED[n.key];
  return balances
    .getState()
    .balances.filter((b) => b.network === n.key && b.token === spent && b.bucket === 'Spendable')
    .reduce((sum, b) => sum + BigInt(b.raw), 0n);
};

/**
 * A preview of a spend of the private balance whose network fee an account pays, by `payerOf`'s
 * rule. One estimate (with a dummy proof) gives the most fee, as its gas does not depend on who pays:
 * the account with the most of the native currency gets the preview, and the rule's account then
 * takes its place.
 */
const withPayer = async (n: ReturnType<typeof networkOf>, receiver: string | null, preview: (from: number) => Promise<SendPreview>): Promise<SendPreview> => {
  const native = n.nativeCurrency;
  const book = candidatesOf(accounts.getState().accounts, receiver);
  const held = Object.fromEntries(await Promise.all(book.map(async (a) => [a.address.toLowerCase(), await balanceAt(n, a.address)] as const)));
  const first = richest(book, held);
  if (first === null) throw noPayer(native.symbol);
  let p: SendPreview;
  try {
    p = await preview(first);
  } catch (e) {
    // Not even the richest account can pay the most fee.
    if (e instanceof SendError && e.kind === 'insufficient-funds' && /address that pays the network fee/.test(e.message)) throw noPayer(native.symbol);
    throw e;
  }
  const payer = payerOf({ sponsored: false, receiver, accounts: book, native: held, fee: BigInt(p.maxFee) });
  const address = book.find((a) => a.index === payer)?.address;
  if (typeof payer !== 'number' || !address) throw noPayer(native.symbol);
  return { ...p, from: payer, fromAddress: address.toLowerCase() };
};

/**
 * A spend's preview: make public, or a payment from the private balance. Who pays the network fee
 * is `payerOf`'s rule (`withPayer`). "Max" is the core's own spendable balance (`maxSpend`), not the
 * page's.
 */
const previewSpend = async (ask: SpendAsk, max: boolean) => {
  const n = networkOf(ask.network);
  const token = ask.token?.toLowerCase() ?? null;
  const decimals = decimalsOf(n, token);
  const sponsored = !!SPONSOR?.chainIds.includes(n.chainId);
  const amount = max ? fromUnits(maxSpend(spendableOf(n, token), sponsored && ask.kind === 'unshield' && token === null), decimals) : ask.amount;
  const draft = { ...ask, token, amount };
  if (sponsored) return keep(await spend.preview({ ...draft, from: 'sponsor' }), amount, n.nativeCurrency.decimals);
  const receiver = ask.kind === 'unshield' ? ask.to.trim().toLowerCase() : null;
  return keep(await withPayer(n, receiver, (from) => spend.preview({ ...draft, from })), amount, n.nativeCurrency.decimals);
};

/**
 * A swap's preview: the next transaction of a public swap (for USDC, the approves first:
 * `publicSwap.preview` gives them), or a private swap, whose network fee `payerOf`'s rule pays, with
 * no receiver. "Max": of a public swap of the native currency, the balance less the most fee
 * (`maxCall`); of a private swap, the core's own spendable balance, and a sponsored swap of the
 * native currency keeps the 1 wei of its fee note (`maxSpend`).
 */
const previewSwap = async (ask: SwapAsk, max: boolean) => {
  const n = networkOf(ask.network);
  const native = n.nativeCurrency;
  const sell = ask.sell?.toLowerCase() ?? null;
  const decimals = decimalsOf(n, sell);
  if (ask.from !== undefined) {
    const draft = { network: n.key, from: ask.from, sell, amount: ask.amount };
    let p: SendPreview;
    if (max && sell === null) {
      const address = accounts.getState().accounts.find((a) => a.index === ask.from)?.address;
      if (!address) throw new SendError('That account is not in the address book.', 'invalid');
      const balance = await balanceAt(n, address);
      // Half the balance for the gas: a quote of one base unit can be 0, and the pool refuses it.
      const first = roomFor(await publicSwap.preview({ ...draft, amount: fromUnits(balance / 2n, decimals) }));
      const amount = balance - BigInt(first.maxFee);
      if (amount <= 0n) throw new SendError(`There is not enough ${native.symbol} to pay the network fee.`, 'insufficient-funds');
      p = maxCall(first, await publicSwap.preview({ ...draft, amount: fromUnits(amount, decimals) }), balance);
    } else p = await publicSwap.preview(draft);
    // An approve's amount is its allowance: the swap keeps the amount of the draft.
    return keep(p, p.kind === 'approve' ? ask.amount : fromUnits(BigInt(p.amount), p.decimals), native.decimals);
  }
  const sponsored = !!SPONSOR?.chainIds.includes(n.chainId);
  const amount = max ? fromUnits(maxSpend(spendableOf(n, sell), sponsored && sell === null), decimals) : ask.amount;
  const draft = { network: n.key, sell, amount };
  const p = sponsored ? await spend.previewSwap({ ...draft, from: 'sponsor' }) : await withPayer(n, null, (from) => spend.previewSwap({ ...draft, from }));
  // RAILGUN's fee on what comes back: the SDK's preview has the fee on the way out only. The preview
  // loaded the network in the engine.
  const fees = await channel.engine.send<{ shield: number; unshield: number }>({ type: 'railgunFees', networkName: RAILGUN_NETWORKS[n.key]! });
  return keep(p, amount, native.decimals, fees.shield);
};

/**
 * The send of an NFT from the account that holds it: the SDK's preview, kept as a payment's is. The
 * page gives the HD index of the account, as for a payment; the core signs only what it kept.
 */
const previewNft = async (draft: NftSendDraft) => keep(await nfts.preview(draft), String(draft.amount ?? '1'), networkOf(draft.network).nativeCurrency.decimals);

/**
 * The NFTs as a page gets them: with no image URL. The URL is the contract's choice, and the page
 * must never load it: the page names an NFT, and the core finds its URL in its own list (`imageOf`).
 */
const nftForPage = (x: Nft) => ({ ...x, image: x.image !== null });
const nftsForPage = (s: NftsState): PageNfts => ({ ...s, nfts: s.nfts.map(nftForPage), error: hideKeys(s.error) });

/** How long a page waits for an image that the core reads through Nox. After it, the page shows the placeholder. */
const IMAGE_WAIT_MS = 20_000;

/**
 * The image of a URL that is not the wallet's choice (an NFT's, a site's icon), as a `data:image/…`
 * URL that `service` made: it reads the URL through the transport (Nox), up to its own size limit,
 * and forgets it at each lock. Null: no URL, the read failed, or it did not come in time. One image
 * for each call: a state with every image would send them all to each page at each change.
 */
const imageAt = (service: IconsService, url: string | null | undefined): Promise<string | null> => {
  if (!url) return Promise.resolve(null);
  const have = (): string | null => nftImageSrc(service.getState().icons[url]);
  // A `data:` image comes at once, inside the call: the state has it before `icon` returns.
  const first = nftImageSrc(service.icon(url)) ?? have();
  if (first) return Promise.resolve(first);
  return new Promise((done) => {
    const end = (src: string | null): void => {
      off();
      clearTimeout(timer);
      done(src);
    };
    const off = service.subscribe(() => {
      if (have()) end(have());
    });
    const timer = setTimeout(() => end(null), IMAGE_WAIT_MS);
  });
};

/** The image of an NFT of the list, at most 2 MB. Null also when the NFT has none. */
const imageOf = (chainId: number, contract: string, tokenId: string): Promise<string | null> =>
  imageAt(nftImages, nfts.getState().nfts.find((x) => x.chainId === chainId && x.contract === String(contract).toLowerCase() && x.tokenId === String(tokenId))?.image);

/**
 * The sites as a page gets them: with no URL of an icon. The URL is the site's choice, and the page
 * must never load it: the page names a site, and the core finds the URL in its own list (`siteIconOf`).
 */
const sitesForPage = (s: SitesState): SitesState => ({ ...s, sites: s.sites.map((x) => ({ ...x, iconUri: null })) });

/**
 * The icon of a site of the list, at most 256 KB: the one that the site's page named at its last
 * connect. Null also when the site named none that the wallet reads.
 */
const siteIconOf = (origin: string): Promise<string | null> => imageAt(icons, sites.getState().sites.find((x) => x.origin === String(origin))?.iconUri);

/** The wallet's public addresses: its accounts and the addresses of its sites. */
const ownAddresses = (): string[] => [...accounts.getState().accounts.map((a) => a.address), ...sites.getState().sites.map((s) => s.address)];

/**
 * Starts the transaction of a review, and returns: `running` shows how it goes. One is signed and
 * sent at a time: two at once would take the same nonce.
 */
let sending = false;
const confirm = (id: string): void => {
  const kept = previews.get(id);
  if (!kept) throw new Error('This review is not valid any more. Check it again.');
  if (sending) throw new Error('Another transaction is on its way. Wait until it is over.');
  // A spend of the private balance, a private swap too, has a proof first, on this device.
  const { kind } = kept.preview;
  const proves = kind === 'unshield' || kind === 'transfer' || kind === 'swap';
  const mine: Running = { ...IDLE, ...runningOf(kept, ownAddresses()), phase: proves ? 'proving' : 'sending', progress: proves ? 0 : null };
  previews.delete(id);
  sending = true;
  setRunning(mine);
  // The spend signs, or the sponsor sends it; a sponsored spend records through the SDK's own `track`.
  // A public swap refuses a quote that is too old.
  (proves ? spend.send(kept.preview) : kind === 'public-swap' ? publicSwap.send(kept.preview) : send.send(kept.preview))
    .then(
      (hash) => ({ hash, error: null, unclear: false }),
      // No RPC answered the broadcast, and the record stays: the transaction can still arrive. It
      // shows as one that waits. As a failure, the user would send it a second time. A sponsor with
      // no clear answer: it can arrive too, with no hash (`unclear`).
      (e: unknown) => {
        const o = outcomeOf(e);
        return { ...o, error: hideKeys(o.error) };
      },
    )
    .then(({ hash, error, unclear }) => {
      // A lock, or a newer transaction, ended this one's state: its record is in the activity. The
      // proof's progress changes the state, not its draft.
      const id = hash ? (recordOf({ id: null, hash }, send.getState().transactions)?.id ?? null) : null;
      if (running.draft === mine.draft) setRunning({ ...running, phase: hash ? 'sent' : 'failed', progress: null, hash, id, error, unclear });
      // The private balance shows a spend that may have arrived after its next read.
      if (unclear) void balances.refresh().catch(() => {});
    })
    .finally(() => {
      sending = false;
      // The balances change: the screen does not wait for this read.
      void publicBalances.refresh().catch(() => {});
    });
};

// The proof's progress, from the SDK's `spend` state; at its end, the spend is on its way.
spend.subscribe(() => {
  if (running.phase !== 'proving') return;
  const proving = spend.getState().proving;
  setRunning(proving ? { ...running, progress: proving.progress } : { ...running, phase: 'sending', progress: null });
});

/** Back to `idle` when the result has been seen: a transaction that failed, or one that a block has. */
const clearRunning = (): void => {
  if (clearable(running, send.getState().transactions)) setRunning(IDLE);
};

// A transaction's end changes the balances: read them again, also when no page is open. A make
// private and a spend change the private balance too. No screen waits for these reads.
let waiting = new Set<string>();
send.subscribe(() => {
  const all = send.getState().transactions;
  const ended = all.filter((t) => t.status !== 'pending' && waiting.has(t.id));
  if (ended.length) void publicBalances.refresh().catch(() => {});
  // A spend also lets the next one start: the SDK waits for the engine's next balances after it. A
  // private swap that failed in RAILGUN's relay contract brings its tokens back too.
  if (ended.some((t) => ['shield', 'unshield', 'transfer', 'swap'].includes(t.kind) && (t.status === 'confirmed' || t.kind === 'swap'))) void balances.refresh().catch(() => {});
  waiting = new Set(all.filter((t) => t.status === 'pending').map((t) => t.id));
});

/**
 * What a page can use: each service's state, and only the actions in its list: the ones that a
 * screen calls. A later slice adds its services and actions here.
 *
 * Keys stay in the core. A page shows what the user sees, and it can be the target of a fault or
 * an attack, so a method that gives a key, or that only the session calls, is never in a list:
 * `vault.phrase` and `accounts.signer` give keys, and the services' `open` and `close` take the
 * wallet database and the phrase. `vault.destroy` is not here either: `session.reset` deletes the
 * databases first, then calls it. `revealPhrase` is here, because a screen shows the phrase: it
 * checks the password first. A site's request is not here: a page of the web has its own way in
 * (`./site.ts`), and a wallet page only answers a question by its ID: no `request`, and no `signer`,
 * `preview` or `connect` of `sites`.
 */
const services = (page: Port) => {
  // The side panel and the request window show the sites' questions while they are open.
  siteQuestions.surface(page);
  return registry(page);
};
const registry = (page: Port) => ({
  // The questions of the sites, and the sites whose connect waits for an unlock. The answer is by the
  // question's ID: the SDK signs only what it kept when the site asked. First: a page gets the states
  // in this order, and the request window closes when the wallet is open and no question waits. A
  // transaction's preview can quote an RPC's error.
  siteRequests: expose(view(siteQuestions.questions, (q) => hideQuestions(q, hideKeyed)), { approve: (id: string) => approveSite(id), reject: (id: string) => siteRequests.reject(id), dismiss: (id: string) => siteQuestions.dismiss(id) }),
  vault: expose(vault, {
    create: (phrase: string, password: string, isNew?: boolean) => vault.create(phrase, password, isNew),
    unlock: (password: string) => vault.unlock(password),
    // The passkey prompt runs in the page that asked.
    quickUnlock: () => fromPage(page, () => vault.quickUnlock()),
    enableQuickUnlock: (password: string) => fromPage(page, () => vault.enableQuickUnlock(password)),
    disableQuickUnlock: () => vault.disableQuickUnlock(),
    lock: () => vault.lock(),
    changePassword: (current: string, next: string) => vault.changePassword(current, next),
    revealPhrase: (password: string) => vault.revealPhrase(password),
  }),
  // The reset deletes the wallet, its databases and the engine's store, then the vault.
  session: expose(session, { reset: () => session.reset() }),
  walletName: expose(walletName, { rename: (next: string) => walletName.rename(next) }),
  // Where the RPC requests go: the user's choice in the settings. Not `fetch` or `fetchBytes`: a page
  // sends no request through the core. Only with the wallet open: the SDK saves the choice in the
  // app database, and a choice that is not saved would hold only until the next unlock.
  transport: expose(rpcForPage, {
    setMode: (mode: RpcMode) => {
      if (!RPC_MODES.includes(mode)) return Promise.reject(new Error('That is not an RPC mode.'));
      if (session.getState().status !== 'open') return Promise.reject(new Error('Unlock the wallet first.'));
      return hidden(transport.setMode(mode));
    },
  }),
  // No `autoShield` here: the SDK cannot make incoming funds private yet, and the page refuses it.
  accounts: expose(accounts, {
    create: (label: string) => accounts.create({ label }),
    rename: (index: number, label: string) => accounts.rename(index, label),
    setArchived: (index: number, archived: boolean) => accounts.setArchived(index, archived),
  }),
  // The networks with no RPC URL: the host of a user's network only, which the core makes. The add
  // gives the key, and its error names each URL of the draft by its host: the page does not get a URL
  // back. No action reads or changes a built-in network's RPCs.
  networks: expose(view(networks, (s) => ({ ...s, networks: s.networks.map(forPage), active: forPage(s.active) })), {
    add: (draft: NetworkDraft) =>
      networks.add(draft).then(
        (n) => n.key,
        (e: unknown) => Promise.reject(draftError(e, [...(Array.isArray(draft?.rpcUrls) ? draft.rpcUrls : []), draft?.blockExplorer])),
      ),
    remove: (key: string) => hidden(networks.remove(key)),
    setShowTestnets: async (on: unknown) => {
      if (typeof on !== 'boolean') throw new Error('That is not on or off.');
      return networks.setShowTestnets(on);
    },
  }),
  // A token by its contract: the SDK reads its words on its chain. The page gets them, to show what was read.
  tokens: expose(tokens, {
    add: (chainId: number, address: string) => hidden(tokens.add(chainId, address)),
    remove: (chainId: number, address: string) => hidden(tokens.remove(chainId, address)),
  }),
  prices: expose(prices, { refresh: () => prices.refresh() }),
  publicBalances: expose(publicBalances, { refresh: () => publicBalances.refresh() }),
  balances: expose(
    view(balances, (s) => ({ ...s, error: hideKeys(s.error), scans: s.scans.map((x) => ({ ...x, error: hideKeys(x.error) })) })),
    { refresh: () => balances.refresh() },
  ),
  // The NFTs of the accounts, with no image URL. The page asks for an image by the NFT; the add, the
  // hide and the refresh are the user's. Not `known` and `learn` (the discovery's), and not `open`
  // or `close` (the session's). An error can quote an RPC's URL.
  nfts: expose(view(nfts, nftsForPage), {
    add: (chainId: number, contract: string, tokenId: string) => hidden(nfts.add(chainId, contract, tokenId)).then((list) => list.map(nftForPage)),
    hide: (chainId: number, contract: string, tokenId: string) => hidden(nfts.hide(chainId, contract, tokenId)),
    refresh: () => hidden(nfts.refresh()),
    image: (chainId: number, contract: string, tokenId: string) => imageOf(chainId, contract, tokenId),
  }),
  // The private activity, which a lock empties. No action: each new read of the private balance reads
  // it again. An error of a read can quote an RPC's URL.
  privateHistory: expose(
    view(privateHistory, (s) => ({ ...s, errors: Object.fromEntries(Object.entries(s.errors).map(([k, e]) => [k, hideKeys(e) ?? ''])) })),
    {},
  ),
  // No `connect`, `preview` or `signer`: a connect is the answer to a site's question. The icon is one
  // image for each call, as an NFT's.
  sites: expose(view(sites, sitesForPage), { disconnect: (origin: string) => sites.disconnect(origin), icon: (origin: string) => siteIconOf(origin) }),
  // The public transactions, and their records. No `track`: only the core records what it sends.
  send: expose(send, {
    /** Where a payment to a name goes on a network: a public or a private (0zk) address. */
    resolve: (name: string, network: string) => hidden(Promise.resolve().then(() => resolveName(networks.getState(), name, networkOf(network).chainId))),
    preview: (draft: SendDraft, max: boolean) => hidden(previewPayment(draft, max)),
    /** The next transaction of a make private. */
    previewShield: (draft: ShieldDraft, max: boolean) => hidden(previewShield(draft, max)),
    /** Make public, or a payment from the private balance: the core chooses who pays the network fee. */
    previewSpend: (ask: SpendAsk, max: boolean) => hidden(previewSpend(ask, max)),
    /** The next transaction of a swap: a private one, or one of an account. */
    previewSwap: (ask: SwapAsk, max: boolean) => hidden(previewSwap(ask, max)),
    /** The send of an NFT from the account that holds it, which pays the network fee. */
    previewNft: (draft: NftSendDraft) => hidden(previewNft(draft)),
    confirm: (id: string) => confirm(id),
  }),
  // The transaction that runs: its errors name a keyed RPC by its host only.
  transfer: expose(runningStore, { clear: () => clearRunning() }),
  // The lock that waits for the end of what runs: the pages ask the user before a lock interrupts it.
  locker: expose(locker, { whenDone: () => locker.whenDone(), keepOpen: () => locker.keepOpen() }),
});
/** The registry's type, for the pages' side of the link. */
export type CoreServices = ReturnType<typeof registry>;

serve(services);
