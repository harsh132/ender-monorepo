// Makes the homepage of ender.money from its template (index.html, shared.css, shared.js). It puts
// in the fonts, the themes, the eye, the icons, the sigils and the chain texts from
// `packages/design`, and the pictures of the wallet's screens.
//   cd apps/extension && CHROME=<a Chromium binary> bun run smoke   (writes the pictures)
//   cd apps/site && bun run build
// It writes three forms of the page. Git ignores them: the fonts and the pictures are inside.
//   public/index.html      the page that the Worker serves, with public/_headers. It has no part
//                          between the marks `/*test-panel*/` and `/*end-test-panel*/`.
//   dist/page.html         the page with the test panel of the start animation.
//   dist/page-embed.html   the page with no page background, in a frame that has its own scroll, for
//                          a place that has its own page around it.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BLINK, EYE_16, EYE_32, EYE_COLORS, blinkClosure, chainShowsMove, chainShowsSend, chainShowsSwap, eyeRows, eyeRuns, icons, motion, shadows, sigilSvg, themes } from '@ender/design';

const here = import.meta.dir;
const root = join(here, '..', '..');
const shots = join(root, 'apps', 'extension', '.cache', 'shots');
const b64 = (path) => readFileSync(path).toString('base64');

const fontsource = join(root, 'node_modules', '@fontsource-variable');
const face = (family, path, format, weight) => `@font-face{font-family:'${family}';src:url(data:font/${format};base64,${b64(path)}) format('${format === 'otf' ? 'opentype' : format}');font-weight:${weight};font-display:block}`;
const fonts = [
  face('Geist', join(fontsource, 'geist/files/geist-latin-wght-normal.woff2'), 'woff2', '100 900'),
  face('Geist Mono', join(fontsource, 'geist-mono/files/geist-mono-latin-wght-normal.woff2'), 'woff2', '100 900'),
  face('Dotrice', join(root, 'packages/design/fonts/Dotrice-Regular.otf'), 'otf', '400'),
].join('\n');

// The themes as CSS variables on the page's own element: `accentPress` is `--accent-press`, a shadow is `--sh-…`.
const kebab = (name) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
const vars = (name) => [...Object.entries(themes[name]).map(([k, v]) => `--${kebab(k)}:${v}`), ...Object.entries(shadows[name]).map(([k, v]) => `--sh-${kebab(k)}:${v}`)].join(';');
const tokens = [
  `.page{color-scheme:dark;${vars('dark')};--ease:cubic-bezier(${motion.ease.join(',')});${Object.entries(motion.time).map(([k, v]) => `--t-${k}:${v}ms`).join(';')};--stagger:${motion.stagger}ms}`,
  `@media (prefers-color-scheme:light){.page:not([data-theme]){color-scheme:light;${vars('light')}}}`,
  `.page[data-theme=light]{color-scheme:light;${vars('light')}}`,
  // A part in the other theme: the page shows both.
  `.page .inverse{color-scheme:light;${vars('light')}}`,
  `.page[data-theme=light] .inverse{color-scheme:dark;${vars('dark')}}`,
].join('\n');

const icon = (name, size = 18) => {
  if (!icons[name]) throw new Error(`No icon "${name}".`);
  const shape = ([kind, ...v]) => (kind === 'path' ? `<path d="${v[0]}"/>` : kind === 'circle' ? `<circle cx="${v[0]}" cy="${v[1]}" r="${v[2]}"/>` : `<rect x="${v[0]}" y="${v[1]}" width="${v[2]}" height="${v[3]}" rx="${v[4]}"/>`);
  return `<svg class="ic" width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true">${icons[name].map(shape).join('')}</svg>`;
};
// Sample addresses: no wallet has them.
const seeds = {
  wallet: '0zk1qyptjvwr5sample0ender0wallet0p04vlh',
  account: '0x4f2a9c1b7e3d5a6082f1b4c7d9e0a3b5c6d7c81e',
  site: '0x5ad8c3e17b9f40d2a6e8b1c3d5f7091a2b3c1201',
  receiver: '0x71c7656ec7ab88b098defb751b7401b5f6d89a3f',
  private: '0zk1qy8f3mpl0x7vd2c9h4ks6t5wajr8eun3zgq0k4x9',
};
const sigil = (key) => {
  if (!seeds[key]) throw new Error(`No sigil "${key}".`);
  return sigilSvg(seeds[key], { size: 24, foreground: 'currentColor', background: 'transparent' });
};

