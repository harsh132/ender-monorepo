import { encodeBase64 } from 'ethers';

import type { Store } from './ports';
import type { WalletService } from './session';
import type { TransportService } from './transport';

/**
 * Sites' icons (a WalletConnect site's metadata, a connect's `iconUri`): Canon's `core/icons.ts`. The
 * URL is the site's choice, so a UI that loads it tells that server the device's IP. The SDK fetches
 * it once through the transport (Nox in `nox` mode) and gives the UI a `data:` URL. Only an https or
 * a `data:` image, at most `MAX_BYTES`. Forgotten at each lock: the icons are of the sites that the
 * user opened.
 */

export type IconsState = {
  /** By the site's icon URL: the image as a `data:` URL. */
  icons: Record<string, string>;
};

export type IconsService = Store<IconsState> &
  WalletService & {
    /** The icon if it is here; else null, and a first call fetches it (`icons` changes when it comes). */
    icon(url: string | null | undefined): string | null;
  };

const MAX_BYTES = 256_000;

export const createIcons = ({ transport }: { transport: Pick<TransportService, 'fetchBytes'> }): IconsService => {
  let state: IconsState = { icons: {} };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<IconsState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };
  /** URLs asked for in this unlock (fetched, failed or on the way): each one once. */
  let asked = new Set<string>();
  let generation = 0;

  const show = (url: string, data: string, mine: number) => {
    if (mine === generation) set({ icons: { ...state.icons, [url]: data } });
  };

  const load = async (url: string, mine: number): Promise<void> => {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return;
    }
    if (u.protocol === 'data:') {
      if (/^data:image\/[a-z0-9.+-]+(;base64)?,/i.test(url) && url.length <= MAX_BYTES * 1.4) show(url, url, mine);
      return;
    }
    if (u.protocol !== 'https:') return;
    const res = await transport.fetchBytes(url);
    const type = res.type.split(';')[0]!.trim().toLowerCase();
    if (res.status < 200 || res.status > 299 || !/^image\/[a-z0-9.+-]+$/.test(type)) return;
    if (res.bytes.length === 0 || res.bytes.length > MAX_BYTES) return;
    show(url, `data:${type};base64,${encodeBase64(res.bytes)}`, mine);
  };

  return {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open: async () => {},
    close: () => {
      generation++;
      asked = new Set();
      set({ icons: {} });
    },
    icon: (url) => {
      if (!url) return null;
      const hit = state.icons[url];
      if (hit) return hit;
      if (!asked.has(url)) {
        asked.add(url);
        // A missing icon is cosmetic: the UI shows the site's initials.
        void load(url, generation).catch(() => {});
      }
      return null;
    },
  };
};
