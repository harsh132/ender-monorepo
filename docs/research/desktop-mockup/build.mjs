// Makes the desktop mock-up's page from template.html. It puts in the design values, the fonts, the eye,
// the icons and the sigils from `packages/design`.
//   bun docs/research/desktop-mockup/build.mjs
// The page goes to dist/, which git ignores: the fonts are inside it. Add `?search` to its URL to open
// the search at the start.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as d from '../../../packages/design/src/index.ts';

const here = import.meta.dir;
const root = join(here, '..', '..', '..');
const b64 = (path) => readFileSync(path).toString('base64');
const fontsource = join(root, 'node_modules', '@fontsource-variable');
const face = (family, path, format, weight) =>
  `@font-face{font-family:'${family}';src:url(data:font/${format};base64,${b64(path)}) format('${format === 'otf' ? 'opentype' : format}');font-weight:${weight};font-display:block}`;
const fonts = [
  face('Geist', join(fontsource, 'geist/files/geist-latin-wght-normal.woff2'), 'woff2', '100 900'),
  face('Geist Mono', join(fontsource, 'geist-mono/files/geist-mono-latin-wght-normal.woff2'), 'woff2', '100 900'),
  face('Dotrice', join(root, 'packages/design/fonts/Dotrice-Regular.otf'), 'otf', '400'),
].join('\n');

const kebab = (k) => k.replace(/([A-Z])/g, '-$1').replace(/([a-z])(\d)/g, '$1-$2').toLowerCase();
const vars = (name) =>
  [
    ...Object.entries(d.themes[name]).map(([k, v]) => `--${kebab(k)}:${v}`),
    ...Object.entries(d.shadows[name]).map(([k, v]) => `--shadow-${kebab(k)}:${v}`),
  ].join(';');
const tokens = `
:root,[data-theme=dark]{${vars('dark')};color-scheme:dark}
[data-theme=light]{${vars('light')};color-scheme:light}
:root{--font-ui:'Geist',system-ui,sans-serif;--font-mono:'Geist Mono',monospace;--font-dot:'Dotrice',monospace;
${Object.entries(d.radius).map(([k, v]) => `--radius-${k}:${v}px`).join(';')};
--ease:cubic-bezier(${d.motion.ease.join(',')});${Object.entries(d.motion.time).map(([k, v]) => `--time-${k}:${v}ms`).join(';')}}`;

// Sample addresses: no wallet has them.
const sigil = (seed) => d.sigilSvg(seed, { size: 24, foreground: 'currentColor', background: 'transparent' });
const data = {
  eye16: d.EYE_16,
  eye32: d.EYE_32,
  colors: d.EYE_COLORS,
  icons: d.icons,
  sigils: {
    wallet: sigil('0zk1qyptjvwr5sample0ender0wallet0p04vlh'),
    acc1: sigil('0x4f2a9c1b7e3d5a6082f1b4c7d9e0a3b5c6d7c81e'),
    trading: sigil('0x5ad8c3e17b9f40d2a6e8b1c3d5f7091a2b3c1201'),
    friend: sigil('0x71c7656ec7ab88b098defb751b7401b5f6d89a3f'),
    shop: sigil('0zk1qy8f3mpl0x7vd2c9h4ks6t5wajr8eun3zgq0k4x9'),
  },
};

const html = readFileSync(join(here, 'template.html'), 'utf8')
  .replace('/*TOKENS*/', () => fonts + tokens)
  .replace('__DATA__', () => JSON.stringify(data));
mkdirSync(join(here, 'dist'), { recursive: true });
writeFileSync(join(here, 'dist', 'ender-desktop.html'), html);
console.log(`dist/ender-desktop.html: ${Math.round(html.length / 1024)} KB`);
