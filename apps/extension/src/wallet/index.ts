/**
 * What the screens need from the wallet: stores with state, and actions. The screens know only
 * these shapes. Today a mock gives them (`mock.ts`); later the SDK's services in the offscreen
 * document do, through proxies over a port.
 */
import { createContext, useContext } from 'react';
import type { Side } from '@ender/design';
import type { Account, NetworkInfo, Store, VaultService, VaultState } from '@ender/sdk';

/** The SDK's vault, without the parts that only the core calls. */
export type Vault = Store<VaultState> &
  Pick<VaultService, 'create' | 'unlock' | 'quickUnlock' | 'enableQuickUnlock' | 'disableQuickUnlock' | 'lock' | 'changePassword' | 'revealPhrase' | 'destroy'>;

export type AccountsState = {
  /** The public addresses, as the SDK's address book lists them. */
  accounts: Account[];
  /** The `index` of the address that the wallet shows and that sites get. */
  active: number;
  /** The wallet's one private address (`0zk…`). */
  privateAddress: string;
};

export type Accounts = Store<AccountsState> & {
  /** Makes another public address the one that the wallet shows. */
  select(index: number): void;
  /** Adds the next public address. An empty label gives "Account n". */
  create(draft: { label: string; autoShield?: boolean }): Promise<Account>;
  rename(index: number, label: string): Promise<void>;
  /** An archived address stays in the book and keeps its index. The wallet keeps one address that is not archived. */
  setArchived(index: number, archived: boolean): Promise<void>;
  /** With it, what arrives at the address goes into the private balance. */
  setAutoShield(index: number, autoShield: boolean): Promise<void>;
};

/** The wallet's name, only for show. Null: the user gave none, and each screen shows its own default. */
export type WalletName = Store<{ name: string | null }> & {
  /** One line of at most 24 characters. A name with nothing in it removes the name. */
  rename(next: string): Promise<void>;
};

export type NetworksState = { networks: NetworkInfo[]; active: NetworkInfo };
export type Networks = Store<NetworksState> & { select(key: string): void };

/**
 * A site that the wallet connected to. Each site gets its own public address, so that two sites
 * cannot tell that one person uses both. After a disconnect the site keeps its address, which can
 * still have funds, and gets it again at its next connect.
 */
export type Site = { origin: string; address: string; since: number; connected: boolean };

/** What a site asks the user for. */
export type SiteRequest = { id: string; origin: string } & ({ kind: 'connect'; address: string } | { kind: 'sign'; address: string; message: string });

export type SitesState = {
  /** The sites that are not connected now, too. */
  sites: Site[];
  /** The oldest first: the wallet shows one at a time. */
  requests: SiteRequest[];
};

export type Sites = Store<SitesState> & {
  /** The user's answer. A `connect` that is approved adds the site, or connects it again. */
  answer(id: string, approve: boolean): void;
  disconnect(origin: string): void;
};

/** One of the wallet's two balances. */
export type { Side };

/** A token that the wallet knows. */
export type TokenInfo = {
  symbol: string;
  name: string;
  /** US dollars for one token. */
  price: number;
};

/**
 * One token with its two balances, in whole tokens, on the active network: the private balance, and
 * the balance of the active public address. The screens that still have Hearth's structure read
 * these two numbers: make private and make public, and swap. Home, a payment and the
 * public addresses read the holdings, which have every network and every address.
 */
export type Token = TokenInfo & { private: number; public: number };

/** The `owner` of a holding that is in the private balance. Each other owner is a public address. */
export const PRIVATE = 'private';

/** What the wallet has of one token, on one network, in one place. */
export type Holding = {
  /** The token's symbol. */
  token: string;
  /** The network's `key`. */
  network: string;
  /** `PRIVATE`, or the public address that has it: one of the accounts, or the address of a site. */
  owner: string;
  /** In whole tokens, and more than zero. */
  amount: number;
};

export type PortfolioState = {
  /** Every token that the wallet knows, also one that it has nothing of on the active network. */
  tokens: Token[];
  holdings: Holding[];
};

