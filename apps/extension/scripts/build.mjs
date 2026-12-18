// Builds the extension into dist/. Load dist/ as an unpacked extension.
//   bun scripts/build.mjs          the wallet: the SDK in the core (the offscreen document)
//   bun scripts/build.mjs --mock   the mock wallet with sample data, into dist-mock/, for the smoke check
//   bun scripts/build.mjs --no-sponsor   the wallet with no sponsor: an account pays each network fee
//   bun scripts/build.mjs --web    the wallet in a page of a site (app.ender.money), into dist-web/: the
//                                  same screens and core, with no keyed RPC (its files are public)
//   bun scripts/build.mjs --web --mock   the web page with the mock wallet, into dist-web-mock/
// `DIST`: another out folder, for a build with other RPCs (the fork check's, `e2e-private.mjs`).
// `SPONSOR_URL` and `SPONSOR_CHAINS` (chain IDs, with commas): another sponsor (`sponsor.mjs` has the default).
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import { build } from 'esbuild';
import { EYE_16, EYE_32, EYE_COLORS, fonts, motion, radius, shadows, text, themes } from '@ender/design';
import { cpuWorkerOptions, engineBuildOptions, noxFrameScript, nymBundlePath } from '@ender/engine/build';
import { wasmPath, workerBuildOptions } from '@ender/web-sqlite/build';
import { providerScript } from '@ender/sdk';
import { PAGE_TOKEN } from '../src/link.ts';
import { SPONSOR } from './sponsor.mjs';

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const mock = process.argv.includes('--mock');
const web = process.argv.includes('--web');
// The web build goes to its own folder only, which the deploy and the checks read, and never with the
// fork check's settings (no proof-of-innocence checks): its pages use the real networks.
if (web && process.env.DIST) throw new Error('The web build does not take DIST: the deploy reads dist-web/.');
if (web && process.env.ENDER_FORK) throw new Error('The web build does not take ENDER_FORK: it uses the real networks.');
const dist = process.env.DIST ?? join(app, `dist${web ? '-web' : ''}${mock ? '-mock' : ''}`);
const require = createRequire(import.meta.url);

rmSync(dist, { recursive: true, force: true });
if (web) {
  // The page and its headers, and the frames of the engine and of Nox. No manifest, no extension page.
  mkdirSync(dist);
  for (const file of ['index.html', '_headers']) cpSync(join(app, 'web', file), join(dist, file));
  if (!mock) for (const file of ['engine.html', 'nox-frame.html']) cpSync(join(app, 'public', file), join(dist, file));
} else cpSync(join(app, 'public'), dist, { recursive: true });
const version = JSON.parse(readFileSync(join(app, 'public', 'manifest.json'), 'utf8')).version;
/** The constants of every bundle (`src/env.d.ts`). */
const constants = { __MOCK__: String(mock), __WEB__: String(web), __VERSION__: JSON.stringify(version) };

// The fonts come with the extension: a wallet must not tell a font host when it opens.
const FONT_FILES = {
  ui: ['@fontsource-variable/geist/files/geist-latin-wght-normal.woff2', '100 900'],
  mono: ['@fontsource-variable/geist-mono/files/geist-mono-latin-wght-normal.woff2', '100 900'],
  // An OpenType file: the mobile app loads the same one, and React Native does not read WOFF2.
  dot: ['@ender/design/fonts/Dotrice-Regular.otf', '400'],
};
const FALLBACK = { ui: 'system-ui,sans-serif', mono: 'ui-monospace,monospace', dot: "'Geist Mono',ui-monospace,monospace" };
mkdirSync(join(dist, 'fonts'));
const faces = Object.entries(FONT_FILES).map(([key, [file, weights]]) => {
  const type = extname(file).slice(1);
  cpSync(require.resolve(file), join(dist, 'fonts', `${key}.${type}`));
  return `@font-face{font-family:'${fonts[key]}';src:url(fonts/${key}.${type}) format('${type === 'otf' ? 'opentype' : type}');font-weight:${weights};font-display:swap}`;
});

