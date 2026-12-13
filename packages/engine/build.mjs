// esbuild settings for any bundle that holds the RAILGUN engine: the mobile engine WebView
// document and the extension's offscreen document. From Canon's `scripts/build.mjs`, which
// Ender's `build-engine-html.mjs` started.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const shims = join(here, 'src', 'shims');

/** A package's folder: the first `node_modules/<name>` from this package up. */
const pkg = (name) => {
  for (let dir = here; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return candidate;
    if (dirname(dir) === dir) throw new Error(`${name} is not installed`);
  }
};

const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const NODE_ONLY = [
  'http', 'https', 'http2', 'zlib', 'net', 'tls', 'dns', 'fs', 'readline', 'child_process',
  'worker_threads', 'cluster', 'dgram', 'module', 'perf_hooks', 'v8', 'vm', 'tty', 'url',
  'querystring', 'os', 'constants', 'fs/promises', 'util/types', 'async_hooks',
];

const aliases = () => ({
  crypto: join(shims, 'node-crypto.js'),
  stream: join(pkg('stream-browserify'), 'index.js'),
  path: join(pkg('path-browserify'), 'index.js'),
  buffer: join(pkg('buffer'), 'index.js'),
  // The graph client swallows a resolution miss here, and quick sync silently returns nothing.
  '@graphql-mesh/cross-helpers': join(pkg('@graphql-mesh/cross-helpers'), 'browser.js'),
  // One copy each: RAILGUN require()s these, and esbuild would otherwise bundle the CJS and
  // ESM builds side by side.
  ethers: join(pkg('ethers'), 'lib.esm', 'index.js'),
  axios: join(pkg('axios'), 'index.js'),
});

// The two wasm-bindgen packages fetch their .wasm from import.meta.url, and the engine
// silently falls back to a JS Poseidon about 30 times slower if that fails. Inline the bytes.
const wasmPackages = () => ({
  '@railgun-community/poseidon-hash-wasm': {
    esm: join(pkg('@railgun-community/poseidon-hash-wasm'), 'index.mjs'),
    wasm: join(pkg('@railgun-community/poseidon-hash-wasm'), 'pkg-esm', 'poseidon_hash_wasm_bg.wasm'),
    exports: ['poseidon', 'poseidonHex', 'initSync'],
  },
  '@railgun-community/curve25519-scalarmult-wasm': {
    esm: join(pkg('@railgun-community/curve25519-scalarmult-wasm'), 'pkg-esm', 'curve25519_scalarmult_wasm.js'),
    wasm: join(pkg('@railgun-community/curve25519-scalarmult-wasm'), 'pkg-esm', 'curve25519_scalarmult_wasm_bg.wasm'),
    exports: ['scalarMultiply', 'initSync'],
  },
});

const wasmWrapper = ({ esm, wasm, exports }) => `
import __init, { ${exports.join(', ')} } from ${JSON.stringify(esm)};
const __b64 = ${JSON.stringify(readFileSync(wasm).toString('base64'))};
const __bytes = () => Uint8Array.from(atob(__b64), (c) => c.charCodeAt(0));
export { ${exports.join(', ')} };
export default () => __init(__bytes());
`;

// RAILGUN's QuickSync, patched at build. Each patch fails the build if its code moves.
// - Quick sync pages are 13 MB against a hard-coded 20 s budget, too short on a phone. Raise it.
// - The V2 events and the TXIDs come from Ender's R2 copy first (`src/quick-sync-r2.ts`).
const r2 = JSON.stringify(join(here, 'src', 'quick-sync-r2.ts'));
const QUICK_SYNC_PATCHES = [
  [/quick-sync[\\/]graph-query\.js$/, ", 20000, new Error('Timeout querying Graph", ", 300000, new Error('Timeout querying Graph"],
  [
    /quick-sync[\\/]V2[\\/]quick-sync-events-graph-v2\.js$/,
    'const sdk = getBuiltGraphSDK(network.name);\n    const nullifiers',
    `const sdk = await require(${r2}).r2EventsSdk(chain, Number(startingBlock), () => getBuiltGraphSDK(network.name));\n    const nullifiers`,
  ],
  [
    /railgun-txids[\\/]railgun-txid-sync-graph-v2\.js$/,
    'const sdk = getBuiltGraphSDK(network.name);\n    const railgunTransactions = (await (0, shared_models_1.promiseTimeout)(',
    `const sdk = await require(${r2}).r2TxidsSdk(chain, latestGraphID, () => getBuiltGraphSDK(network.name));\n    const railgunTransactions = (await (0, shared_models_1.promiseTimeout)(`,
  ],
  // Base's own QuickSync, which the wallet SDK has from 11.3.5 on.
  [
    /quick-sync[\\/]V2[\\/]quick-sync-events-rainder-v2\.js$/,
    '= projectBlocks(await queryBlocks(startingBlock));',
    `= await require(${r2}).r2BaseEvents(Number(startingBlock), async () => projectBlocks(await queryBlocks(startingBlock)));`,
  ],
];
const quickSyncPlugin = {
  name: 'quick-sync',
  setup(b) {
    for (const [filter, needle, replacement] of QUICK_SYNC_PATCHES) {
      b.onLoad({ filter }, (args) => {
        const src = readFileSync(args.path, 'utf8');
        if (!src.includes(needle)) throw new Error(`quick-sync patch moved in ${args.path}`);
        return { contents: src.replace(needle, replacement), loader: 'js' };
      });
    }
  },
};

