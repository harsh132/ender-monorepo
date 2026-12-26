/**
 * Where the unlocked wallet is: one of the three views of the dock, with a stack of screens above
 * it, and the sheets over them. The side panel has no address bar, so this is all the routing.
 */
import { createContext, useContext } from 'react';

import type { MoveDraft, Network, NftSendDraft, SendDraft, Side, SwapDraft } from './wallet';
import type { DirectoryNetwork } from './network-directory';

/** A view of the dock. */
export type View = 'home' | 'public' | 'settings';

/** A screen above the views. */
export type Route =
  /** `address`: the address that the screen shows first, the private one or a public one. */
  | { name: 'receive'; address?: string }
  /** Where the funds are now, then the address that can take them. */
  | { name: 'add-funds' }
  /**
   * `token`: an asset, by its `assetKey`. `from`: the owner that pays, the private balance or a public
   * address. `again`: a whole payment, to check and send again.
   */
  | { name: 'send'; token?: string; to?: string; from?: string; again?: SendDraft }
  /** The transaction that runs, or its result. */
  | { name: 'transfer' }
  /**
   * `token`: an `assetKey`. `address`: the public address of the move, the one that pays or the one that receives.
   * `only`: this token (`assetKey`) on this network, with this public address, and no other in its place.
   */
  | { name: 'move'; to: Side; token?: string; address?: string; only?: { token: string; network: string; address: string }; again?: MoveDraft }
  /** `from`: the asset to pay, by its `assetKey`. */
  | { name: 'swap'; from?: string; again?: SwapDraft }
  | { name: 'networks' }
  | { name: 'add-network'; preset?: DirectoryNetwork; edit?: Network }
  /** The tokens that are not built in. */
  | { name: 'tokens' }
  /** `network`: the network that the form starts with. */
  | { name: 'add-token'; network?: string }
  /** `network`: the network that the form starts with. */
  | { name: 'add-nft'; network?: string }
  /** `nft`: the NFT on the address that holds it (`entryKey`). `again`: a whole send, to check and send again. */
  | { name: 'send-nft'; nft?: string; again?: NftSendDraft }
  | { name: 'sites' }
  /** `phrase`: with the sheet that shows the recovery phrase open. */
  | { name: 'security'; phrase?: true };

/** What a row, a button or a result of the search opens. */
export type Target =
  | { screen: Route }
  | { view: View }
  /** The sheet of a token, by its `assetKey`: the token on every network. */
  | { token: string }
  /** The sheet of a group of the registry, by its ID: the assets in it that the wallet holds. */
  | { group: string }
  /** The sheet of an NFT on the address that holds it, by its `entryKey`. */
  | { nft: string }
  /** The sheet of an activity: its details. */
  | { activity: string }
  /** The sheet of a public address, on the view of the public addresses. */
  | { address: string }
  /** Home's tokens, on this network only. */
  | { network: string }
  /** A site, in a new tab. */
  | { url: string }
  | { lock: true };

export type Nav = {
  /** Opens a new screen on top of the present one, which keeps its state below. */
  go(route: Route): void;
  /** Closes the present screen. The one below shows as the user left it. */
  back(): void;
  /** Leaves every screen: home, or home with one screen on it. */
  home(then?: Route): void;
  /** Opens a target: a screen, a view, or a sheet over what shows now. */
  open(target: Target): void;
};

export const NavContext = createContext<Nav | null>(null);

export const useNav = (): Nav => {
  const nav = useContext(NavContext);
  if (!nav) throw new Error('No navigation above this component.');
  return nav;
};
