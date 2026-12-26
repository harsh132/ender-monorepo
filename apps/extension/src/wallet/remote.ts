/**
 * The real wallet: the shapes of `index.ts` on top of the SDK's services in the core, through the
 * link. Until the core's first state arrives, and after the port closes, the vault is `loading`.
 *
 * Connected: the vault, the session, the wallet's name, the addresses, the networks, the sites with
 * their questions (a connect, a signature, a transaction and a batch of calls), both balances with their prices, a payment and a make
 * private from a public address, make public and a payment from the private balance, a swap in the
 * private balance or in an account, the activity (their records, joined with the private history),
 * the user's tokens and networks (an add and a removal of each), the NFTs of the accounts (an add, a
 * hide, a send, and their images by the NFT), and the transaction that runs, which the core keeps
 * (the mapping is in `adapt.ts`).
 */
import { addressKind } from '@ender/design';
import { checkAddress, generateMnemonic, isName, type SessionState, type Store, type VaultState } from '@ender/sdk';

import type { CoreServices, PasskeyAsk } from '../core/offscreen';
import type { LockState } from '../core/lock';
import { IDLE, recordOf } from '../core/payment';
import { connect } from '../link';
import { withListing } from '../registry';
import { accountsOf, activityOf, historyOf, joinActivity, networkDraftOf, networksOf, nftDraftOf, nftsOf, payRequestOf, portfolioOf, siteOrigin, sitesOf, tokenInfoOf } from './adapt';
import { NotYet } from './index';
import type { Accounts, Networks, Nfts, Portfolio, RpcState, Sites, Transfer, TransferState, Transfers, Wallet, WalletName } from './index';
import { PRIVATE_NFT, nftImageSrc, nftKey } from './nfts';
import { answerPasskey } from './passkey';

const LOADING: VaultState = { status: 'loading', address: null, quickUnlock: false, passkey: null, busy: null, progress: null, error: null };
const NOT_LOCKING: LockState = { running: null, waits: false };
const LOCKED: SessionState = { status: 'locked', error: null };
const NO_NAME = { name: null };
/** The SDK's mode until it reads the user's choice. */
const NOX: RpcState = { autoEns: false, mode: 'nox', worker: 'off', error: null };

/** A store whose state does not change. */
const fixed = <S>(state: S): Store<S> => ({ getState: () => state, subscribe: () => () => {} });

/**
 * A store made from the core's states: `make` runs again only when one of them changed, so that a
 * screen gets the same state until then.
 */
const derive = <T>(sources: Store<unknown>[], make: () => T): Store<T> => {
  let seen: unknown[] = [];
  let value!: T;
  return {
    getState: () => {
      const now = sources.map((s) => s.getState());
      if (now.length !== seen.length || now.some((x, i) => x !== seen[i])) {
        seen = now;
        value = make();
      }
      return value;
    },
    subscribe: (listener) => {
      const offs = sources.map((s) => s.subscribe(listener));
      return () => offs.forEach((off) => off());
    },
  };
};

/** The SDK cannot make incoming funds private yet: the screens offer it, and the user sees this. */
const NO_AUTO_SHIELD = 'Making incoming funds private is not available yet.';

