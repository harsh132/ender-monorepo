import { pictureSeed } from './pictureSeed';
import type { ThemeName } from './tokens';

// Sky, haze, horizon, distant ridge, trees, foreground. Night preserves each
// landscape's hue and silhouette. The miniature keeps its bright colours in both themes.
export const walletPalettes = {
  Iris: [['#978fff','#f3b2df','#ffce92','#ae72a7','#784796','#3e2965'], ['#191936','#584381','#f99ca3','#734779','#493565','#1b1737']],
  Lagoon: [['#69c4e9','#a4e6da','#fff6ba','#5bb9b8','#34768f','#173555'], ['#091d32','#165674','#60e9cd','#237882','#114855','#0a202d']],
  Ember: [['#ff927d','#ffc695','#ffedac','#dd846a','#a14860','#51293f'], ['#28172e','#853a56','#ffab69','#a65353','#653044','#30182f']],
  Periwinkle: [['#82aaff','#c1d9ff','#ffd8ed','#878cd9','#5765b3','#282953'], ['#101738','#343f89','#edaffc','#5553ab','#333778','#161a40']],
  Forest: [['#86d6bb','#d0eea1','#ffe492','#7bb897','#317970','#123c43'], ['#0a2226','#165349','#a2ef93','#377d61','#165448','#09262c']],
  Orchid: [['#cf8bf7','#ffabbb','#ffe19d','#c16084','#8b4771','#492657'], ['#241535','#733979','#ff91a6','#944782','#4b285a','#231635']],
  Dusk: [['#6fa9e9','#ffb7aa','#ffe886','#aa83a2','#6e527e','#352c55'], ['#131c36','#3c527c','#ffa36e','#735072','#41395b','#171b36']],
  Tide: [['#58c5d8','#99f3e1','#fff1e5','#7794bc','#3b6090','#15294d'], ['#0e2037','#194c75','#61d8ff','#3076a8','#1b4775','#0b1932']],
} as const;

export type WalletPalette = keyof typeof walletPalettes;
// Keep this order stable so releases preserve existing address colours.
export const paletteNames = Object.keys(walletPalettes) as readonly WalletPalette[];
export const addressPalette = (address: string): WalletPalette =>
  paletteNames[pictureSeed(address.trim().toLowerCase()) % paletteNames.length]!;

/** Visual cues only. Different addresses can share a picture. Keep the address text visible. */
function scene(address: string, palette?: WalletPalette) {
  const key = address.trim().toLowerCase();
  const seed = pictureSeed(key);
  // Keep the landmarks independent from the number of stars, trees or ripples we draw.
  const colours = walletPalettes[palette ?? addressPalette(key)];
  const sun = 7 + ((seed >>> 3) % 11);
  const height = 6 + ((seed >>> 8) % 5);
  const shore = 7 + ((seed >>> 12) % 11);
  const peak = 4 + ((seed >>> 16) % 16);
  const radius = 3 + ((seed >>> 20) % 3);
  let state = pictureSeed('terrain:' + key);
  const roll = (n: number) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return Math.floor((state / 4294967296) * n);
  };
  return { colours, sun, height, shore, peak, radius, roll };
}