export type Activity = {
  id: string;
  kind: 'send' | 'receive' | 'swap' | 'shield' | 'unshield';
  /** The balance that paid. For a `receive`: the balance that got it. A `shield` pays from the public one, an `unshield` from the private one. */
  side: Side;
  /** An address or a name. Not for a swap or a move between the two balances. */
  counterparty?: string;
  token: string;
  amount: number;
  /** A swap's other side. */
  toToken?: string;
  toAmount?: number;
  /** The value in US dollars at that time. */
  usd: number;
  /** The `key` of the network that it is on. */
  network: string;
  /** The public address of the wallet that paid or received. Not for a transaction inside the private balance. */
  address?: string;
  /** Milliseconds since 1970. */
  at: number;
  /** The transaction's hash. */
  hash: string;
};

/**
 * Where a transaction is. Without `network`: on the active network. Without `address`: the active
 * public address is the one that pays or receives, when a side of the transaction is public.
 */
export type Place = { network?: string; address?: string };
/** A payment to an address, from the private balance or from one public address. */
export type SendDraft = Place & { from: Side; to: string; token: string; amount: number };
/** A move of the user's own funds between the private balance and one public address. */
export type MoveDraft = Place & { to: Side; token: string; amount: number };
/** A swap inside the private balance, or inside one public address. */
export type SwapDraft = Place & { side: Side; from: string; to: string; amount: number };

export type Quote = {
  /** What the swap gives at the present rate. */
  toAmount: number;
  /** `to` tokens for one `from` token. */
  rate: number;
  /** The least that the swap gives; below it, the swap does not happen. */
  minimum: number;
};

/** A transaction that the wallet runs: one of the three drafts, with its kind. */
export type Transfer = ({ kind: 'send' } & SendDraft) | ({ kind: 'move' } & MoveDraft) | ({ kind: 'swap' } & SwapDraft);

/** The one transaction that runs now, or the last one. */
export type TransferState = {
  /**
   * What runs now, or what ran last, with its network and its public address filled in. The user
   * can leave the screen of a transaction that runs: home shows it from this. Null before the first
   * one, and after `clear`.
   */
  draft: (Transfer & Required<Place>) | null;
  /** `proving`: the private proof, on this device. `sending`: on its way to the chain. */
  phase: 'idle' | 'proving' | 'sending' | 'done' | 'failed';
  /** 0 to 1 while the proof is made. */
  progress: number | null;
  error: string | null;
  /** The activity that a finished transaction made. */
  activity: Activity | null;
};

export type Transfers = Store<TransferState> & {
  /** Each starts a transaction and returns at once: the state shows how it goes. One at a time. */
  send(draft: SendDraft): void;
  move(draft: MoveDraft): void;
  swap(draft: SwapDraft): void;
  quote(draft: SwapDraft): Promise<Quote>;
  /** The network fee as the screens show it: a private transaction's gas is sponsored. */
  fee(side: Side): string;
  /** Back to `idle`, when the result has been seen. */
  clear(): void;
};

export type Wallet = {
  vault: Vault;
  /** A new recovery phrase for the create flow. The vault keeps it only at `vault.create`. */
  newPhrase(): Promise<string>;
  walletName: WalletName;
  accounts: Accounts;
  networks: Networks;
  portfolio: Store<PortfolioState>;
  /** Newest first. */
  activity: Store<Activity[]>;
  transfers: Transfers;
  sites: Sites;
  /** Only the mock has this: what the settings' developer part does. */
  mock?: {
    /** A sample site asks to connect or to sign, now. */
    request(kind: SiteRequest['kind']): void;
    /** The sample balances, activity and sites again. The wallet stays. */
    reset(): void;
  };
};

const WalletContext = createContext<Wallet | null>(null);
export const WalletProvider = WalletContext.Provider;

export const useWallet = (): Wallet => {
  const wallet = useContext(WalletContext);
  if (!wallet) throw new Error('No wallet above this component.');
  return wallet;
};
