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
  create(label: string): Promise<void>;
  rename(index: number, label: string): Promise<void>;
};

export type NetworksState = { networks: NetworkInfo[]; active: NetworkInfo };
export type Networks = Store<NetworksState> & { select(key: string): void };

/** A site that the wallet is connected to. Each site gets its own public address, so that two sites cannot tell that one person uses both. */
export type Site = { origin: string; address: string; since: number };

/** What a site asks the user for. */
export type SiteRequest = { id: string; origin: string } & ({ kind: 'connect'; address: string } | { kind: 'sign'; address: string; message: string });

export type SitesState = {
  connected: Site[];
  /** The oldest first: the wallet shows one at a time. */
  requests: SiteRequest[];
};

export type Sites = Store<SitesState> & {
  /** The user's answer. A `connect` that is approved adds the site. */
  answer(id: string, approve: boolean): void;
  disconnect(origin: string): void;
};

/** One of the wallet's two balances. */
export type { Side };

/** One token with its two balances, in whole tokens. */
export type Token = {
  symbol: string;
  name: string;
  /** US dollars for one token. */
  price: number;
  private: number;
  public: number;
};

export type PortfolioState = { tokens: Token[] };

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
  /** Milliseconds since 1970. */
  at: number;
  /** The transaction's hash. */
  hash: string;
};

/** A payment to an address, from one of the two balances. */
export type SendDraft = { from: Side; to: string; token: string; amount: number };
/** A move of the user's own funds into the other balance. */
export type MoveDraft = { to: Side; token: string; amount: number };
/** A swap inside one balance. */
export type SwapDraft = { side: Side; from: string; to: string; amount: number };

export type Quote = {
  /** What the swap gives at the present rate. */
  toAmount: number;
  /** `to` tokens for one `from` token. */
  rate: number;
  /** The least that the swap gives; below it, the swap does not happen. */
  minimum: number;
};

/** The one transaction that runs now, or the last one. */
export type TransferState = {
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
