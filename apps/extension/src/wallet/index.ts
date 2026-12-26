/**
 * What the screens need from the wallet: stores with state, and actions. The screens know only
 * these shapes. Two wallets give them: the SDK's services in the offscreen document, through the
 * link (`remote.ts`), and a mock with sample data (`mock.ts`).
 */
import { createContext, useContext } from 'react';
import type { Side } from '@ender/design';
import type { Account, NetworkInfo, SessionState, Store, TransportState, VaultService, VaultState } from '@ender/sdk';

import type { Locker } from '../core/lock';
import type { DirectoryNetwork } from '../network-directory';
import type { Listing } from '../registry';

/** The SDK's vault, without the parts that only the core calls. `destroy` deletes the whole wallet from this browser (the SDK's `session.reset`). */
export type Vault = Store<VaultState> &
  Pick<VaultService, 'create' | 'createWithPasskey' | 'restoreWithPasskey' | 'unlock' | 'unlockWithPasskey' | 'revealPhraseWithPasskey' | 'phraseSaved' | 'quickUnlock' | 'enableQuickUnlock' | 'disableQuickUnlock' | 'lock' | 'changePassword' | 'revealPhrase' | 'destroy'>;

export type AccountsState = {
  /** The public addresses, as the SDK's address book lists them. */
  accounts: Account[];
  /** The `index` of the address in use: the first choice where a form needs one public address. No screen changes it. */
  active: number;
  /** The wallet's one private address (`0zk…`). Empty until the private balance's engine has the wallet. */
  privateAddress: string;
};

