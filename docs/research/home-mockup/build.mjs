// Makes the mock-up's page from template.html. It puts in the fonts, the eye, the icons and the
// sigils from `packages/design`, and the picture of the home screen as it was (now.png).
//   bun docs/research/home-mockup/build.mjs
// The pages go to dist/, which git ignores: the fonts are inside them, so each is about 300 KB.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BLINK, EYE_16, EYE_32, EYE_COLORS, icons, sigilSvg } from '../../../packages/design/src/index.ts';

const here = import.meta.dir;
const root = join(here, '..', '..', '..');
const b64 = (path) => readFileSync(path).toString('base64');
// The extension's own font files. Dotrice is the phone app's display font.
const fontsource = join(root, 'node_modules', '@fontsource-variable');
const face = (family, path, format, weight) => `@font-face{font-family:'${family}';src:url(data:font/${format};base64,${b64(path)}) format('${format === 'otf' ? 'opentype' : format}');font-weight:${weight};font-display:block}`;
const fonts = [
  face('Geist', join(fontsource, 'geist/files/geist-latin-wght-normal.woff2'), 'woff2', '100 900'),
  face('Geist Mono', join(fontsource, 'geist-mono/files/geist-mono-latin-wght-normal.woff2'), 'woff2', '100 900'),
  face('Dotrice', join(root, 'packages/design/fonts/Dotrice-Regular.otf'), 'otf', '400'),
].join('\n');

// One size: the page sets a sigil's size as a part of its disc.
const sigil = (seed) => sigilSvg(seed, { size: 24, foreground: 'currentColor', background: 'transparent' });
const data = {
  eye16: EYE_16,
  eye32: EYE_32,
  colors: EYE_COLORS,
  blink: BLINK,
  // These are not in the design package yet. They are drawn on its grid, with its stroke.
  icons: {
    ...icons,
    search: [['circle', 11, 11, 7], ['path', 'M20 20l-3.6-3.6']],
    archive: [['rect', 3, 4, 18, 5, 1.5], ['path', 'M5 9v9a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9M10 13h4']],
    link: [['path', 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1']],
    nodes: [['circle', 6, 6, 2.2], ['circle', 18, 6, 2.2], ['circle', 12, 18, 2.2], ['path', 'M8.2 6h7.6M7.1 7.9l3.8 8.2M16.9 7.9l-3.8 8.2']],
    sync: [['path', 'M20 11a8 8 0 0 0-14.6-4M4 4v4h4M4 13a8 8 0 0 0 14.6 4M20 20v-4h-4']],
  },
  // Sample addresses: no wallet has them.
  sigils: {
    to: sigil('0zk1qy8f3mpl0x7vd2c9h4ks6t5wajr8eun3zgq0k4x9'),
    from: sigil('0x71c7656ec7ab88b098defb751b7401b5f6d89a3f'),
    wallet: sigil('0zk1qyptjvwr5sample0ender0wallet0p04vlh'),
    acc1: sigil('0x4f2a9c1b7e3d5a6082f1b4c7d9e0a3b5c6d7c81e'),
    trading: sigil('0x5ad8c3e17b9f40d2a6e8b1c3d5f7091a2b3c1201'),
    nft: sigil('0x9e3c51a07b2d48f6c1e0a9b4d7f25c83e6a1b0d4'),
    payroll: sigil('0x2b7d0e94c3a1f58e6d0b2c7a9f41e3d5b8c60a17'),
  },
};

const template = readFileSync(join(here, 'template.html'), 'utf8');
const fill = (text) => text.replace('/*FONTS*/', () => fonts).replace('__DATA__', () => JSON.stringify(data)).replace('__NOW__', () => b64(join(here, 'now.png')));
mkdirSync(join(here, 'dist'), { recursive: true });
// The full page: the screen as it was, then the designs. Open it in a browser.
const html = fill(template);
writeFileSync(join(here, 'dist', 'ender-home.html'), html);
console.log(`dist/ender-home.html: ${Math.round(html.length / 1024)} KB`);
// The same designs with no title and no page background, for a place that has its own page around them.
const embed = fill(template.replace(/<!--FULL-->[\s\S]*?<!--\/FULL-->/g, '').replace('<html lang="en">', '<html lang="en" class="embed">'));
writeFileSync(join(here, 'dist', 'ender-home-embed.html'), embed);
console.log(`dist/ender-home-embed.html: ${Math.round(embed.length / 1024)} KB`);