// The wallet's own words for what the chain shows, for each case that the page offers.
const chain = {
  send: Object.fromEntries(['private', 'public'].flatMap((from) => ['private', 'public'].map((to) => [`${from}>${to}`, chainShowsSend(from, to)]))),
  move: { private: chainShowsMove('private'), public: chainShowsMove('public') },
  swap: { private: chainShowsSwap('private'), public: chainShowsSwap('public') },
  payer: chainShowsSend('private', 'private', 'Account 1').slice(chainShowsSend('private', 'private').length + 1),
};

// The icon of the browser's tab: the eye, from the same data as the wallet's icon.
const favicon = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" shape-rendering="crispEdges">${eyeRuns(EYE_32).map((run) => `<rect x="${run.x}" y="${run.y}" width="${run.width}" height="1" fill="${run.color}"/>`).join('')}</svg>`)}`;

const shared = { css: readFileSync(join(here, 'shared.css'), 'utf8'), js: readFileSync(join(here, 'shared.js'), 'utf8') };
// The eye's own functions, as the wallet has them: the page draws the same frames.
const eyeCode = `const eyeRows=${eyeRows};const eyeRuns=${eyeRuns};const blinkClosure=${blinkClosure};`;

const used = new Set();
let html = readFileSync(join(here, 'index.html'), 'utf8')
  .replace('{{favicon}}', () => favicon)
  .replace(/\{\{icon:([a-zA-Z]+)(?::(\d+))?\}\}/g, (_, n, size) => icon(n, size ? Number(size) : undefined))
  .replace(/\{\{sigil:([a-z]+)\}\}/g, (_, key) => sigil(key))
  .replace(/\{\{shot:([a-z-]+)\|([^}]*)\}\}/g, (_, shot, alt) => {
    used.add(shot);
    return `<img class="shot" data-shot="${shot}" alt="${alt}" width="360" height="720">`;
  });
const pictures = {};
for (const shot of used) {
  pictures[shot] = {};
  for (const theme of ['dark', 'light']) {
    const file = join(shots, `${shot}-${theme}.png`);
    if (!existsSync(file)) throw new Error(`No picture ${file}. Run "bun run smoke" in apps/extension first.`);
    pictures[shot][theme] = `data:image/png;base64,${b64(file)}`;
  }
}
const data = { eye16: EYE_16, eye32: EYE_32, colors: EYE_COLORS, blink: BLINK, chain, shots: pictures };
html = html
  .replace('/*FONTS*/', () => fonts)
  .replace('/*TOKENS*/', () => tokens)
  .replace('/*SHARED_CSS*/', () => shared.css)
  .replace('/*SHARED_JS*/', () => shared.js.replace('/*EYE*/', () => eyeCode))
  .replace('__DATA__', () => JSON.stringify(data));
if (/\{\{|\/\*[A-Z_]+\*\/|__DATA__/.test(html.replace(/data:[a-z/+-]+;base64,[A-Za-z0-9+/=]+/g, ''))) throw new Error('A placeholder was not filled.');

// The frame of the second form: a bar with the width and the theme, and a window that scrolls.
const frame = (inner) =>
  `<div class="thread" data-mode="desktop"><div class="tbar"><div class="tseg" role="group" aria-label="Width"><button data-mode="desktop" aria-pressed="true">Desktop</button><button data-mode="phone" aria-pressed="false">Phone</button></div><div class="tseg"><button data-replay>Play the start again</button></div><div class="tseg" role="group" aria-label="Theme"><button data-set-theme="dark" aria-pressed="false">Dark</button><button data-set-theme="light" aria-pressed="false">Light</button></div></div><div class="win"><div class="vp">${inner}</div></div></div>`;

mkdirSync(join(here, 'dist'), { recursive: true });
writeFileSync(join(here, 'dist', 'page.html'), html);
writeFileSync(join(here, 'dist', 'page-embed.html'), html.replace('<body>', '<body class="embed">').replace(/<!--PAGE-->([\s\S]*?)<!--\/PAGE-->/, (_, inner) => frame(inner)));

// The page that the Worker serves: no test panel. `_headers` keeps search engines away from the
// preview address, and sets the security policy.
const site = html.replace(/\/\*test-panel\*\/[\s\S]*?\/\*end-test-panel\*\//g, '');
if (/test-panel|a-test/.test(site)) throw new Error('The page for the public address has a part of the test panel.');
mkdirSync(join(here, 'public'), { recursive: true });
writeFileSync(join(here, 'public', 'index.html'), site);
copyFileSync(join(here, '_headers'), join(here, 'public', '_headers'));
console.log(`public/index.html: ${Math.round(site.length / 1024)} KB`);
