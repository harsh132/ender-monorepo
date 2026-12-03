/**
 * The real wallet: the shapes of `index.ts` on top of the SDK's services in the core, through the
 * link. Until the core's first state arrives, and after the port closes, the vault is `loading`.
 *
 * Connected: the vault, the session, the wallet's name, the addresses, the networks, the sites, both
 * balances with their prices, and a payment from a public address with its record in the activity
 * (the mapping is in `adapt.ts`). The other transactions, the rest of the activity and the sites'
 * requests come in later steps. Until then each one is empty, and each of their actions fails with an
 * error that says so.
 */
import { addressKind } from '@ender/design';
import { checkAddress, generateMnemonic, isName, type SessionState, type Store, type VaultState } from '@ender/sdk';

import type { CoreServices, PasskeyAsk } from '../core/offscreen';
import { connect } from '../link';
import { PRIVATE_RECEIVER, accountsOf, activityOf, networksOf, portfolioOf, sdkDraftOf, siteOrigin, sitesOf } from './adapt';
import { NotYet } from './index';
import type { Accounts, Networks, Place, Portfolio, SendDraft, SendReview, Sites, TransferState, Transfers, Wallet, WalletName } from './index';
import { answerPasskey } from './passkey';

const LOADING: VaultState = { status: 'loading', address: null, quickUnlock: false, busy: null, progress: null, error: null };
const LOCKED: SessionState = { status: 'locked', error: null };
const NO_NAME = { name: null };

/** A store whose state does not change. */
const fixed = <S>(state: S): Store<S> => ({ getState: () => state, subscribe: () => () => {} });

/** The error of a part that the wallet does not have yet. */
const notYet = (part: string): Error => new Error(`${part}: this part of the wallet is not connected yet.`);
const refuse =
  (part: string) =>
  (): never => {
    throw notYet(part);
  };
