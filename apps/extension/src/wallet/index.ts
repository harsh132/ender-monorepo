/**
 * What the screens need from the wallet: stores with state, and actions. The screens know only
 * these shapes. Today a mock gives them (`mock.ts`); later the SDK's services in the offscreen
 * document do, through proxies over a port.
 */
import { createContext, useContext } from 'react';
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

export type NetworksState = { networks: NetworkInfo[]; active: NetworkInfo };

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
  /** It moved inside the private balance: the chain does not show who or how much. */
  private: boolean;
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
};

export type Wallet = {
  vault: Vault;
  /** A new recovery phrase for the create flow. The vault keeps it only at `vault.create`. */
  newPhrase(): Promise<string>;
  accounts: Store<AccountsState>;
  networks: Store<NetworksState>;
  portfolio: Store<PortfolioState>;
  /** Newest first. */
  activity: Store<Activity[]>;
};

const WalletContext = createContext<Wallet | null>(null);
export const WalletProvider = WalletContext.Provider;

export const useWallet = (): Wallet => {
  const wallet = useContext(WalletContext);
  if (!wallet) throw new Error('No wallet above this component.');
  return wallet;
};