const shimPlugin = () => {
  const ALIASES = aliases();
  const WASM = wasmPackages();
  return {
    name: 'node-shims',
    setup(b) {
      const empty = join(shims, 'node-empty.js');
      const names = [...Object.keys(ALIASES), ...NODE_ONLY];
      b.onResolve({ filter: new RegExp(`^(${names.map(reEscape).join('|')})$`) }, (a) => ({ path: ALIASES[a.path] ?? empty }));
      b.onResolve({ filter: /^node:/ }, (a) => ({ path: ALIASES[a.path.slice(5)] ?? empty }));
      b.onResolve({ filter: new RegExp(`^(${Object.keys(WASM).map(reEscape).join('|')})$`) }, (a) => ({
        path: a.path,
        namespace: 'wasm-inline',
      }));
      b.onLoad({ filter: /.*/, namespace: 'wasm-inline' }, (a) => ({
        contents: wasmWrapper(WASM[a.path]),
        resolveDir: here,
        loader: 'js',
      }));
    },
  };
};

/** The Nox harness's sandbox script (`@anon-rpc/browser-harness/iframe-boot.js`), for a host whose policy refuses inline scripts: it serves it as a page of its own. */
export const noxFrameScript = () => join(pkg('@anon-rpc/browser-harness'), 'dist', 'iframe-boot.js');

/** The Nox worker's code (`@hisoka-io/anon-rpc-worker`). */
export const noxBundlePath = () => join(pkg('@hisoka-io/anon-rpc-worker'), 'dist', 'anon-rpc-worker.js');

/** Nym's worker code (`@nymproject/anon-rpc-worker`, 18.6 MB): a file of the app, loaded at the first `nym` mode. */
export const nymBundlePath = () => join(pkg('@nymproject/anon-rpc-worker'), 'dist', 'nym-anon-rpc-worker.js');

/**
 * esbuild options for a browser bundle that holds the engine. Spread into `build()`. `noxInline`:
 * the Nox worker's code in the bundle (1.8 MB). The mobile WebView loads no document above about
 * 14 MB, so there the app sends the code after the load (`createEngineHost`'s `noxBundle`).
 */
/** The modules that the late Waku bundle takes from the engine document, as the host exposes them (`__enderModules`). */
const HOST_MODULES = ['@railgun-community/wallet', '@railgun-community/shared-models', 'ethers'];

/**
 * esbuild options for the late bundle of RAILGUN's broadcaster client (`src/waku-bundle.ts`), for a
 * host whose engine document has no room for it (`engineBuildOptions({ wakuInline: false })`). The
 * RAILGUN wallet, its shared models and ethers come from the engine document: a second copy would
 * have no wallet loaded.
 */
export const wakuBundleOptions = ({ dev = false } = {}) => {
  const base = engineBuildOptions({ dev });
  const hostModules = {
    name: 'host-modules',
    setup(b) {
      b.onResolve({ filter: new RegExp(`^(${HOST_MODULES.map(reEscape).join('|')})$`) }, (a) => ({ path: a.path, namespace: 'host-module' }));
      b.onLoad({ filter: /.*/, namespace: 'host-module' }, (a) => ({ contents: `module.exports = globalThis.__enderModules[${JSON.stringify(a.path)}];`, loader: 'js' }));
    },
  };
  return { ...base, entryPoints: [join(here, 'src', 'waku-bundle.ts')], plugins: [hostModules, ...base.plugins] };
};

export const engineBuildOptions = ({ dev = false, noxInline = true, wakuInline = true } = {}) => ({
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  define: {
    'process.env.NODE_ENV': JSON.stringify(dev ? 'development' : 'production'),
    // A test build on a local fork (the extension's fork e2e): no proof-of-innocence checks. Never for a real network.
    'process.env.ENDER_FORK': JSON.stringify(process.env.ENDER_FORK === '1' ? '1' : ''),
    // Nox's worker, packaged: its keccak must equal the specifier's `workerHash()` (`src/nox.ts`).
    __NOX_BUNDLE__: noxInline ? JSON.stringify(readFileSync(noxBundlePath(), 'utf8')) : 'null',
    // RAILGUN's broadcaster client in the bundle (about 2 MB), or sent after the load (`src/waku.ts`).
    __WAKU_INLINE__: JSON.stringify(wakuInline),
    global: 'globalThis',
    // An IIFE has no import.meta. Only the wasm-bindgen branch that the wrapper bypasses reads it.
    'import.meta.url': '"about:blank"',
  },
  inject: [join(shims, 'inject.js')],
  plugins: [quickSyncPlugin, shimPlugin()],
  mainFields: ['browser', 'module', 'main'],
  conditions: ['browser'],
  minify: !dev,
  legalComments: 'none',
  logLevel: 'warning',
});