const reject = (part: string) => (): Promise<never> => Promise.reject(notYet(part));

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
  const book = core.service('accounts');
  const nets = core.service('networks');
  const tokens = core.service('tokens');
  const prices = core.service('prices');
  const publicBalances = core.service('publicBalances');
  const balances = core.service('balances');
  const siteList = core.service('sites');
  const payments = core.service('send');

  const activity = derive([payments, nets], () => activityOf(payments.getState(), nets.getState()));

  /**
   * The transaction of this page. Until the network has it, the page keeps its phase; from its hash,
   * the SDK's record gives the phase: `pending`, then `done` or `failed`.
   */
  type Own = { draft: TransferState['draft']; phase: 'idle' | 'sending' | 'sent' | 'failed'; error: string | null; hash: string | null };
  const IDLE: Own = { draft: null, phase: 'idle', error: null, hash: null };
  let own = IDLE;
  const ownListeners = new Set<() => void>();
  const ownStore: Store<Own> = {
    getState: () => own,
    subscribe: (l) => {
      ownListeners.add(l);
      return () => ownListeners.delete(l);
    },
  };
  const set = (next: Own): void => {
    own = next;
    for (const l of ownListeners) l();
  };
  /** The reviews that this page made: the payment as the form gave it, and what the core checked. */
  const reviews = new Map<string, { draft: SendDraft & Required<Place>; review: SendReview }>();
  // A lock ends what this page knows of its transaction: the next unlock can be of another wallet.
  // The record is in the activity.
  payments.subscribe(() => {
    if (payments.getState()?.phase !== 'locked') return;
    reviews.clear();
    if (own !== IDLE) set(IDLE);
  });

  const transferState = derive([ownStore, activity], (): TransferState => {
    const base = { draft: own.draft, progress: null, error: own.error, activity: null };
    if (own.phase !== 'sent') return { ...base, phase: own.phase };
    // The record shows after the unlock that reads it: until then the payment waits.
    const record = activity.getState().find((a) => a.hash === own.hash) ?? null;
    if (record?.status === 'confirmed') return { ...base, phase: 'done', activity: record };
    if (record?.status === 'failed') return { ...base, phase: 'failed', activity: record, error: 'The network did not take the payment: it failed on the chain, or the network dropped it.' };
    return { ...base, phase: 'pending', activity: record };
  });

  /** A receiver as the SDK's send takes it: a checksummed 0x address. A name is resolved now, when the user goes to the review. */
  const receiverOf = async (to: string, network: string): Promise<string> => {
    if (addressKind(to) === 'private') throw new NotYet(PRIVATE_RECEIVER);
    if (!isName(to)) {
      const check = checkAddress(to);
      if (!check.valid) throw new Error(check.reason);
      return check.checksummed;
    }
    const route = await payments.call('resolve', to, network);
    if (route.kind === 'private') throw new NotYet(PRIVATE_RECEIVER);
    if (route.kind === 'unresolved') throw new Error('That name has no address on this network.');
    return route.address;
  };

  // `move` and `swap` return at once: the state shows the failure, as it shows a real one.
  const fail = (): void => set({ ...IDLE, phase: 'failed', error: notYet('Transactions').message });
  const transfers: Transfers = {
    ...transferState,
    review: async (draft) => {
      const active = nets.getState()?.active.key ?? '';
      const placed = { ...draft, network: draft.network ?? active, address: draft.address ?? accountsOf(book.getState(), null).accounts[0]?.address ?? '' };
      // The source first: a payment that cannot start does not resolve a name.
      sdkDraftOf(placed, '', book.getState());
      const to = await receiverOf(draft.to.trim(), placed.network);
      const review = await payments.call('preview', sdkDraftOf(placed, to, book.getState()), !!draft.max);
      reviews.set(review.id, { draft: placed, review });
      return review;
    },
    send: (id) => {
      const kept = reviews.get(id);
      const phase = transferState.getState().phase;
      if (!kept || phase === 'sending') return;
      reviews.delete(id);
      // The amount of the review: "Max" of the native currency is less than the balance.
      const draft = { kind: 'send' as const, ...kept.draft, amount: kept.review.amount };
      set({ ...IDLE, draft, phase: 'sending' });
      payments.call('confirm', id).then(
        (hash) => own.draft === draft && set({ ...own, phase: 'sent', hash }),
        (e: unknown) => own.draft === draft && set({ ...own, phase: 'failed', error: e instanceof Error ? e.message : String(e) }),
      );
    },
    move: fail,
    swap: fail,
    quote: reject('Swaps'),
    // The fee comes from the network at the review: a form does not ask the network at each key.
    fee: (side) => (side === 'public' ? 'In the review' : ''),
    clear: () => {
      const { phase } = transferState.getState();
      if (phase === 'done' || phase === 'failed') set(IDLE);
    },
  };

  const accounts: Accounts = {
    ...derive([book, balances], () => accountsOf(book.getState(), balances.getState())),
    // No screen changes the address in use: it is the first one that is not archived.
    select: refuse('Addresses'),
    create: ({ label, autoShield }) => (autoShield ? Promise.reject(new Error(NO_AUTO_SHIELD)) : book.call('create', label)),
    rename: (index, label) => book.call('rename', index, label),
    setArchived: (index, archived) => book.call('setArchived', index, archived),
    setAutoShield: (_index, on) => (on ? Promise.reject(new Error(NO_AUTO_SHIELD)) : Promise.resolve()),
  };
  const networks: Networks = { ...derive([nets], () => networksOf(nets.getState())), select: refuse('Networks') };
  const sites: Sites = {
    ...derive([siteList], () => sitesOf(siteList.getState())),
    answer: refuse('Sites'),
    disconnect: (origin) => siteList.call('disconnect', siteOrigin(origin)),
  };
  const portfolio: Portfolio = {
    ...derive([nets, tokens, prices, publicBalances, balances], () =>
      portfolioOf({ networks: nets.getState(), tokens: tokens.getState(), prices: prices.getState(), publicBalances: publicBalances.getState(), balances: balances.getState() }),
    ),
    refresh: () => Promise.all([publicBalances.call('refresh'), balances.call('refresh'), prices.call('refresh')]).then(() => {}),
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
      create: (phrase, password) => vault.call('create', phrase, password),
      unlock: (password) => vault.call('unlock', password),
      quickUnlock: () => vault.call('quickUnlock'),
      enableQuickUnlock: (password) => vault.call('enableQuickUnlock', password),
      disableQuickUnlock: () => vault.call('disableQuickUnlock'),
      lock: () => void vault.call('lock').catch(() => {}),
      changePassword: (current, next) => vault.call('changePassword', current, next),
      revealPhrase: (password) => vault.call('revealPhrase', password),
      destroy: () => session.call('reset'),
    },
    session: { getState: () => session.getState() ?? LOCKED, subscribe: session.subscribe },
    // In this page: the phrase leaves it only for `vault.create`.
    newPhrase: async () => generateMnemonic(),
    walletName: name,
    accounts,
    networks,
    portfolio,
    activity,
    transfers,
    sites,
  };
};