export const createRemoteWallet = (): Wallet => {
  const core = connect<CoreServices>((question) => answerPasskey(question as PasskeyAsk));
  const vault = core.service('vault');
  const session = core.service('session');
  const walletName = core.service('walletName');
  const transport = core.service('transport');
  const book = core.service('accounts');
  const nets = core.service('networks');
  const tokens = core.service('tokens');
  const prices = core.service('prices');
  const publicBalances = core.service('publicBalances');
  const balances = core.service('balances');
  const siteList = core.service('sites');
  const siteAsks = core.service('siteRequests');
  const payments = core.service('send');
  const running = core.service('transfer');
  const locker = core.service('locker');
  const privateHistory = core.service('privateHistory');
  const nftList = core.service('nfts');

  // What the wallet sent, joined with what the chain did in the private balance.
  const allActivity = derive([payments, privateHistory, nets, tokens, book, siteList], () =>
    joinActivity(
      activityOf(payments.getState(), nets.getState(), book.getState(), siteList.getState()),
      historyOf(privateHistory.getState(), nets.getState(), tokens.getState(), book.getState(), siteList.getState()),
    ),
  );
  // The list shows the networks that show: a hidden testnet's rows have no token to show. The
  // transaction that runs is found in all of them (`transferState`), so that it does not wait forever.
  const activity = derive([allActivity, nets], () => {
    const shown = new Set(networksOf(nets.getState()).networks.map((n) => n.key));
    return allActivity.getState().filter((a) => shown.has(a.network));
  });

  /**
   * The transaction that runs is the core's: each page shows it, also one that opens while it runs.
   * Until the network has it, the core gives its phase; from its hash, the SDK's record gives the
   * phase: `pending`, then `done` or `failed`.
   */
  const transferState = derive([running, allActivity], (): TransferState => {
    const own = running.getState() ?? IDLE;
    const base = { draft: own.draft, progress: own.progress, error: own.error, unclear: own.unclear, activity: null, approve: own.approve };
    if (own.phase !== 'sent') return { ...base, phase: own.phase };
    // The record shows after the unlock that reads it: until then the transaction waits.
    const record = recordOf(own, allActivity.getState()) ?? null;
    if (record?.status === 'confirmed') return { ...base, phase: 'done', activity: record };
    if (record?.status === 'failed') return { ...base, phase: 'failed', activity: record, error: 'The network did not take the transaction: it failed on the chain, or the network dropped it.' };
    return { ...base, phase: 'pending', activity: record };
  });

  /** A receiver as the SDK takes it: a checksummed 0x address, or a 0zk address. A name is resolved now, when the user goes to the review. */
  const receiverOf = async (to: string, network: string): Promise<string> => {
    if (addressKind(to) === 'private') return to;
    if (!isName(to)) {
      const check = checkAddress(to);
      if (!check.valid) throw new Error(check.reason);
      return check.checksummed;
    }
    const route = await payments.call('resolve', to, network);
    if (route.kind === 'unresolved') throw new Error('That name has no address on this network.');
    return route.address;
  };

  const place = <T extends Transfer>(draft: T) => ({
    ...draft,
    network: draft.network ?? nets.getState()?.active?.key ?? '',
    address: draft.address ?? accountsOf(book.getState(), null).accounts[0]?.address ?? '',
  });
  const payment = (draft: Exclude<Transfer, { kind: 'nft' }> & { network: string }, to: string) =>
    payRequestOf(draft, to, book.getState(), nets.getState()?.networks.find((n) => n.key === draft.network));

  const transfers: Transfers = {
    ...transferState,
    reverse: (address, network) => payments.call('reverse', address, network),
    estimateSwap: async (draft) => payments.call('estimateSwap', payment(place({ ...draft, kind: 'swap' }), '')),
    review: async (draft) => {
      const placed = place(draft);
      if (placed.kind === 'nft') {
        // The holder first: a send that cannot start does not resolve a name. Never to a private address.
        nftDraftOf(placed, '', book.getState());
        const to = await receiverOf(placed.to.trim(), placed.network);
        if (addressKind(to) === 'private') throw new Error(PRIVATE_NFT);
        return payments.call('previewNft', nftDraftOf(placed, to, book.getState()));
      }
      const request = (to: string) => payment(placed, to);
      // The source first: a payment that cannot start does not resolve a name.
      const first = request('');
      return payments.call('preview', placed.kind === 'send' ? request(await receiverOf(placed.to.trim(), placed.network)) : first);
    },
    send: (id) => payments.call('confirm', id),
    clear: () => void running.call('clear').catch(() => {}),
  };

  const accounts: Accounts = {
    ...derive([book, balances], () => accountsOf(book.getState(), balances.getState())),
    create: ({ label, autoShield }) => (autoShield ? Promise.reject(new Error(NO_AUTO_SHIELD)) : book.call('create', label)),
    rename: (index, label) => book.call('rename', index, label),
    setArchived: (index, archived) => book.call('setArchived', index, archived),
    setAutoShield: (_index, on) => (on ? Promise.reject(new Error(NO_AUTO_SHIELD)) : Promise.resolve()),
  };
  const networks: Networks = {
    ...derive([nets], () => networksOf(nets.getState())),
    directory: (refresh) => nets.call('directory', refresh),
    supportsScan: (url) => nets.call('supportsScan', url),
    add: (form) => nets.call('add', networkDraftOf(form)),
    update: (key, form) => nets.call('update', key, networkDraftOf(form)),
    restore: (key) => nets.call('restore', key),
    remove: (key) => nets.call('remove', key),
    setShowTestnets: (on) => nets.call('setShowTestnets', on),
  };
  /** The chain ID of a network of the list, for the SDK's token actions. */
  const chainOf = (network: string): number => {
    const n = nets.getState()?.networks.find((x) => x.key === network);
    if (!n) throw new Error('That network is not in the list.');
    return n.chainId;
  };
  const sites: Sites = {
    ...derive([siteList, siteAsks, nets], () => sitesOf(siteList.getState(), siteAsks.getState(), nets.getState())),
    // The core gives the network's refusal of a transaction; its words have no key.
    answer: (id, approve) => siteAsks.call(approve ? 'approve' : 'reject', id),
    dismiss: (id) => siteAsks.call('dismiss', id),
    disconnect: (origin) => siteList.call('disconnect', siteOrigin(origin)),
    // Only a `data:image/…` URL, also from the core. The page keeps no copy: the core has the icons of
    // this unlock, and a new connect of the site can name another one.
    icon: (origin) => siteList.call('icon', siteOrigin(origin)).then(nftImageSrc, () => null),
  };
  const portfolio: Portfolio = {
    ...derive([nets, tokens, prices, publicBalances, balances, privateHistory], () =>
      portfolioOf({
        networks: nets.getState(),
        tokens: tokens.getState(),
        prices: prices.getState(),
        publicBalances: publicBalances.getState(),
        balances: balances.getState(),
        privateHistory: privateHistory.getState(),
      }),
    ),
    // A new read of the private balance reads its activity again too.
    refresh: () => Promise.all([publicBalances.call('refresh'), balances.call('refresh'), prices.call('refresh')]).then(() => {}),
    addToken: async (network, address) => {
      const chainId = chainOf(network);
      return withListing(chainId, tokenInfoOf(await tokens.call('add', chainId, address), network));
    },
    setDecimals: (network, address, decimals) => tokens.call('setDecimals', chainOf(network), address, decimals),
    removeToken: async (network, address) => tokens.call('remove', chainOf(network), address),
  };
  /**
   * The images that this page has, by the NFT: one call for each NFT that a screen shows, and none
   * again while the page is open. A lock empties it, as the core's `nftImages` forgets them: after an
   * unlock, the core reads each one again. An image that did not come is asked for again by the next screen.
   */
  const images = new Map<string, Promise<string | null>>();
  vault.subscribe(() => {
    if (vault.getState()?.status !== 'unlocked') images.clear();
  });
  const nfts: Nfts = {
    ...derive([nftList, nets], () => nftsOf(nftList.getState(), nets.getState())),
    add: async (network, contract, tokenId) => nftsOf({ phase: 'ready', nfts: await nftList.call('add', chainOf(network), contract, tokenId), refreshing: false, error: null }, nets.getState()).nfts,
    hide: async (n) => nftList.call('hide', chainOf(n.network), n.contract, n.tokenId),
    refresh: () => nftList.call('refresh'),
    image: (n) => {
      const key = nftKey(n);
      const had = images.get(key);
      if (had) return had;
      // Only a `data:image/…` URL, also from the core.
      const asked = Promise.resolve()
        .then(() => nftList.call('image', chainOf(n.network), n.contract, n.tokenId))
        .then(nftImageSrc, () => null);
      images.set(key, asked);
      void asked.then((src) => {
        if (!src && images.get(key) === asked) images.delete(key);
      });
      return asked;
    },
  };
  const name: WalletName = {
    getState: () => walletName.getState() ?? NO_NAME,
    subscribe: walletName.subscribe,
    rename: (next) => walletName.call('rename', next),
  };

  return {
    vault: {
      getState: () => vault.getState() ?? LOADING,
      subscribe: vault.subscribe,
      create: (phrase, password, isNew) => vault.call('create', phrase, password, isNew),
      createWithPasskey: () => vault.call('createWithPasskey'),
      restoreWithPasskey: () => vault.call('restoreWithPasskey'),
      unlock: (password) => vault.call('unlock', password),
      unlockWithPasskey: (any) => vault.call('unlockWithPasskey', any),
      phraseSaved: () => vault.call('phraseSaved'),
      revealPhraseWithPasskey: () => vault.call('revealPhraseWithPasskey'),
      quickUnlock: () => vault.call('quickUnlock'),
      enableQuickUnlock: (password) => vault.call('enableQuickUnlock', password),
      disableQuickUnlock: () => vault.call('disableQuickUnlock'),
      lock: () => void vault.call('lock').catch(() => {}),
      changePassword: (current, next) => vault.call('changePassword', current, next),
      revealPhrase: (password) => vault.call('revealPhrase', password),
      destroy: () => session.call('reset'),
    },
    locker: {
      getState: () => locker.getState() ?? NOT_LOCKING,
      subscribe: locker.subscribe,
      whenDone: () => void locker.call('whenDone').catch(() => {}),
      keepOpen: () => void locker.call('keepOpen').catch(() => {}),
    },
    session: { getState: () => session.getState() ?? LOCKED, subscribe: session.subscribe },
    // In this page: the phrase leaves it only for `vault.create`.
    newPhrase: async () => generateMnemonic(),
    walletName: name,
    rpc: {
      getState: () => transport.getState() ?? NOX,
      subscribe: transport.subscribe,
      setMode: (mode) => transport.call('setMode', mode),
      setAutoEns: (on) => transport.call('setAutoEns', on),
    },
    accounts,
    networks,
    portfolio,
    nfts,
    activity,
    transfers,
    sites,
  };
};
