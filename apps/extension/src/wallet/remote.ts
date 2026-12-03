/**
 * The real wallet: the shapes of `index.ts` on top of the SDK's services in the core, through the
 * link. Until the core's first state arrives, and after the port closes, the vault is `loading`.
 *
 * The vault, the session and the wallet's name are connected. The other parts come in later steps.
 * Until then each one is an empty state with no sample data, so that each screen opens and shows its
 * empty state, and each of their actions fails with an error that says so.
 */
import { generateMnemonic, type SessionState, type Store, type VaultState } from '@ender/sdk';

import type { CoreServices, PasskeyAsk } from '../core/offscreen';
import { connect } from '../link';
import type { Accounts, Networks, PortfolioState, Sites, TransferState, Transfers, Wallet, WalletName } from './index';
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

/** No network yet. The screens read `active` only to fill a place that a draft leaves out, and no draft can start. */
const NO_NETWORK = {
  key: '',
  chainId: 0,
  name: '',
  shortName: '',
  nativeCurrency: { symbol: '', name: '', decimals: 18 },
  rpcUrls: [],
  blockExplorer: '',
  color: '',
  isTestnet: false,
  builtIn: true,
};

export const createRemoteWallet = (): Wallet => {
  const core = connect<CoreServices>((question) => answerPasskey(question as PasskeyAsk));
  const vault = core.service('vault');
  const session = core.service('session');
  const walletName = core.service('walletName');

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
    ...fixed({ accounts: [], active: 0, privateAddress: '' }),
    select: refuse('Addresses'),
    create: reject('Addresses'),
    rename: reject('Addresses'),
    setArchived: reject('Addresses'),
    setAutoShield: reject('Addresses'),
  };
  const networks: Networks = { ...fixed({ networks: [], active: NO_NETWORK }), select: refuse('Networks') };
  const sites: Sites = { ...fixed({ sites: [], requests: [] }), answer: refuse('Sites'), disconnect: refuse('Sites') };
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
    portfolio: fixed<PortfolioState>({ tokens: [], holdings: [] }),
    activity: fixed([]),
    transfers,
    sites,
  };
};
