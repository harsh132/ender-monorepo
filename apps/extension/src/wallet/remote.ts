/**
 * The real wallet: the shapes of `index.ts` on top of the SDK's services in the core, through the
 * link. Until the core's first state arrives, and after the port closes, the vault is `loading`.
 *
 * Connected: the vault, the session, the wallet's name, the addresses, the networks, the sites, and
 * both balances with their prices (the mapping is in `adapt.ts`). The transactions, the activity and
 * the sites' requests come in later steps. Until then each one is empty, and each of their actions
 * fails with an error that says so.
 */
import { generateMnemonic, type SessionState, type Store, type VaultState } from '@ender/sdk';

import type { CoreServices, PasskeyAsk } from '../core/offscreen';
import { connect } from '../link';
import { accountsOf, networksOf, portfolioOf, siteOrigin, sitesOf } from './adapt';
import type { Accounts, Networks, Portfolio, Sites, TransferState, Transfers, Wallet, WalletName } from './index';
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

  const idle: TransferState = { draft: null, phase: 'idle', progress: null, error: null, activity: null };
  const transfers = (() => {
    let state = idle;
    const listeners = new Set<() => void>();
    const set = (next: TransferState): void => {
      state = next;
      for (const l of listeners) l();
    };
    // `send`, `move` and `swap` return at once: the state shows the failure, as it shows a real one.
    const fail = (): void => set({ ...idle, phase: 'failed', error: notYet('Transactions').message });
    const store: Transfers = {
      getState: () => state,
      subscribe: (l) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
      send: fail,
      move: fail,
      swap: fail,
      quote: reject('Swaps'),
      fee: () => '',
      clear: () => set(idle),
    };
    return store;
  })();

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
    activity: fixed([]),
    transfers,
    sites,
  };
};