// The design's values as CSS. The theme follows the system; `data-theme` on an element sets one.
const kebab = (key) => key.replace(/[A-Z0-9]+/g, (m) => `-${m.toLowerCase()}`);
const colors = (name) =>
  // `--light` is 1 or 0: for the few rules that need a number of their own in each theme.
  [`color-scheme:${name}`, `--light:${name === 'light' ? 1 : 0}`, ...Object.entries(themes[name]).map(([k, v]) => `--${kebab(k)}:${v}`), ...Object.entries(shadows[name]).map(([k, v]) => `--shadow-${kebab(k)}:${v}`)].join(';');
const moves = [`--ease:cubic-bezier(${motion.ease.join(',')})`, ...Object.entries(motion.time).map(([k, v]) => `--time-${k}:${v}ms`), `--stagger:${motion.stagger}ms`];
const tokens = [
  ...faces,
  `:root{${Object.keys(fonts).map((k) => `--font-${k}:'${fonts[k]}',${FALLBACK[k]}`).join(';')};${Object.entries(radius).map(([k, v]) => `--radius-${k}:${v}px`).join(';')};${moves.join(';')}}`,
  `:root{${colors('light')}}`,
  `@media (prefers-color-scheme:dark){:root{${colors('dark')}}}`,
  `[data-theme=light]{${colors('light')}}`,
  `[data-theme=dark]{${colors('dark')}}`,
  ...Object.entries(text).map(
    ([name, s]) => `.t-${name}{font:${s.weight} ${s.size}px/${s.line}px var(--font-${s.font});letter-spacing:${s.tracking ?? 0}px}`,
  ),
];
writeFileSync(join(dist, 'ui.css'), `${tokens.join('\n')}\n${readFileSync(join(app, 'src', 'ui', 'ui.css'), 'utf8')}`);

// The icons, from the eye's two drawings. Every size from 32 up is the 32-pixel drawing at a whole
// multiple, so each file is sharp. The 16-pixel drawing is only for the toolbar and the tab icon on
// a display at 100% scale: half of the large drawing would be a blur.
//
// Chrome's extensions page takes the first file of 48 pixels or more, at every display scale, and
// draws it at 36 points (Chrome 151): 72 pixels at 200%. That file is the 96-pixel one, which is
// scaled down at every scale up to 200%. A 64-pixel file would be taken in its place, and scaled up
// at 200%, so there is none.
const png = (eye, scale) => {
  const size = eye.size * scale;
  const raw = Buffer.alloc(size * (size * 4 + 1)); // Each line: a filter byte, then RGBA.
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const hex = EYE_COLORS[eye.rows[Math.floor(y / scale)][Math.floor(x / scale)]];
      if (hex) raw.writeUInt32BE(((parseInt(hex.slice(1), 16) << 8) | 0xff) >>> 0, y * (size * 4 + 1) + 1 + x * 4);
    }
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head.set([8, 6, 0, 0, 0], 8); // 8 bits, RGBA.
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
};
mkdirSync(join(dist, 'icons'));
for (const [eye, scale] of [[EYE_16, 1], [EYE_32, 1], [EYE_32, 3], [EYE_32, 4]]) {
  writeFileSync(join(dist, 'icons', `${eye.size * scale}.png`), png(eye, scale));
}

/**
 * The core: the SDK in the offscreen document, the engine host in a frame of it, and their encrypted
 * SQLite workers. Not in the mock build: its pages never connect to a core.
 */