export type Accounts = Store<AccountsState> & {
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

/** Where the wallet's RPC requests go: through a mixnet (Nox, Nym), or straight to the RPC, which then sees this computer's IP address. */
export type RpcMode = TransportState['mode'];
export type RpcState = {
  autoEns: boolean;
  mode: RpcMode;
  /** The worker of the mixnet. It starts at the choice of a mixnet. In `direct` mode it says nothing of the requests. */
  worker: TransportState['nox'];
  /** Why the worker did not start. The requests fail then: they never go direct on their own. */
  error: string | null;
};
export type Rpc = Store<RpcState> & {
  /** The choice, at once, and kept for the next unlock. */
  setMode(mode: RpcMode): Promise<void>;
  setAutoEns(on: boolean): Promise<void>;
};

/**
 * A network as a page gets it: with no RPC URL (`rpcUrls` is empty), as a URL can have a key.
 * `rpcHost`: the host of the first RPC, without a private path or query.
 */
export type Network = NetworkInfo & { rpcHost: string | null };

/** `active`: the network of a transaction that names none. No screen changes it: a form chooses the network with the token. */
/** `networks`: the networks that show; the test networks only while `showTestnets` is on. */
export type NetworksState = { networks: Network[]; active: Network; showTestnets: boolean; removedDefaults?: string[]; hiddenTestnetIds?: number[]; hiddenSavedTestnets?: number };

/** Directory entries supply decimals and testnet status. Manual entries use the original defaults. */
export type NetworkForm = { name: string; shortName?: string; chainId: number; rpcUrl: string; symbol: string; currencyName?: string; explorer: string; decimals?: number; isTestnet?: boolean };

export type Networks = Store<NetworksState> & {
  directory(refresh: boolean): Promise<DirectoryNetwork[]>;
  supportsScan(url: string): Promise<boolean>;
  /**
   * Adds a network after its RPC answers with its chain ID: the network's `key`. It fails with a
   * message for the user, which names an RPC by its host only.
   */
  add(form: NetworkForm): Promise<string>;
  update(key: string, form: NetworkForm): Promise<string>;
  restore(key: string): Promise<void>;
  remove(key: string): Promise<void>;
  /** Each wallet hides test networks, their balances and private scans when "Show testnets" is off. */
  setShowTestnets(on: boolean): Promise<void>;
};

/**
 * A built-in network has the private balance and the swap. A network that the user added has public
 * balances and public payments only: no RAILGUN contracts, no Uniswap pools and no site's batch.
 */
export const hasPrivate = (networks: NetworkInfo[], key: string): boolean => networks.some((n) => n.key === key && n.builtIn);

/**
 * A site that the wallet connected to. Each site gets its own public address, so that two sites
 * cannot tell that one person uses both. After a disconnect the site keeps its address, which can
 * still have funds, and gets it again at its next connect.
 */
export type Site = { origin: string; address: string; since: number; connected: boolean };

/** What a site asks the user for. */
export type SiteRequest = {
  id: string;
  /** The site as the browser gave it, with no path: `https://app.uniswap.org`. Never what the page says of itself. */
  origin: string;
  /** The site's own address: the one that a connect gives it, or the one that signs. */
  address: string;
  /** The site's host can be misread as another one (a lookalike): why, in words for the user. Null: no such risk was found. */
  risk: string | null;
} & (
  /**
   * `name`: what the site calls itself (its page's title), never checked. `known`: the site
   * connected before, and gets the same address again.
   */
  | { kind: 'connect'; name: string | null; known: boolean }
  /**
   * `message`: what is signed, whole. The text of a message (its hex when it is no text), or the
   * message of typed data (EIP-712) as JSON. `typed`: the other parts of typed data, which can let
   * the site move funds (a permit). Null: a message.
   */
  | { kind: 'sign'; message: string; typed: { domain: string; primaryType: string } | null }
  /**
   * A transaction from the site's address (`eth_sendTransaction`). `to`: the receiver or the
   * contract that it calls; null: it makes a new contract. `value`: what it sends, in the network's
   * native currency. `data`: as the site gave it, whole. `fee`: the most that the network fee can be,
   * in the native currency. Amounts are decimal text in whole tokens.
   */
  | ({ kind: 'transaction'; to: string | null; value: string; data: string } & SiteTransaction)
  /**
   * A batch of calls (`wallet_sendCalls`): one transaction from the site's address to itself, all
   * or none, through its EIP-7702 account. Each call as `transaction` has it. `delegates`: with this
   * transaction the address gets the code of Simple7702Account, and keeps it.
   */
  | ({ kind: 'calls'; calls: Array<{ to: string; value: string; data: string }>; delegates: boolean } & SiteTransaction)
);

/** What a site's transaction and a batch have both. */
export type SiteTransaction = {
  /** The network's `key`: the site's network when it asked. */
  network: string;
  /** The most that the network fee can be: decimal text in the network's native currency. */
  fee: string;
  preview: TxPreview;
};

/**
 * What a site's transaction would do, from a simulation on the network: advice only, never a proof
 * that it is safe. `pending` while the simulation runs. `simulated`: false when no RPC could
 * simulate it: the lines then come from the calldata alone. `ok`: whether every call would succeed
 * (null: not simulated). `calls`: a line for each call. `changes`: what the address's balances would
 * get (`in`) and lose. `danger`: an unlimited allowance, an operator for all, an NFT's approval, a
 * call that would fail.
 */
export type TxPreview =
  | { status: 'pending' }
  | { status: 'done'; simulated: boolean; ok: boolean | null; calls: string[]; changes: { text: string; in: boolean }[]; warnings: { text: string; danger: boolean }[] };

export type SitesState = {
  /** The sites that are not connected now, too. */
  sites: Site[];
  /** The oldest first: the wallet shows one at a time. */
  requests: SiteRequest[];
  /** The sites whose connect waits for an unlock: each one's question comes after it. */
  held: string[];
  /** The approved transactions that were not sent, each with the network's words, the oldest first. Each one stays until `dismiss` or a lock. */
  failed: { request: SiteRequest; error: string }[];
};

export type Sites = Store<SitesState> & {
  /**
   * The user's answer: the question leaves the list at once. A `connect` that is approved adds the
   * site, or connects it again. A `sign` that is approved signs with the site's address. A
   * `transaction` or `calls` that is approved is signed and sent: it ends when the network took it,
   * and fails with the network's words when the network refused it. Then it is in `failed` too.
   */
  answer(id: string, approve: boolean): Promise<void>;
  /** Closes a transaction of `failed`. */
  dismiss(id: string): Promise<void>;
  disconnect(origin: string): Promise<void>;
  /**
   * The icon of a site of the list, as a `data:image/…` URL that the wallet made, or null: the site
   * named none at its connect, or it did not come. The site chooses the icon's URL, so a page never
   * gets the URL and loads nothing from it: the core reads it, and only through Nox. A page shows the
   * image only in an `<img>`.
   */
  icon(origin: string): Promise<string | null>;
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
  /** What Ender's registry says of this contract (`withListing`). None: the registry does not have it. */
  listed?: Listing;
  /** Inherited from the network when building the portfolio. */
  isTestnet?: boolean;
  /** Units differ across chains, so amounts cannot be summed by symbol. */
  separateUnits?: boolean;
  /** US dollars for one token. Zero for test funds, null for a missing price. */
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

/**
 * Private funds that proof of innocence refused. They never clear, and the private balance cannot
 * spend them: they can only go back to the public address that made them private. They are not a
 * holding, a form never offers them, and no total counts them.
 */
export type Blocked = {
  network: string;
  /** As in a holding. */
  token: string | null;
  /** Decimal text in whole tokens. */
  amount: string;
};

/** The read of the private balance on one network. */
export type Scan = {
  network: string;
  /**
   * `failed`: `error` says why, in words for the user. A read that failed only once or twice in a
   * row is `waiting`: the wallet reads again by itself, and says nothing before the third failure.
   */
  status: 'waiting' | 'scanning' | 'done' | 'failed';
  /** 0 to 1 while it scans. */
  progress: number;
  error: string | null;
  /** Of a `failed` read: the wallet reads again by itself, and the user can ask for it now. False after a failure of the wallet itself: `error` says what to do. */
  retry: boolean;
  /** The last read of the private activity on this network failed: why, in words for the user. Its earlier rows stay. */
  history: string | null;
};

export type PortfolioState = {
  /** Every token that the wallet knows on the networks that show, also one that it has nothing of. */
  tokens: TokenInfo[];
  /**
   * `tokens`, and the tokens of the networks that do not show (test networks off): only for the name
   * of a transaction that the user started there. Never for a list or a balance.
   */
  allTokens: TokenInfo[];
  /** What the user can spend. */
  holdings: Holding[];
  pending: Pending[];
  blocked: Blocked[];
  /** Just after an unlock: the saved amounts are not here yet, so an empty list says nothing. It does not wait for a network. */
  loading: boolean;
  /**
   * The networks whose public balances did not load: what the wallet shows of them can be missing or
   * old, and the total does not count what was never read. The wallet reads them again by itself, and `refresh` does it now.
   * `mixnet`: the mixnet was not connected, so the network is not the cause.
   */
  unread: Array<{ network: string; error: string; mixnet: boolean }>;
  /** One for each network that has a private balance, in the order of the network list. */
  scans: Scan[];
};

export type Portfolio = Store<PortfolioState> & {
  /** Reads both balances again: also the retry after a network failed. */
  refresh(): Promise<void>;
  /**
   * Reads a token's symbol, name and decimals from its contract on `network`, and adds it to the
   * list: the token as the wallet read it. It fails with a message for the user: not a token, in
   * the list already, a network that did not answer.
   */
  addToken(network: string, address: string): Promise<TokenInfo>;
  setDecimals(network: string, address: string, decimals: number): Promise<void>;
  /**
   * Only a token that is not built in. Its funds stay on the chain, and the lists do not show them.
   * A private balance that holds it brings it back at a later unlock.
   */
  removeToken(network: string, address: string): Promise<void>;
};

/**
 * An NFT (ERC-721 or ERC-1155) that one public address of the wallet holds. An NFT that two addresses
 * hold is two entries, one for each holder: each address sends its own. It has no price.
 *
 * The name and the collection are the contract's own words, and the words of a metadata document
 * that anyone can write: plain text, never a link. The page never gets the image's URL: it asks the
 * wallet for the image by the NFT (`Nfts.image`).
 */
export type Nft = {
  /** The network's `key`. */
  network: string;
  /** Lower case. */
  contract: string;
  /** In decimal. It can have 78 digits. */
  tokenId: string;
  standard: 'erc721' | 'erc1155';
  /** The public address that holds it, lower case. */
  owner: string;
  /** How many the address holds: "1" for an ERC-721. */
  count: string;
  /** The metadata's name. Null: it has none, or the metadata did not come. */
  name: string | null;
  /** The contract's `name()`. Null: it has none. */
  collection: string | null;
  /** The wallet has an image URL for it. False: the metadata has none, or did not come. */
  image: boolean;
  /** False: the metadata did not come yet. The wallet tries again at a later read. */
  metadata: boolean;
};

export type NftsState = {
  /** In the order that they came. */
  nfts: Nft[];
  /** Just after an unlock: the saved list is not here yet, so an empty list says nothing. It does not wait for a network. */
  loading: boolean;
  /** The list did not open: why, in words for the user. */
  error: string | null;
};

/** An NFT, on every address that holds it. */
export type NftId = Pick<Nft, 'network' | 'contract' | 'tokenId'>;

export type Nfts = Store<NftsState> & {
  /**
   * Reads the NFT on its network, and adds it when an address of the wallet holds it, also one that
   * the user hid: its entries, as the wallet read them. It fails with a message for the user: not a
   * contract of an NFT, an NFT that no address of the wallet holds, a token ID that is not a whole
   * number, a network that did not answer.
   */
  add(network: string, contract: string, tokenId: string): Promise<Nft[]>;
  /** The NFT leaves the list, on every address. It stays on the chain, and a later read does not bring it back. An `add` does. */
  hide(nft: NftId): Promise<void>;
  /** Reads again who holds each NFT, and the metadata that did not come. */
  refresh(): Promise<void>;
  /**
   * The NFT's image as a `data:image/…` URL that the wallet made, or null: it has none, or it did not
   * come. The page names the NFT, never a URL: the wallet reads the image, never the page.
   */
  image(nft: NftId): Promise<string | null>;
};

export type Activity = {
  id: string;
  /**
   * `approve`: a public address let a contract move a token (`amount` is the allowance): RAILGUN,
   * before a make private, or Permit2 and Uniswap's router, before a swap of a token (`approves`).
   * `nft`: a public address sent an NFT (`nft`) to `counterparty`; `amount` is how many, and `token` is null.
   */
  kind: 'send' | 'receive' | 'swap' | 'shield' | 'unshield' | 'approve' | 'site' | 'nft';
  /**
   * An NFT that the wallet sent. `name`: what the wallet called it at the send (its collection or its
   * name): the list does not have a sent NFT any more. The contract is never a `counterparty`.
   */
  nft?: { contract: string; tokenId: string; name: string };
  /** An approve: the transaction that it is the first step of. None: a make private. */
  approves?: 'shield' | 'swap';
  /**
   * A `site` transaction: the wallet sent it for a site, from the site's own address (`address`).
   * `origin`: that site, from the sites list (null: the list has no site of that address). `to`: the
   * receiver or the contract that it called (the wallet cannot tell which); null for a new contract
   * or a batch. `calls`: a batch of calls. It is never a `counterparty`: a contract must never be a
   * receiver that a form offers.
   */
  site?: { origin: string | null; to: string | null; calls: boolean };
  /** The balance that paid. For a `receive`: the balance that got it. A `shield` and an `approve` pay from the public one, an `unshield` from the private one. */
  side: Side;
  /**
   * An address or a name. Not for a swap or a move between the two balances. A `receive` into the
   * private balance: the sender's 0zk address as the sender wrote it, a claim that no one checked.
   * The receiver of a sent NFT: the forms do not offer it (`receiversOf` reads a `send` only).
   */
  counterparty?: string;
  /** A `receive` into the private balance: the sender's text, as the sender wrote it. Plain text, never markup. */
  memo?: string;
  /** It moved NFTs too, which the row does not show. */
  nfts?: true;
  /** The token's `address` on `network`: lower case, null for the native currency. */
  token: string | null;
  /** Decimal text in whole tokens. */
  amount: string;
  /** A swap's other side, on the same network. Only a swap has them. */
  toToken?: string | null;
  /**
   * What the swap gave. None: the wallet does not know it. The private history gives it for a private
   * swap in a block; the record of a public swap has what was sold only.
   */
  toAmount?: string;
  /** The value in US dollars at that time. Null: the wallet had no price for the token then. */
  usd: number | null;
  /** The `key` of the network that it is on. */
  network: string;
  /** The public address of the wallet that paid or received. Not for a transaction inside the private balance. */
  address?: string;
  /**
   * Milliseconds since 1970. Null: the time is not known (an old private note that the engine has
   * no time for). Such a row is not new: the lists show it last, as of an unknown time.
   */
  at: number | null;
  /** The transaction's hash. Null: a spend that a sponsor or a broadcaster sends, until a scan of the private balance finds it. */
  hash: string | null;
  /** `pending`: the network has it, and no block has it yet. `failed`: it failed on the chain, or the network dropped it. */
  status: 'pending' | 'confirmed' | 'failed';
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
/**
 * A payment to an address, from the private balance or from one public address. `max`: the user
 * chose "Max". A payment of the native currency from a public address pays its fee from the same
 * balance, so its review gives a smaller amount.
 */
export type SendDraft = Place & { from: Side; to: string; token: string | null; amount: string; max?: boolean };

/**
 * What the review of a payment or a move shows: the transaction as the wallet will send it, after
 * its checks and with the network's fee. The wallet keeps the transaction itself; `transfers.send`
 * sends it by `id`.
 */
export type Review = {
  id: string;
  /**
   * `send`: a payment from a public address. `transfer`: a payment from the private balance to a
   * private (0zk) address. `shield`: a make private. `unshield`: a make public, also a payment from
   * the private balance to a public address. `swap`: a swap, inside the private balance or inside
   * one public address (`swap` has its quote). `approve`: a first transaction of a make private or
   * of a public swap of a token: it lets RAILGUN (`to`), Permit2 or Uniswap's router move exactly
   * `amount` of it (0: it sets an old allowance to 0 first, as some tokens require). The make private
   * or the swap comes after it, with its own review. `nft`: the send of an NFT from the public
   * address that holds it (`amount` is how many).
   */
  kind: 'send' | 'approve' | 'shield' | 'unshield' | 'transfer' | 'swap' | 'nft';
  /**
   * The address that the transaction goes to: the receiver of a payment (for a name, the address
   * that it gave; a 0zk address for a `transfer`), the public address of a make public, RAILGUN's
   * contract, the contract that a swap goes through, or the contract that an approve lets move the token.
   */
  to: string;
  /**
   * The public address that pays the network fee: for a public payment or a make private, it pays
   * the amount too. For a spend of the private balance, the account that the wallet chose to pay the
   * fee, which the chain links to the spend. Null: no address of the wallet pays it (a sponsor does).
   */
  from: string | null;
  /** Decimal text in whole tokens: what leaves the source. For an `approve`, the allowance. */
  amount: string;
  /** The most that the network fee can be: decimal text in the network's native currency. Null: the wallet does not pay it (a sponsor does). */
  fee: string | null;
  /** RAILGUN's fee, in the token: it comes off `amount`, and the rest arrives. Null: none. */
  railgunFee: string | null;
  /** The transactions that are left, this one too: 1, or 2 or 3 when approves of a token come first. */
  left: number;
  /** An approve before a public swap: the name of the contract that it lets move the token (`to`). */
  spender?: string;
  /** A swap: what it gives. `amount` is what it sells, and `railgunFee` RAILGUN's fee on that. */
  swap?: SwapReview;
};

/** What the review of a swap shows of what the swap gives. Amounts are decimal text in whole `token` tokens. */
export type SwapReview = {
  /** The token that the swap buys: lower case, null for the native currency. */
  token: string | null;
  /** What runs the swap, by name: a swap service, or Uniswap. */
  service: string;
  /** What the route gives at the present rate. */
  quote: string;
  /** The least that the swap may give (the quote less the slippage): below it, the swap fails and nothing is swapped. */
  least: string;
  /** A private swap: RAILGUN's fee on what comes back into the private balance, in parts of 10 000. Null: none. */
  backFee: number | null;
  /** The least that arrives: `least` less RAILGUN's fee on the way back. */
  arrives: string;
};

/**
 * The error of a thing that the wallet offers and cannot do yet. A screen shows it in a toast
 * (`useFail`), not as a fault of the form.
 */
export class NotYet extends Error {}
/** A move of the user's own funds between the private balance and one public address. */
export type MoveDraft = Place & { to: Side; token: string | null; amount: string; max?: boolean };
/** A swap inside the private balance, or inside one public address. `from` is the token that it sells, `to` the one that it buys. */
export type SwapDraft = Place & { side: Side; from: string | null; to: string | null; amount: string; max?: boolean };

/**
 * The send of an NFT from the public address that holds it (`address`), which pays the network fee.
 * `to`: a 0x address or a name, never a private address. `amount`: how many, a whole number ("1" for
 * an ERC-721). `name`: what the screens call it while it runs, as the list loses it after the send.
 */
export type NftSendDraft = Place & { to: string; contract: string; tokenId: string; amount: string; name: string };

/** A transaction that the wallet runs: one of the four drafts, with its kind. Each one has a review first. */
export type Transfer = ({ kind: 'send' } & SendDraft) | ({ kind: 'move' } & MoveDraft) | ({ kind: 'swap' } & SwapDraft) | ({ kind: 'nft' } & NftSendDraft);

/** The one transaction that runs now, or the last one. */
export type TransferState = {
  /**
   * What runs now, or what ran last, with its network and its public address filled in. The user
   * can leave the screen of a transaction that runs: home shows it from this. Null before the first
   * one, and after `clear`.
   */
  draft: (Transfer & Required<Place>) | null;
  /**
   * `proving`: the private proof, on this device. `sending`: signed and on its way to the network.
   * `pending`: the network has it, and waits to put it in a block. `done`: in a block. A second
   * transaction can start only after `sending`.
   */
  phase: 'idle' | 'proving' | 'sending' | 'pending' | 'done' | 'failed';
  /** 0 to 1 while the proof is made. */
  progress: number | null;
  error: string | null;
  /**
   * `failed` with no clear answer: the transaction can still arrive. Its record has no hash,
   * and a scan of the private balance finds it. The screen must not say that nothing left the wallet, or offer to send it again at once.
   */
  unclear: boolean;
  /** The activity of the transaction, from `pending`. A failed one has it when it failed on the chain. */
  activity: Activity | null;
  /**
   * Not null: this transaction is an approve, a first step of a make private or of a public swap of a token (`draft`).
   * The allowance that it sets, in whole tokens: 0 sets an old allowance to 0 first. When it is
   * done, the next step is a new review of the same draft.
   */
  approve: string | null;
};

export type Transfers = Store<TransferState> & {
  /**
   * Checks a payment, a move or a swap, and gets its fees (and a swap's quote). Nothing is sent. It
   * fails with a message for the user: a `NotYet` for a transaction that the wallet cannot make yet.
   */
  review(draft: Transfer): Promise<Review>;
  /** Display only. A swap that needs an approval first may have no quote yet. */
  estimateSwap(draft: SwapDraft): Promise<SwapReview | null>;
  /** Display only. Never use a reverse result to select a recipient. */
  reverse(address: string, network: string): Promise<string | null>;
  /**
   * Sends the transaction of a review. It returns when the transaction starts, and fails when it
   * cannot start (a review that is not valid any more, another transaction on its way): the state
   * shows how it goes. One at a time.
   */
  send(review: string): Promise<void>;
  /** Back to `idle`, when the result has been seen. */
  clear(): void;
};

export type Wallet = {
  vault: Vault;
  /** What a lock would interrupt now, and the lock that waits for its end. */
  locker: Locker;
  /** The wallet's data after an unlock: `opening` while the session opens its databases, `error` when that failed. */
  session: Store<SessionState>;
  /** A new recovery phrase for the create flow. The vault keeps it only at `vault.create`. */
  newPhrase(): Promise<string>;
  walletName: WalletName;
  rpc: Rpc;
  accounts: Accounts;
  networks: Networks;
  portfolio: Portfolio;
  nfts: Nfts;
  /** Newest first. */
  activity: Store<Activity[]>;
  transfers: Transfers;
  sites: Sites;
  /** Only the mock has this: what the settings' developer part does. */
  mock?: {
    /** A sample site asks to connect, to sign, to send a transaction or a batch of calls, now. */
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
