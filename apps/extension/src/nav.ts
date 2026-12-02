/**
 * Where the unlocked wallet is: one of the three views of the dock, with a stack of screens above
 * it. The side panel has no address bar, so this is all the routing.
 */
import { createContext, useContext } from 'react';

import type { SendDraft, Side } from './wallet';

/** A view of the dock. */
export type View = 'home' | 'public' | 'settings';

/** A screen above the views. */
export type Route =
  | { name: 'receive' }
  /** `from`: the owner that pays, the private balance or a public address. `again`: a whole payment, to check and send again. */
  | { name: 'send'; token?: string; to?: string; from?: string; again?: SendDraft }
  /** The transaction that runs, or its result. */
  | { name: 'transfer' }
  | { name: 'move'; to: Side; token?: string }
  | { name: 'swap'; from?: string }
  | { name: 'activity-detail'; id: string }
  | { name: 'accounts' }
  | { name: 'networks' }
  | { name: 'sites' }
  | { name: 'security' };

export type Nav = {
  /** Opens a new screen on top of the present one, which keeps its state below. */
  go(route: Route): void;
  /** Closes the present screen. The one below shows as the user left it. */
  back(): void;
  /** Leaves every screen: home, or home with one screen on it. */
  home(then?: Route): void;
};

export const NavContext = createContext<Nav | null>(null);

export const useNav = (): Nav => {
  const nav = useContext(NavContext);
  if (!nav) throw new Error('No navigation above this component.');
  return nav;
};
