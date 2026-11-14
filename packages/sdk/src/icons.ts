import { decodeBase64, encodeBase64, toUtf8Bytes } from 'ethers';

import type { Store } from './ports';
import type { WalletService } from './session';
import type { TransportService } from './transport';

/**
 * Sites' icons (a WalletConnect site's metadata, a connect's `iconUri`): Canon's `core/icons.ts`. The
 * URL is the site's choice, so a UI that loads it tells that server the device's IP. The SDK fetches
 * it once through the transport (Nox in `nox` mode) and gives the UI a `data:` URL. Only an https or
 * a `data:` image, at most `maxBytes` (256 KB; NFTs' images: more). Forgotten at each lock: the icons are
 * of the sites that the user opened.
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

/**
 * A host on this device or its network (localhost, a loopback, a private or link-local address): a
 * site's icon URL must not make the device ask it.
 */
export const isLocalHost = (host: string): boolean => {
  // `localhost.` is `localhost`: a DNS name may end in a dot.
  const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h === '0.0.0.0' || h === '::' || h === '::1') return true;
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  // An IPv6 literal: unique-local (fc00::/7), link-local (fe80::/10), or an IPv4 inside one (::ffff:a.b.c.d).
  if (!h.includes(':')) return false;
  return /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || /^::ffff:/.test(h);
};

/** The bytes of a `data:` URL's payload (base64, or percent-encoded text), or null when it cannot be read. */
const dataBytes = (url: string): number | null => {
  const comma = url.indexOf(',');
  if (comma < 0) return null;
  const payload = url.slice(comma + 1);
  try {
    return /;base64$/i.test(url.slice(0, comma)) ? decodeBase64(payload).length : toUtf8Bytes(decodeURIComponent(payload)).length;
  } catch {
    return null;
  }
};

export const createIcons = ({ transport, maxBytes = MAX_BYTES }: { transport: Pick<TransportService, 'fetchBytes'>; maxBytes?: number }): IconsService => {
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
      // Its own size, decoded (the URL's length is not: base64 is longer, and text shorter).
      const size = /^data:image\/[a-z0-9.+-]+(;base64)?,/i.test(url) ? dataBytes(url) : null;
      if (size !== null && size > 0 && size <= maxBytes) show(url, url, mine);
      return;
    }
    if (u.protocol !== 'https:' || isLocalHost(u.hostname)) return;
    const res = await transport.fetchBytes(url, maxBytes);
    const type = res.type.split(';')[0]!.trim().toLowerCase();
    if (res.status < 200 || res.status > 299 || !/^image\/[a-z0-9.+-]+$/.test(type)) return;
    if (res.bytes.length === 0 || res.bytes.length > maxBytes) return;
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
