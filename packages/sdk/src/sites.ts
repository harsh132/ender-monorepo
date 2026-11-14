import { HDNodeWallet, keccak256, toUtf8Bytes } from 'ethers';

import type { SharedSql } from './db';
import { accountPath, normaliseMnemonic } from './keys';
import type { Store } from './ports';
import type { WalletService } from './session';

/**
 * A public address for each site (Canon's site addresses, on Ender's `dapps` table from
 * `src/lib/walletconnect/dapp-bindings.ts` in ender-wallet). Two sites cannot tell that one person
 * uses both by the address that each one got.
 *
 * A site's address is at RAILGUN's path for app accounts, `m/44'/60'/1984'/7702'/0'/<purpose>'/<i>'`:
 * chain 0 (one address on every network), and the site's own purpose, so a restored phrase gives a
 * site the same address again, with no saved list. These addresses are not in the address book.
 */

/**
 * What the site's origin was checked against when it connected, as it stood then. `VALID`,
 * `INVALID`, `SCAM` and `UNKNOWN`: WalletConnect's Verify API (`UNKNOWN` is the usual answer, not a
 * warning: most dapps register no domain). `BROWSER`: the browser gave the origin (an injected provider).
 */
export type Verification = 'VALID' | 'UNKNOWN' | 'INVALID' | 'SCAM' | 'BROWSER';

const VERIFICATIONS: readonly Verification[] = ['VALID', 'UNKNOWN', 'INVALID', 'SCAM', 'BROWSER'];

export type Site = {
  /** The site's key (`siteKey`), e.g. `app.uniswap.org`. */
  origin: string;
  /** Lower case. */
  address: string;
  /** As the site gave them. Not checked: show them as the site's words. */
  name: string | null;
  iconUri: string | null;
  verification: Verification;
  /** False after a disconnect: the site keeps its address, and gets it again at its next connect. */
  connected: boolean;
  firstSeenAt: number;
  lastSeenAt: number;
};

export type SitesState = {
  phase: 'locked' | 'opening' | 'ready' | 'error';
  /** Newest contact first; disconnected sites too. */
  sites: Site[];
  error: string | null;
};

export type SitesService = Store<SitesState> &
  WalletService & {
    /**
     * The address that a site has, or would get at its `connect`, with no write: for the request
     * that asks the user. Null for a URL that names no site.
     */
    preview(url: string): { origin: string; address: string; known: boolean } | null;
    /**
     * After the user approves: binds the site to its address (a new one at its first contact), or
     * connects it again with the same one. The name, the icon, the verification and the time change.
     */
    connect(url: string, meta: { name?: string | null; iconUri?: string | null; verification: Verification }): Promise<Site>;
    /** The site no longer gets its address; it keeps it for its next connect. */
    disconnect(origin: string): Promise<void>;
    /** The key of a connected site's address, for a flow that signs. Only while open. A proxy for a page must not give this method. */
    signer(origin: string): HDNodeWallet;
  };

/**
 * A site's identity: its full host, with its port and, on an IPFS path gateway, its content ID.
 * Split by default, merge nothing: merging two sites gives them a shared address; splitting one
 * only costs a second address. `https` is left out. Null for a URL that names no site. From Canon's
 * `dapp-origin.ts`.
 */
