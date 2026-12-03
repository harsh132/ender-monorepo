/**
 * What the screens need from the wallet: stores with state, and actions. The screens know only
 * these shapes. Two wallets give them: the SDK's services in the offscreen document, through the
 * link (`remote.ts`), and a mock with sample data (`mock.ts`).
 */
import { createContext, useContext } from 'react';
import type { Side } from '@ender/design';
import type { Account, NetworkInfo, SessionState, Store, VaultService, VaultState } from '@ender/sdk';

/** The SDK's vault, without the parts that only the core calls. `destroy` deletes the whole wallet from this browser (the SDK's `session.reset`). */
export type Vault = Store<VaultState> &
  Pick<VaultService, 'create' | 'unlock' | 'quickUnlock' | 'enableQuickUnlock' | 'disableQuickUnlock' | 'lock' | 'changePassword' | 'revealPhrase' | 'destroy'>;

export type AccountsState = {
  /** The public addresses, as the SDK's address book lists them. */
  accounts: Account[];
  /** The `index` of the address in use: the first choice where a form needs one public address. No screen changes it. */
  active: number;
  /** The wallet's one private address (`0zk…`). Empty until the private balance's engine has the wallet. */
  privateAddress: string;
};

export type Accounts = Store<AccountsState> & {
  /** Makes another public address the one in use. */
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

/** `active`: the network of a transaction that names none. No screen changes it: a form chooses the network with the token. */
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
  disconnect(origin: string): Promise<void>;
};

/** One of the wallet's two balances. */
export type { Side };

/**
 * A token that the wallet knows: one contract on one network, as in the SDK. Two tokens are the
 * same token only with the same `network` and `address`, never by their symbol.
 */
export type TokenInfo = {
  /** The network's `key`. */
  network: string;
  /** The contract, in lower case. Null for the network's native currency. */
  address: string | null;
  symbol: string;
  name: string;
  /** The places of its base unit: 6 for USDC, 18 for ETH. */
  decimals: number;
  /**
   * In the SDK's own list. False for a token that the user added or that the wallet found: its
   * contract gives its symbol and name, and they can copy another token's ("USDC").
   */
  builtIn: boolean;
  /** US dollars for one token. Null: no price. A token that is not built in has none. */
  price: number | null;
};

/** The `owner` of a holding that is in the private balance. Each other owner is a public address. */
export const PRIVATE = 'private';

/** What the wallet has of one token, on one network, in one place. */
export type Holding = {
  /** The network's `key`. */
  network: string;
  /** The token's `address`: lower case, null for the native currency. */
  token: string | null;
  /** `PRIVATE`, or the public address that has it: one of the accounts, or the address of a site. */
  owner: string;
  /** Decimal text in whole tokens, with at most the token's decimals, and more than zero: "1.5". */
  amount: string;
  /**
   * A public amount whose last read failed, in words for the user: `amount` is the last one that
   * was read. A read that never worked gives no holding at all: it is not zero.
   */
  old?: string;
};

/**
 * Private funds that RAILGUN holds for a time, until proof of innocence clears them. The user cannot
 * spend them yet: they are not a holding, and a form never offers them.
 */
export type Pending = {
  network: string;
  /** As in a holding. */
  token: string | null;
  /** Decimal text in whole tokens. */
  amount: string;
  /** When they can clear, in ms (the SDK's `etaText` writes it). 0: only proof of innocence is left. Null: no time is known. */
  readyAt: number | null;
};

/** The read of the private balance on one network. */
export type Scan = {
  network: string;
  /** `failed`: `error` says why, in words for the user. */
  status: 'waiting' | 'scanning' | 'done' | 'failed';
  /** 0 to 1 while it scans. */
  progress: number;
  error: string | null;
};

export type PortfolioState = {
  /** Every token that the wallet knows, also one that it has nothing of. */
  tokens: TokenInfo[];
  /** What the user can spend. */
  holdings: Holding[];
  pending: Pending[];
  /** A read runs before the wallet has any amount: an empty list is not yet "nothing". */
  loading: boolean;
  /** One for each network that has a private balance, in the order of the network list. */
  scans: Scan[];
};

export type Portfolio = Store<PortfolioState> & {
  /** Reads both balances again: also the retry after a network failed. */
  refresh(): Promise<void>;
};

export type Activity = {
  id: string;
  kind: 'send' | 'receive' | 'swap' | 'shield' | 'unshield';
  /** The balance that paid. For a `receive`: the balance that got it. A `shield` pays from the public one, an `unshield` from the private one. */
  side: Side;
  /** An address or a name. Not for a swap or a move between the two balances. */
  counterparty?: string;
  /** The token's `address` on `network`: lower case, null for the native currency. */
  token: string | null;
  /** Decimal text in whole tokens. */
  amount: string;
  /** A swap's other side, on the same network. Only a swap has them. */
  toToken?: string | null;
  toAmount?: string;
  /** The value in US dollars at that time. Null: the wallet had no price for the token then. */
  usd: number | null;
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
/*
 * In a draft, a token is its `address` on the draft's network (null for the native currency), and
 * an amount is decimal text in whole tokens, as the SDK's `SendDraft` has them: "Max" is the
 * holding's own text, so that all of it goes, to its last unit.
 */
/** A payment to an address, from the private balance or from one public address. */
export type SendDraft = Place & { from: Side; to: string; token: string | null; amount: string };
/** A move of the user's own funds between the private balance and one public address. */
export type MoveDraft = Place & { to: Side; token: string | null; amount: string };
/** A swap inside the private balance, or inside one public address. */
export type SwapDraft = Place & { side: Side; from: string | null; to: string | null; amount: string };

export type Quote = {
  /** What the swap gives at the present rate: decimal text in whole `to` tokens. */
  toAmount: string;
  /** `to` tokens for one `from` token. Only for show. */
  rate: number;
  /** The least that the swap gives, as `toAmount`; below it, the swap does not happen. */
  minimum: string;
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
  /** The wallet's data after an unlock: `opening` while the session opens its databases, `error` when that failed. */
  session: Store<SessionState>;
  /** A new recovery phrase for the create flow. The vault keeps it only at `vault.create`. */
  newPhrase(): Promise<string>;
  walletName: WalletName;
  accounts: Accounts;
  networks: Networks;
  portfolio: Portfolio;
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
