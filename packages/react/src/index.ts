import { useSyncExternalStore } from 'react';
import type { BalancesState, Store } from '@ender/sdk';

/** Renders on each change of an SDK store: a service in the same process, or a proxy over a port. */
export const useStore = <S>(store: Store<S>): S => useSyncExternalStore(store.subscribe, store.getState, store.getState);

export const useBalances = (store: Store<BalancesState>): BalancesState => useStore(store);