export const siteKey = (url: string | null | undefined): string | null => {
  if (!url) return null;
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  const scheme = u.protocol.replace(':', '').toLowerCase();
  if (scheme === 'ipfs' || scheme === 'ipns') {
    const id = u.hostname || u.pathname.replace(/^\/*/, '').split('/')[0] || '';
    return id ? `${scheme}://${id}` : null;
  }
  const host = u.hostname.toLowerCase();
  if (!host) return null;
  const defaultPort = (scheme === 'https' && u.port === '443') || (scheme === 'http' && u.port === '80');
  const port = u.port && !defaultPort ? `:${u.port}` : '';
  const base = `${scheme === 'https' ? '' : `${scheme}://`}${host}${port}`;
  const [first, second] = u.pathname.split('/').filter(Boolean);
  if ((first === 'ipfs' || first === 'ipns') && second && /^[A-Za-z0-9][A-Za-z0-9._-]{3,127}$/.test(second)) return `${base}/${first}/${second}`;
  return base;
};

/** The site's purpose: keccak256 of its key, the first 4 bytes, top bit cleared for a hardened step. From Canon. */
const purposeOf = (key: string): number => Number.parseInt(keccak256(toUtf8Bytes(key)).slice(2, 10), 16) & 0x7fffffff;

/** RAILGUN's layout for app accounts, chain 0. */
const sitePath = (key: string, index: number): string => `m/44'/60'/1984'/7702'/0'/${purposeOf(key)}'/${index}'`;
const SITE_PATH = "m/44'/60'/1984'/7702'/";

type Row = {
  origin: string;
  wallet_address: string;
  name: string | null;
  icon_uri: string | null;
  verification: string;
  first_seen_at: number;
  last_seen_at: number;
  dapp_metadata: string;
  wallet_metadata: string;
  derivation_index: number | null;
};

const json = (text: string): Record<string, unknown> => {
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

/** A site's words, cut to a size that a screen can show. */
const clip = (text: string | null | undefined, max: number): string | null => (text ? text.slice(0, max) : null);

export const createSites = (): SitesService => {
  let state: SitesState = { phase: 'locked', sites: [], error: null };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<SitesState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };

  /**
   * The open wallet. `taken`: every address that has no index on the standard path, so a site
   * address once given (also one whose site was bound before) is never given to another site.
   * `paths`: by origin, the path of the site's address.
   */
  type Session = { db: SharedSql; root: HDNodeWallet; taken: Set<string>; paths: Map<string, string> };
  let session: Session | null = null;
  // One change at a time: two first contacts must not take the same address.
  let queue: Promise<unknown> = Promise.resolve();

  const change = <T>(job: (s: Session) => Promise<T>): Promise<T> => {
    const s = session;
    if (!s) return Promise.reject(new Error('Unlock the wallet first.'));
    const done = queue.then(() => {
      if (session !== s || state.phase !== 'ready') throw new Error('The sites are not open.');
      return job(s);
    });
    queue = done.catch(() => {});
    return done;
  };

  /** The lowest index of the site's purpose whose address no row has. A collision of two purposes takes the next one. */
  const fresh = (s: Session, key: string): { path: string; address: string } => {
    for (let i = 0; ; i++) {
      const path = sitePath(key, i);
      const address = s.root.derivePath(path).address.toLowerCase();
      if (!s.taken.has(address)) return { path, address };
    }
  };

  const show = (s: Session, sites: Site[]): void => {
    if (session === s) set({ sites: [...sites].sort((a, b) => b.lastSeenAt - a.lastSeenAt) });
  };

  return {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open: async (db, phrase) => {
      const s: Session = { db, root: HDNodeWallet.fromPhrase(normaliseMnemonic(phrase), undefined, 'm'), taken: new Set(), paths: new Map() };
      session = s;
      set({ phase: 'opening', sites: [], error: null });
      try {
        const [rows, taken] = await Promise.all([
          db.all<Row>(
            `SELECT d.origin, d.wallet_address, d.name, d.icon_uri, d.verification, d.first_seen_at, d.last_seen_at,
                    d.metadata AS dapp_metadata, w.metadata AS wallet_metadata, w.derivation_index
               FROM dapps d JOIN wallets w ON w.address = d.wallet_address`,
          ),
          db.all<{ address: string }>(`SELECT address FROM wallets WHERE kind = 'public' AND derivation_index IS NULL`),
        ]);
        if (session !== s) return;
        for (const t of taken) s.taken.add(t.address);
        const sites: Site[] = [];
        for (const r of rows) {
          // The key of the bound address: a site path, or the standard path of an address-book row
          // (a binding that an earlier build made). A binding with neither stays, with its address,
          // and has no signer: a reconnect must never give the site another address.
          const meta = json(r.wallet_metadata).path;
          const path = typeof meta === 'string' && meta.startsWith(SITE_PATH) ? meta : r.derivation_index != null ? accountPath(r.derivation_index) : null;
          if (path) s.paths.set(r.origin, path);
          sites.push({
            origin: r.origin,
            address: r.wallet_address,
            name: r.name,
            iconUri: r.icon_uri,
            // A verification that this build does not know is one that it has not checked.
            verification: VERIFICATIONS.includes(r.verification as Verification) ? (r.verification as Verification) : 'UNKNOWN',
            connected: json(r.dapp_metadata).connected !== false,
            firstSeenAt: r.first_seen_at,
            lastSeenAt: r.last_seen_at,
          });
        }
        // One change: a subscriber must not see `ready` with no sites (WalletConnect's held requests run then).
        set({ phase: 'ready', sites: [...sites].sort((a, b) => b.lastSeenAt - a.lastSeenAt) });
      } catch (e) {
        if (session === s) set({ phase: 'error', error: `The sites did not open: ${e instanceof Error ? e.message : String(e)}` });
      }
    },
    close: () => {
      session = null;
      set({ phase: 'locked', sites: [], error: null });
      return queue.then(() => {});
    },
    preview: (url) => {
      const s = session;
      const origin = siteKey(url);
      if (!s || state.phase !== 'ready' || !origin) return null;
      const known = state.sites.find((x) => x.origin === origin);
      return known ? { origin, address: known.address, known: true } : { origin, address: fresh(s, origin).address, known: false };
    },
    connect: (url, meta) =>
      change(async (s) => {
        const origin = siteKey(url);
        if (!origin) throw new Error('That is not a site.');
        if (!VERIFICATIONS.includes(meta.verification)) throw new Error('That is not a verification.');
        const now = Date.now();
        const known = state.sites.find((x) => x.origin === origin);
        const name = clip(meta.name, 100);
        const iconUri = clip(meta.iconUri, 2048);
        // The address of a known site never changes: the site would see a stranger, and what the user
        // sent to it would be at an address that it no longer knows.
        const at = known ? null : fresh(s, origin);
        const address = known?.address ?? at!.address;
        await s.db.transaction(async (tx) => {
          if (at) {
            // Auto-shield off: a sweep into the private balance is a transaction that the user did not ask for.
            await tx.run(
              `INSERT INTO wallets (address, kind, derivation_index, label, auto_shield, created_at, archived_at, metadata)
               VALUES (?, 'public', NULL, ?, 0, ?, NULL, ?)`,
              [address, origin, now, JSON.stringify({ path: at.path, site: origin })],
            );
          }
          await tx.run(
            `INSERT INTO dapps (origin, wallet_address, name, icon_uri, verification, first_seen_at, last_seen_at, metadata)
             VALUES (?, ?, ?, ?, ?, ?, ?, '{"connected":true}')
             ON CONFLICT(origin) DO UPDATE SET
               name = excluded.name, icon_uri = excluded.icon_uri, verification = excluded.verification,
               last_seen_at = excluded.last_seen_at, metadata = excluded.metadata`,
            [origin, address, name, iconUri, meta.verification, now, now],
          );
        });
        if (at) {
          s.taken.add(address);
          s.paths.set(origin, at.path);
        }
        const site: Site = { origin, address, name, iconUri, verification: meta.verification, connected: true, firstSeenAt: known?.firstSeenAt ?? now, lastSeenAt: now };
        show(s, [site, ...state.sites.filter((x) => x.origin !== origin)]);
        return site;
      }),
    disconnect: (origin) =>
      change(async (s) => {
        if (!state.sites.some((x) => x.origin === origin)) throw new Error('That site is not connected.');
        await s.db.run(`UPDATE dapps SET metadata = '{"connected":false}' WHERE origin = ?`, [origin]);
        show(s, state.sites.map((x) => (x.origin === origin ? { ...x, connected: false } : x)));
      }),
    signer: (origin) => {
      const s = session;
      if (!s) throw new Error('Unlock the wallet first.');
      const path = s.paths.get(origin);
      if (!state.sites.find((x) => x.origin === origin)?.connected) throw new Error('That site is not connected.');
      if (!path) throw new Error("This wallet has no key for that site's address.");
      return s.root.derivePath(path);
    },
  };
};