const svg = (width: number, height: number, body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" shape-rendering="crispEdges">${body}</svg>`;

/** A 24-pixel cut of the same sky and valley, simplified for the account list. */
export function avatarSvg(address: string, palette?: WalletPalette): string {
  const { colours, sun, height, shore, peak, radius, roll } = scene(address, palette);
  const [sky, haze, glow, far, trees, near] = colours[0];
  const band = 4 + roll(4);
  let body = `<path fill="${sky}" d="M0 0H24V24H0Z"/><path fill="${haze}" d="M0 ${band}H24V18H0Z"/>`;
  body += `<path fill="${glow}" d="M0 ${band + 4}H24V21H0Z"/><circle cx="${sun}" cy="${height}" r="${radius}" fill="#fff7cb"/>`;
  for (const [i, ink] of [far, trees, near].entries()) {
    let path = 'M0 24';
    for (let x = 0; x < 24; x += 2) {
      const y = i === 0 ? 11 + Math.abs(x - peak) * .58 : 17 + i * 2 - Math.abs(x - shore) * .58;
      path += 'V' + Math.floor(y + roll(3) - 1) + 'h2';
    }
    body += `<path fill="${ink}" d="${path}V24Z"/>`;
  }
  return svg(24, 24, body);
}

/** The locked landscape shares Home's colours and pixel art, with a common
 * silhouette and an unobstructed sky around the central card. */
export function landscapeSvg(address: string, theme: ThemeName, layout: 'home' | 'banner' | 'panorama' | 'lock' = 'home', palette?: WalletPalette): string {
  const lock = layout === 'lock';
  const { colours, sun, height, shore, peak, radius, roll } = scene(lock ? 'Ender valley' : address, palette);
  const day = theme === 'light';
  const [sky, haze, glow, far, trees, near] = colours[day ? 0 : 1];
  // Leave the wallet name, balance and Endy clear. The lake runs below the balance.
  const banner = layout === 'banner';
  // The desktop header has twice as many pixel columns. Landmarks retain their
  // relative positions, while the sun, stars and trees keep their proportions.
  const scale = layout === 'panorama' || lock ? 2 : 1;
  const width = 180 * scale;
  const x = banner ? sun * 7 : (92 + (sun - 7) * 3) * scale;
  const y = height * 4 + 4;
  const inlet = lock ? width / 2 : (86 + shore * 3) * scale;
  const r = radius + (banner ? 3 : 4);
  let body = `<defs>
    <linearGradient id="sky" x2="0" y2="1">
      <stop stop-color="${sky}"/><stop offset=".52" stop-color="${haze}"/><stop offset=".83" stop-color="${glow}"/>
    </linearGradient>
    <linearGradient id="veil">
      <stop stop-color="${day ? '#f9f8ff' : '#08131d'}" stop-opacity="${day ? .68 : .91}"/>
      <stop offset=".78" stop-color="${day ? '#fffcf8' : '#0a1323'}" stop-opacity="${day ? .22 : .12}"/>
    </linearGradient>
    <linearGradient id="lake" x2="0" y2="1"><stop stop-color="${lock && !day ? far : glow}"/><stop offset="1" stop-color="${lock ? near : trees}"/></linearGradient>
  </defs>
  <path fill="url(#sky)" d="M0 0H${width}V106H0Z"/>`;
  // The full-window sky has its own sun or moon, sized independently of the window.
  if (!lock) body += `<path fill="url(#veil)" d="M0 0H${width}V106H0Z"/>`;
  for (let i = 0; i < (lock ? 200 : 70); i++) {
    const a = roll(width), b = roll(78);
    if (!lock && !banner && ((a < 98 * scale && b > 24) || (b < 24 && (a < 80 * scale || a > 132 * scale)))) continue;
    if (!lock && Math.abs(a - x) < 12 && Math.abs(b - y) < (banner ? 23 : 12)) continue;
    if (lock && (b > 56 || (b < 12 && (a < 60 || a > 300)))) continue;
    const star = i % 8 === 0 ? 'h1v2h2v1h-2v2h-1v-2h-2v-1h2Z' : 'h1v1h-1Z';
    if (lock) body += `<path transform="translate(${a} ${b}) scale(.75 .48)" fill="#fff" opacity="${i % 8 ? .35 : .81}" d="M0 0${star}"/>`;
    else body += `<path fill="#fff" opacity="${i % 8 ? .43 : .94}" d="M${a} ${b}${star}"/>`;
  }
  for (let i = 0; i < 9; i++) {
    const a = lock ? roll(width) : banner ? roll(165) : (98 + roll(75)) * scale;
    const b = 48 + roll(29);
    const length = 9 + roll(19);
    body += `<path fill="${glow}" opacity=".32" d="M${a} ${b}h${length}v1H${a}ZM${a + 4} ${b - 1}h${length - 8}v1H${a + 4}Z"/>`;
  }
  // Walk along each skyline in two-pixel steps.
  function ridge(ink: string, baseline: number, altitude: (column: number) => number) {
    let path = 'M0 ' + baseline;
    for (let a = 0; a < width; a += 2) path += 'V' + Math.round(altitude(a) + roll(3) - 1) + 'h2';
    body += `<path fill="${ink}" d="${path}V${baseline}Z"/>`;
  }
  const summit = lock ? 35 : peak * 7;
  const slope = .42 + roll(45) / 100;
  const twin = 128 + roll(47);
  if (lock) {
    body += '<g opacity=".62">';
    ridge(far, 105, (a) => 72 + 8 * Math.sin(a / 21) + 4 * Math.sin(a / 7) + 1.5 * Math.cos(a / 3));
    body += '</g>';
  }
  ridge(far, 105, (a) => 95 - Math.max(0, 19 - Math.abs(a / scale - summit) * slope, 18 - Math.abs(a / scale - twin) * .48) + 3 * Math.sin(a / 7));
  ridge(trees, 105, (a) => 95 + 5 * Math.sin((a + summit) / 14) - Math.abs(a - inlet) * .085 / scale);
  body += `<path fill="url(#lake)" d="M0 101H${width}V132H0Z"/>`;
  for (let i = 0; i < 52 * scale; i++) {
    const a = inlet + roll(82 * scale) - 41 * scale;
    body += `<path fill="${glow}" opacity=".68" d="M${a} ${101 + roll(25)}h${2 + roll(8)}v1H${a}Z"/>`;
  }
  const bank = (a: number) => 125 - Math.abs(a - inlet) * .28 / scale;
  ridge(near, 132, bank);
  for (let a = 0; a < width; a += lock ? 6 : 3) {
    if (Math.abs(a - inlet) < 23 * scale) continue;
    if (lock) {
      // Stepped pine branches are visible at the larger scale of the lock screen.
      const h = 5 + roll(9) + Math.floor(Math.max(0, Math.abs(a - inlet) - 100) / 9);
      const top = Math.round(bank(a)) - h;
      let pine = `M${a} ${top}h1v${h + 3}h-1Z`;
      for (let j = 2; j < h; j += 2) {
        const span = Math.floor(j / 3) + 1;
        pine += `M${a - span} ${top + j}h${2 * span + 1}v${h + 3 - j}H${a - span}Z`;
      }
      body += `<path fill="${near}" d="${pine}"/>`;
      continue;
    }
    const h = 3 + roll(7) + Math.floor(Math.max(0, Math.abs(a / scale - 90) - 60) * .43);
    const top = Math.round(bank(a)) - h;
    let path = `M${a} ${top}h1v${h + 3}h-1Z`;
    for (let j = 1; j <= h / 4; j++) path += `M${a - j} ${top + j * 3}h${2 * j + 1}v${h + 5 - j * 3}H${a - j}Z`;
    body += `<path fill="${near}" d="${path}"/>`;
  }
  const terrain = svg(width, 132, body);
  if (lock) return terrain;
  // Only the terrain stretches. In the outer viewport SVG resolves circle radii
  // against the normalized diagonal, so both axes scale equally at any width.
  const diagonal = Math.hypot(width, banner ? width / 3 : 132) / Math.SQRT2;
  const disc = (size: number) => `<circle cx="${100 * x / width}%" cy="${100 * y / 132}%" r="${100 * size / diagonal}%"`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%" shape-rendering="crispEdges">
    ${terrain}
    ${disc(r + 5)} fill="#fff8cb" opacity=".14"/>
    ${disc(r)} fill="#fff9d1"/>
  </svg>`;
}
