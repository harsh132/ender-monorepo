import type * as Client from '@railgun-community/waku-broadcaster-client-web';

/** The Waku client's parts that the host uses. */
export type WakuClient = Pick<typeof Client, 'WakuBroadcasterClient' | 'BroadcasterTransaction'>;

/** True in a build that holds the client (the extension); false where the app sends it after the load (the phone). */
declare const __WAKU_INLINE__: boolean;

/**
 * RAILGUN's broadcaster client (Waku, about 2 MB): in the build, or from `late`, a bundle that the app
 * sends after the load (the phone's WebView loads no document above about 14 MB, as for Nox). The late
 * bundle (`waku-bundle.ts`) uses this document's RAILGUN wallet, shared models and ethers.
 */
export const loadWaku = async (late?: Promise<string>): Promise<WakuClient> => {
  if (__WAKU_INLINE__) return import('@railgun-community/waku-broadcaster-client-web');
  if (!late) throw new Error('This engine has no broadcaster client.');
  const code = await late;
  new Function(code)();
  const got = (globalThis as { __enderWaku?: WakuClient }).__enderWaku;
  if (!got) throw new Error('The broadcaster client did not load.');
  return got;
};