const core = () => {
  // The build's variables: `.env`, or the environment. Keyed RPCs, one for each RAILGUN network. A
  // network with none uses its free RPCs.
  const env = {};
  const envFile = join(app, '.env');
  if (existsSync(envFile)) {
    for (const line of readFileSync(envFile, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m) env[m[1]] = m[2];
    }
  }
  // The web build's files are public, and so would be a key in them: it has none.
  const rpcs = Object.fromEntries(['ETHEREUM_RPC', 'ARBITRUM_RPC', 'POLYGON_RPC', 'SEPOLIA_RPC'].map((name) => [`process.env.${name}`, JSON.stringify(web ? '' : (process.env[name] ?? env[name] ?? ''))]));
  if (!web && rpcs['process.env.SEPOLIA_RPC'] === '""') console.warn('SEPOLIA_RPC is not set: the engine cannot scan Sepolia.');
  // Ender's sponsor: the default, another one, or none.
  const none = process.argv.includes('--no-sponsor');
  const sponsor = {
    'process.env.SPONSOR_URL': JSON.stringify(none ? '' : (process.env.SPONSOR_URL ?? env.SPONSOR_URL ?? SPONSOR.url)),
    'process.env.SPONSOR_CHAINS': JSON.stringify(none ? '' : (process.env.SPONSOR_CHAINS ?? env.SPONSOR_CHAINS ?? SPONSOR.chainIds.join(','))),
  };
  // The encrypted SQLite worker's WebAssembly. The core and the engine frame give the worker its URL.
  cpSync(wasmPath(), join(dist, 'mc-wa-sqlite.wasm'));
  // Nox's sandbox page: the engine frame's policy refuses inline scripts, so the harness loads its
  // iframe from this page (a manifest sandbox page, with its own policy).
  cpSync(noxFrameScript(), join(dist, 'nox-frame.js'));
  // Nym's worker: a file of the extension (not remote code), which the engine frame reads at the first `nym` mode.
  cpSync(nymBundlePath(), join(dist, 'nym-worker.js'));
  const engine = engineBuildOptions();
  const define = { ...engine.define, ...rpcs, ...sponsor, ...constants };
  return [
    build({
      ...engine,
      entryPoints: { ...(web ? {} : { offscreen: join(app, 'src', 'core', 'offscreen.ts') }), 'engine-frame': join(app, 'src', 'core', 'engine-frame.ts') },
      outdir: dist,
      define,
    }),
    // The web build's page holds the core too: the engine's build settings, with the screens.
    ...(web
      ? [build({ ...engine, entryPoints: { app: join(app, 'src', 'web.tsx') }, outdir: dist, jsx: 'automatic', define: { ...define, 'process.env.NODE_ENV': '"production"' } })]
      : []),
    build({ ...workerBuildOptions(), outfile: join(dist, 'sql-worker.js') }),
    build({ ...cpuWorkerOptions(), outfile: join(dist, 'cpu-worker.js') }),
  ];
};

// The provider of a site's page, in the page's own world (`content.ts` is its bridge to the core).
// A file, not a script that a content script adds: a page's policy can refuse inline scripts. Its old
// `chainId` is Ethereum's until the core gives the site's network (`init`). The mock has no core to
// answer a site: it gives the pages no provider.
if (web) {
  // No provider: a page of the web cannot reach another site's page.
} else if (mock) {
  const manifest = JSON.parse(readFileSync(join(dist, 'manifest.json'), 'utf8'));
  delete manifest.content_scripts;
  writeFileSync(join(dist, 'manifest.json'), JSON.stringify(manifest, null, 2));
} else writeFileSync(join(dist, 'inpage.js'), providerScript({ chainId: '0x1', token: PAGE_TOKEN, post: 'window' }));

// `__MOCK__` is a constant, so each build drops the other wallet's code.
const page = { bundle: true, platform: 'browser', target: 'es2022', format: 'esm', outdir: dist, minify: true, logLevel: 'warning', define: constants };
const ui = { ...page, jsx: 'automatic', define: { ...page.define, 'process.env.NODE_ENV': '"production"' } };
await Promise.all([
  ...(mock ? [] : core()),
  ...(web
    ? // The mock's page has no core: the screens' build settings. The real one's page is in `core()`.
      mock
      ? [build({ ...ui, entryPoints: { app: join(app, 'src', 'web.tsx') } })]
      : []
    : [
        build({ ...page, entryPoints: { background: join(app, 'src', 'background.ts') } }),
        // A content script is a classic script, not a module.
        ...(mock ? [] : [build({ ...page, format: 'iife', entryPoints: { content: join(app, 'src', 'content.ts') } })]),
        build({ ...ui, entryPoints: { sidepanel: join(app, 'src', 'sidepanel.tsx'), request: join(app, 'src', 'request.tsx'), gallery: join(app, 'src', 'gallery.tsx') } }),
      ]),
]);
console.log(`built ${dist}`);
