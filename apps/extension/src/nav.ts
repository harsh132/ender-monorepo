/** Where the unlocked wallet is: a stack of screens. The side panel has no address bar, so this is all the routing. */
import { createContext, useContext } from 'react';

import type { Side } from './wallet';

export type Route =
  | { name: 'home' }
  | { name: 'receive' }
  | { name: 'send'; token?: string }
  | { name: 'move'; to: Side; token?: string }
  | { name: 'swap'; from?: string }
  | { name: 'token'; symbol: string }
  | { name: 'activity' }
  | { name: 'activity-detail'; id: string }
  | { name: 'settings' }
  | { name: 'accounts' }
  | { name: 'networks' }
  | { name: 'sites' }
  | { name: 'security' };

export type Nav = {
  /** Opens a new screen on top of the present one, which keeps its state below. */
  go(route: Route): void;
  /** Closes the present screen. The one below shows as the user left it. */
  back(): void;
  /** Leaves every screen: a new home, or a new home with one screen on it. */
  home(then?: Route): void;
};

export const NavContext = createContext<Nav | null>(null);

export const useNav = (): Nav => {
  const nav = useContext(NavContext);
  if (!nav) throw new Error('No navigation above this component.');
  return nav;
};
