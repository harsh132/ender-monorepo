/**
 * RAILGUN's proving files (vkey, zkey and wasm of a circuit) from Ender's R2 copy, and from RAILGUN's
 * public gateway when the copy fails. The gateway can need minutes for one file, and RAILGUN gives a
 * circuit 45 s, so a first private payment failed. The build patches RAILGUN's downloader
 * (`../build.mjs`): its own code still opens, checks and stores each file, so a wrong file of the
 * copy counts as a failure too. `scripts/circuits-export.mjs` makes the copy.
 */
import { getOnce } from './quick-sync-r2';
import VKEY_HASHES from './vkey-hashes.json';

const GATEWAY = 'https://ipfs-lb.com/ipfs/';
/** The paths are the gateway's, with their IPFS hash. */
const COPY = 'https://sync.ender.money/circuits/';

/** The part of axios that the downloader uses. A download has no limit while its bytes come. */
type Source = { get: (url: string, options: { responseType: string }) => Promise<{ data: string | ArrayBuffer }> };
const source = (base: string): Source => ({
  get: async (url, { responseType }) => {
    if (!url.startsWith(GATEWAY)) throw new Error(`not a proving file of RAILGUN's gateway: ${url}`);
    const file = await getOnce(base + url.slice(GATEWAY.length));
    return { data: responseType === 'text' ? await file.text() : await file.arrayBuffer() };
  },
});

/** `download` with the copy, then with RAILGUN's gateway. */
export const fromEach = async <T>(download: (from: Source) => Promise<T>): Promise<T> => {
  try {
    return await download(source(COPY));
  } catch (err) {
    console.warn(`proving file: ${String(err)}; asking RAILGUN's gateway`);
    return download(source(GATEWAY));
  }
};

/** RAILGUN has no hash for a vkey, and a wrong one, once stored, refuses each proof of its circuit. */
export const isRightVkey = async (vkey: string, variant: string): Promise<boolean> => {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(vkey)));
  return Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('') === (VKEY_HASHES as Record<string, string>)[variant];
};
