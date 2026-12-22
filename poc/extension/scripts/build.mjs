// Builds the proof-of-concept extension into dist/.
import { cpSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { engineBuildOptions, noxFrameScript, nymBundlePath } from '@ender/engine/build';
import { wasmPath, workerBuildOptions } from '@ender/web-sqlite/build';

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
// `DIST`: another out folder, for a build with other RPCs (the e2e's fork of Sepolia).
const dist = process.env.DIST ?? join(app, 'dist');

const env = {};
const envFile = join(app, '.env');
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2];
  }
}
// Keyed RPCs, one for each RAILGUN network. A network with none uses its free RPCs.
const RPC_NAMES = ['ETHEREUM_RPC', 'ARBITRUM_RPC', 'POLYGON_RPC', 'BSC_RPC', 'SEPOLIA_RPC'];
const rpcs = Object.fromEntries(RPC_NAMES.map((name) => [`process.env.${name}`, JSON.stringify(process.env[name] ?? env[name] ?? '')]));
// A WalletConnect project ID (public, as in every wallet's bundle). With none, the core has no WalletConnect.
rpcs['process.env.WC_PROJECT_ID'] = JSON.stringify(process.env.WC_PROJECT_ID ?? env.WC_PROJECT_ID ?? '');
if (rpcs['process.env.SEPOLIA_RPC'] === '""') console.warn('SEPOLIA_RPC is not set: the engine cannot scan Sepolia.');

const engine = engineBuildOptions();
const web = { bundle: true, platform: 'browser', target: 'es2022', format: 'esm', outdir: dist, minify: true, logLevel: 'warning' };

rmSync(dist, { recursive: true, force: true });
cpSync(join(app, 'public'), dist, { recursive: true });
// The encrypted SQLite worker's WebAssembly. The offscreen document gives the worker its URL.
cpSync(wasmPath(), join(dist, 'mc-wa-sqlite.wasm'));
// Nox's sandbox page: the engine frame's policy refuses inline scripts, so the harness loads its
// iframe from this page (a manifest sandbox page, with its own policy).
cpSync(noxFrameScript(), join(dist, 'nox-frame.js'));
// Nym's worker: a file of the extension (not remote code), which the engine frame reads at the first `nym` mode.
cpSync(nymBundlePath(), join(dist, 'nym-worker.js'));

await Promise.all([
  // The core (the SDK), and the engine host in its frame.
  build({
    ...engine,
    entryPoints: { offscreen: join(app, 'src', 'offscreen.ts'), 'engine-frame': join(app, 'src', 'engine-frame.ts') },
    outdir: dist,
    define: { ...engine.define, ...rpcs },
  }),
  build({ ...workerBuildOptions(), outfile: join(dist, 'sql-worker.js') }),
  build({ ...web, entryPoints: { background: join(app, 'src', 'background.ts') } }),
  build({
    ...web,
    entryPoints: { sidepanel: join(app, 'src', 'sidepanel.tsx') },
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
  }),
]);
console.log('built dist/');
