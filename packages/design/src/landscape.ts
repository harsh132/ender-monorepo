import { pictureSeed } from './pictureSeed';
import { featureSvg, terrainOf } from './terrain';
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
  const colours = walletPalettes[palette ?? addressPalette(key)];
  let state = pictureSeed('terrain:' + key);
  const roll = (n: number) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return Math.floor((state / 4294967296) * n);
  };
  return { colours, roll };
}

const svg = (width: number, height: number, body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" shape-rendering="crispEdges">${body}</svg>`;

/** A miniature cut of the landscape. Keep the feature and the sky on opposite
 * sides, inside the round mask. No SVG ids here, as many avatars share a DOM. */
export function avatarSvg(address: string, palette?: WalletPalette): string {
  const { terrain, feature, footprint, right, body, sky: weather, peak, height, radius } = terrainOf(address);
  const [sky, haze, glow, far, trees, near] = walletPalettes[palette ?? addressPalette(address)][0];
  const light = '#fff9cf';
  const r = 3 + (radius === 2 ? 1 : 0);
  const x = 8 + peak % 3, y = Math.max(r + 3, 6 + height % 3);
  let art = rect(sky, 0, 0, 24, 24) + rect(haze, 0, 5 + height, 24, 18) + rect(glow, 0, 11 + (peak % 3), 24, 13);
  if (weather === 'stars') art += path(light, 'M3 8h1v1H3ZM12 3h1v1h-1ZM15 5h1v1h-1Z');
  if (weather === 'clouds') art += path(light, 'M0 9h3V8h2v2H0ZM13 5h2V4h3v2h-5Z');
  if (weather === 'aurora') art += path(haze, 'M3 0h4v3h5v2h4v2h-6V5H6V4H3Z');
  const disc = (size: number, colour: string) => `<circle cx="${x}" cy="${y}" r="${size}" fill="${colour}"/>`;
  if (body === 'crescent') art += `<g transform="translate(${x - 4} ${y - 4})">` + path(light, 'M3 0h2v1H4v1H3v3h1v1h3V5h1v2H6v1H2V7H1V6H0V2h1V1h2Z') + '</g>';
  else {
    art += disc(r, body === 'moon' ? '#fcfcff' : light);
    if (body === 'moon') art += rect(haze, x - 2, y, 2, 1) + rect(haze, x + 1, y - 2, 1, 1);
  }
  const horizon = {
    mountains: 'M0 17V13h2v-2h2V9h2v2h2v2h2v2h2v-2h2v-2h2v2h4v-2h4v6Z',
    valley: 'M0 18V9h3v2h2v2h2v2h4v1h3v-2h4v-2h3V9h3v9Z',
    islands: 'M0 16v-3h3v-2h4v1h2v2h2v2Z',
    cliffs: 'M0 17V9h8v5h2v3h6v-6h8v6Z',
    hills: 'M0 17v-5h2v-1h5v1h3v2h3v1h4v-2h7v4Z',
    desert: 'M0 17v-4h2v-2h1V9h4v3h2v2h4v2h4v-2h7v3Z',
  };
  art += path(far, horizon[terrain]);
  if (terrain === 'mountains') art += path(light, 'M4 9h2v2h1v1H5v-1H4v1H3v-1h1Z');
  if (terrain === 'cliffs') art += rect(light, 5, 9, 2, 9);
  if (terrain === 'desert' || terrain === 'hills') {
    art += path(trees, 'M0 24V14h4v1h4v1h3v2h4v-2h5v-2h4v10Z');
    art += path(far, 'M1 17h5v1h4v1H6v-1H1Z');
  } else {
    art += rect(trees, 0, 16, 24, 8) + path(glow, 'M0 16h13v1H0ZM5 18h5v1H5ZM7 20h4v1H7Z');
  }
  const ledge = Math.min(13, 17 - footprint / 2 - 1);
  art += path(near, `M0 24v-6h3v1h2v2H${ledge - 3}v-1h1v-2h2v-2H21v-2h3v10Z`);
  art += `<g transform="translate(11 5)">${featureSvg(feature, near, glow)}</g>`;
  return svg(24, 24, right ? art : `<g transform="translate(24 0) scale(-1 1)">${art}</g>`);
}

const path = (ink: string, d: string) => `<path fill="${ink}" d="${d}"/>`;
const rect = (ink: string, x: number, y: number, w: number, h: number) => path(ink, `M${x} ${y}h${w}v${h}H${x}Z`);

// One fixed path per colour index. Four stepped intervals give twelve phases
// around the loop. The unanimated group has the original still's fill.
const tidePhases = 12;
const tideStepMs = 250;
const indexedPaths = (bands: string[], stepMs: number) => bands.map((d, i) =>
  `<path style="animation-delay:-${i * stepMs}ms" d="${d}"/>`).join('');

function lighthouseRipples(bands: string[], glow: string, water: string) {
  return `<style>
    @keyframes tide {
      0%,100% { fill:color-mix(in srgb, ${glow} 55%, ${water}) }
      25%,75% { fill:${glow} }
      50% { fill:color-mix(in srgb, ${glow} 40%, white) }
    }
    @media (prefers-reduced-motion: no-preference) {
      .ripples path { animation:tide ${tidePhases * tideStepMs}ms steps(${tidePhases / 4}, end) infinite }
    }
  </style><g class="ripples" fill="${glow}" opacity=".68">${indexedPaths(bands, tideStepMs)}</g>`;
}

// Decreasing indices send the bright colour down each stream, then out from
// the point of impact. The underlying still also covers non-animating viewers.
function waterfallCycle(x: number, glow: string, water: string) {
  const streams: string[] = Array(12).fill('');
  const foam: string[] = Array(8).fill('');
  const dropMs = 100, foamMs = 200;
  // Offset, width and starting phase of each ribbon in the nine-pixel fall.
  for (const [left, width, phase] of [[-3, 2, 0], [-1, 1, 4], [1, 1, 8], [3, 1, 2]] as const) {
    for (let row = 0; row < 18; row++) {
      const index = (phase + 2 * streams.length - row) % streams.length;
      streams[index] += `M${left} ${row}h${width}v1h-${width}Z`;
    }
  }
  for (const side of [-1, 1]) {
    for (let distance = 1; distance <= 9; distance++) {
      const index = (side + 2 * foam.length - distance) % foam.length;
      const y = distance <= 3 ? 18 : distance <= 6 ? 19 : 20;
      foam[index] += `M${side * distance} ${y}h1v${distance > 6 || distance % 3 === 0 ? 1 : 2}h-1Z`;
    }
  }
  return `<style>
    @keyframes cascade {
      0%,100% { fill:color-mix(in srgb, ${glow} 64%, ${water}) }
      25%,75% { fill:${glow} }
      50% { fill:white }
    }
    @media (prefers-reduced-motion: no-preference) {
      .waterfall { opacity:.78 }
      .streams path { animation:cascade ${streams.length * dropMs}ms steps(3,end) infinite }
      .foam path { animation:cascade ${foam.length * foamMs}ms steps(2,end) infinite }
    }
  </style><g class="waterfall" transform="translate(${x} 84)" opacity="0">
    <g class="streams">${indexedPaths(streams, dropMs)}</g>
    <g class="foam">${indexedPaths(foam, foamMs)}</g>
  </g>`;
}

// Spread is measured in disc radii.
const skyLight = {
  crescent: { colour: '#dce8ff', spread: 3.6, stops: [[0, .23], [.28, .16], [.6, .065]] },
  moon: { colour: '#e4f3ff', spread: 4.2, stops: [[0, .38], [.24, .25], [.56, .09]] },
  sun: { colour: '#ffcd77', spread: 4.6, stops: [[0, .65], [.22, .49], [.52, .19]] },
} as const;

/** The scene is shared by the address cover and both widths of the Home header.
 * Keep the lock screen independent of the address, even when a palette is saved. */
export function landscapeSvg(address: string, theme: ThemeName, layout: 'home' | 'banner' | 'panorama' | 'lock' = 'home', palette?: WalletPalette, motion: 'still' | 'cycle' = 'still'): string {
  const lock = layout === 'lock';
  const key = lock ? 'Ender valley' : address.trim().toLowerCase();
  const { colours, roll } = scene(key, palette);
  const { terrain, feature, footprint, body: celestial, sky: weather, right, height, peak, radius } = terrainOf(key);
  const day = theme === 'light';
  const [sky, haze, glow, far, trees, near] = colours[day ? 0 : 1];
  const banner = layout === 'banner';
  const scale = layout === 'panorama' || lock ? 2 : 1;
  const width = 180 * scale;
  const x = (banner ? (right ? 48 : 122) : (right ? 90 : 100)) + peak * 2;
  const y = banner ? 43 + height * 2 : 29 + height * 3;
  const r = radius + (banner ? 4 : 8);
  // The balance and Endy occupy the edges of the Home header. Keep the feature
  // between them. In a shallow banner there's room to spread the composition.
  const focus = banner ? (right ? 132 : 48) : layout === 'panorama' ? (right ? 114 : 79) : (right ? 109 : 101);
  // The square sprite fits inside this box. Size the level ground for its
  // widest possible footprint, with four pixels of soil beyond either edge.
  const w = banner ? 16 : 32 / scale;
  const h = banner ? 48 : 25;
  const ledge = Math.ceil(w * scale * footprint / 24) + 4;
  const shore = focus + (right ? -1 : 1) * Math.max(18 + peak * 2, (ledge + 9) / scale);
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
  if (!lock) {
    if (weather === 'aurora') {
      // Thin stepped curtains that brighten towards the lower edge.
      body += `<defs><linearGradient id="rays" x2="0" y2="1"><stop stop-color="${glow}" stop-opacity="0"/><stop offset="1" stop-color="${glow}" stop-opacity=".32"/></linearGradient></defs>`;
      let rays = '';
      for (let a = 0; a < width; a += 2) {
        const top = Math.round(25 + 13 * Math.sin(a / scale / 20 + peak) + 5 * Math.sin(a / scale / 8));
        rays += `M${a} 0h2v${top + roll(4)}h-2Z`;
      }
      body += `<path fill="url(#rays)" d="${rays}"/>`;
    }
    if (weather === 'clouds') {
      let clouds = '';
      for (let i = 0; i < 6; i++) {
        const a = roll(width), b = 12 + roll(53);
        clouds += `M${a} ${b}h6v-2h4v-3h9v2h3v2h7v2h4v1H${a}Z`;
      }
      body += `<path fill="${day ? '#ffffff' : haze}" opacity=".55" d="${clouds}"/>`;
    }
  }
  if (!lock) body += `<path fill="url(#veil)" d="M0 0H${width}V106H0Z"/>`;
  const starCount = lock ? 200 : weather === 'stars' ? 100 : weather === 'aurora' ? 36 : 0;
  for (let i = 0; i < starCount; i++) {
    const a = roll(width), b = roll(78);
    if (!lock && Math.abs(a - x * scale) < 15 && Math.abs(b - y) < (banner ? 23 : 15)) continue;
    if (lock && (b > 56 || (b < 12 && (a < 60 || a > 300)))) continue;
    const star = i % 8 === 0 ? 'h1v2h2v1h-2v2h-1v-2h-2v-1h2Z' : 'h1v1h-1Z';
    if (lock) body += `<path transform="translate(${a} ${b}) scale(.75 .48)" fill="#fff" opacity="${i % 8 ? .35 : .81}" d="M0 0${star}"/>`;
    else {
      // Keep the whole sky populated. Soften stars behind the Home balance.
      const behindBalance = !banner && b >= 30 && a < (layout === 'panorama' ? 72 : 98) * scale;
      const opacity = (i % 8 ? .43 : .94) * (behindBalance ? .5 : 1);
      body += `<path fill="#fff" opacity="${opacity}" d="M${a} ${b}${star}"/>`;
    }
  }
  for (let i = 0; i < 9; i++) {
    const a = lock ? roll(width) : banner ? roll(165) : (98 + roll(75)) * scale;
    const b = 48 + roll(29);
    const length = 9 + roll(19);
    body += `<path fill="${glow}" opacity=".32" d="M${a} ${b}h${length}v1H${a}ZM${a + 4} ${b - 1}h${length - 8}v1H${a + 4}Z"/>`;
  }
  // Heights use the same 180-column coordinates for all three layouts.
  function ridge(ink: string, baseline: number, altitude: (column: number) => number, rough = true) {
    let d = 'M0 ' + baseline;
    for (let a = 0; a < width; a += 2) d += 'V' + Math.round(altitude(a / scale) + (rough ? roll(3) - 1 : 0)) + 'h2';
    body += path(ink, d + 'V' + baseline + 'Z');
  }
  if (lock) {
    // A constant valley keeps the unlock card clear of identifying features.
    const slope = .42 + roll(45) / 100;
    const twin = 128 + roll(47);
    body += '<g opacity=".62">';
    ridge(far, 105, (a) => 72 + 8 * Math.sin(a / 10.5) + 4 * Math.sin(a / 3.5) + 1.5 * Math.cos(a / 1.5));
    body += '</g>';
    ridge(far, 105, (a) => 95 - Math.max(0, 19 - Math.abs(a - 35) * slope, 18 - Math.abs(a - twin) * .48) + 3 * Math.sin(a / 3.5));
    ridge(trees, 105, (a) => 95 + 5 * Math.sin((2 * a + 35) / 14) - Math.abs(a - 90) * .085);
  } else {
    const mountain = (a: number) => Math.min(96, 65 + Math.abs(a - shore) * .96, 74 + Math.abs(a - 36) * .67, 71 + Math.abs(a - 151) * .78);
    const mesa = (a: number, centre: number, w: number) => Math.max(0, Math.abs(a - centre) - w);
    const distant = {
      mountains: mountain,
      valley: (a: number) => 92 - Math.abs(a - shore) * .24 + 4 * Math.sin(a / 6 + peak),
      hills: (a: number) => 87 + 8 * Math.cos((a - focus) / 13) + 3 * Math.sin(a / 9),
      islands: (a: number) => Math.min(103, 83 + Math.abs(a - (30 + peak * 4)) * .76, 76 + Math.abs(a - 147) * .81),
      cliffs: (a: number) => 77 + Math.min(21, mesa(a, shore, 13) * 4, mesa(a, 158, 18) * 5, mesa(a, 10, 21) * 4),
      desert: (a: number) => Math.min(99, 69 + mesa(a, shore, 6) * 4, 81 + mesa(a, shore, 11) * 1.8, 78 + mesa(a, 148, 10) * 4, 81 + mesa(a, 26, 14) * 4),
    };
    const smooth = terrain === 'hills' || terrain === 'desert';
    ridge(far, 105, distant[terrain], !smooth);
    if (terrain === 'mountains') {
      let caps = '';
      for (let i = 0; i < width; i += 2) {
        const h = Math.round(mountain(i / scale));
        if (h < 80) caps += `M${i} ${h}h2V${79 + roll(4)}h-2Z`;
      }
      body += `<path fill="#fffbe7" opacity=".73" d="${caps}"/>`;
    }
    ridge(trees, smooth ? 132 : 105, (a) => {
      if (terrain === 'islands') return Math.min(104, 93 + Math.abs(a - 14) * .45, 94 + Math.abs(a - 161) * .46);
      if (terrain === 'desert') return 99 + 7 * Math.sin((a - shore) / 19);
      if (terrain === 'cliffs') return 100 - Math.max(0, 16 - mesa(a, shore, 16) * 5, 18 - mesa(a, 4, 23) * 4);
      return 97 + 5 * Math.cos((a - focus) / 13) - Math.abs(a - focus) * .086;
    }, !smooth);
  }
  const inlet = lock ? 90 : shore;
  const dry = !lock && (terrain === 'desert' || terrain === 'hills');
  if (dry) {
    // Gently lit edges on two overlapping dunes or meadows.
    const crest = (a: number) => 106 + 7 * Math.sin((a - focus) / 19);
    body += '<g opacity=".56">';
    ridge(glow, 132, crest, false);
    ridge(far, 132, (a) => crest(a) + 2, false);
    body += '</g>';
    ridge(trees, 132, (a) => 113 + 9 * Math.sin((a - focus) / 26 + 2), false);
  } else {
    body += rect('url(#lake)', 0, 101, width, 31);
    if (!lock && terrain === 'cliffs') {
      const fall = shore * scale;
      body += rect(glow, fall - 4, 83, 9, 21) + rect(glow, fall - 9, 103, 19, 2);
      body += `<g fill="#fff" opacity=".6"><path d="M${fall - 3} 84h2v13h-2ZM${fall + 1} 88h1v14h-1ZM${fall - 6} 102h13v2h-13Z"/></g>`;
      if (motion === 'cycle') body += waterfallCycle(fall, glow, trees);
    }
    const cycle = motion === 'cycle' && !lock && terrain === 'islands' && feature === 'lighthouse';
    const bands: string[] = Array(cycle ? tidePhases : 1).fill('');
    const spread = terrain === 'islands' && !lock ? 90 : 41;
    for (let i = 0; i < 52 * scale; i++) {
      const a = (inlet - spread) * scale + roll(2 * spread * scale);
      const row = roll(25);
      const end = a + 2 + roll(8);
      // Stagger adjacent rows and let the highlights travel along each streak.
      // Splitting a run consumes no extra randomness from the landscape seed.
      for (let left = a; left < end;) {
        const edge = cycle ? Math.min(left + 3, end) : end;
        const index = cycle ? tidePhases - 1 - (Math.floor(left / 3) + row * 5) % tidePhases : 0;
        bands[index] += `M${left} ${101 + row}h${edge - left}v1H${left}Z`;
        left = edge;
      }
    }
    body += cycle ? lighthouseRipples(bands, glow, trees) : `<path fill="${glow}" opacity=".68" d="${bands[0]}"/>`;
  }
  function bank(a: number) {
    if (lock) return 125 - Math.abs(a - 90) * .28;
    if (dry) return 117 + 10 * Math.sin((a - focus) / 20);
    if (terrain === 'islands') return 129 - Math.max(0, 18 - a, a - 159);
    if (terrain === 'valley') return 107 + 19 * Math.exp(-(((a - inlet) / 16) ** 2)) - Math.abs(a - inlet) * .09;
    return 125 - Math.abs(a - inlet) * .28;
  }
  ridge(near, 132, bank, !dry);
  if (lock || terrain === 'mountains' || terrain === 'valley') {
    for (let a = 0; a < width; a += lock ? 6 : 3) {
      const u = a / scale;
      if (Math.abs(u - inlet) < 23 || (!lock && Math.abs(u - focus) < 16)) continue;
      const h = lock ? 5 + roll(9) + Math.floor(Math.max(0, Math.abs(a - 180) - 100) / 9)
        : 3 + roll(7) + Math.floor(Math.max(0, Math.abs(u - 90) - 60) * .43);
      const top = Math.round(bank(u)) - h;
      let pine = `M${a} ${top}h1v${h + 3}h-1Z`;
      for (let j = 2; j < h; j += lock ? 2 : 3) {
        const span = Math.floor(j / 3) + 1;
        pine += `M${a - span} ${top + j}h${2 * span + 1}v${h + 3 - j}H${a - span}Z`;
      }
      body += path(near, pine);
    }
  }
  if (lock) return svg(width, 132, body);
  // Step down from the flat shelf into the bank. The island stops at the waterline.
  const centre = focus * scale;
  const slope = terrain === 'islands'
    ? 'v1h3v2h4v2h3v2h5v2h3v2'
    : 'v2h4v2h2v3h4v3h2v2h4v4h2v3h4v5h3v6';
  const half = `M${centre} 102h${ledge}${slope}H${centre}Z`;
  body += path(near, half + half.replaceAll('h', 'h-'));
  if (terrain === 'islands') {
    body += `<path opacity=".55" fill="${trees}" d="M${focus * scale - 17} 114h34v1h-34ZM${focus * scale - 10} 116h19v1h-19ZM${focus * scale - 4} 118h7v1h-7Z"/>`;
  }
  const terrainSvg = svg(width, 132, body);
  // Draw the sprite and the disc in the unstretched viewport. The terrain can
  // span any panel width while the pixel grid and sun stay square and round.
  const diagonal = Math.hypot(width, banner ? width / 3 : 132) / Math.SQRT2;
  const disc = (size: number, shift = 0, rise = 0) => `<circle cx="${100 * (x + shift / scale) / 180}%" cy="${100 * y / 132 + 100 * rise / (banner ? 60 : 132)}%" r="${100 * size / diagonal}%"`;
  const light = celestial === 'moon' ? '#faffff' : '#fff9d1';
  const halo = skyLight[celestial];
  // A cooler sky keeps the pale moons visible against the daytime haze.
  const colour = day && celestial !== 'sun' ? '#6277c4' : halo.colour;
  // Bias the brightest point towards the lit side of the crescent.
  const focusPoint = celestial === 'crescent' ? ' fx="44%" fy="55%"' : '';
  let orb = `<defs><radialGradient id="halo"${focusPoint}>
    ${halo.stops.map(([offset, opacity]) => `<stop offset="${offset}" stop-color="${colour}" stop-opacity="${opacity}"/>`).join('')}
    <stop offset="1" stop-color="${colour}" stop-opacity="0"/>
  </radialGradient></defs>${disc(r * halo.spread)} fill="url(#halo)"/>`;
  if (celestial === 'crescent') {
    orb += `<mask id="phase">${disc(r)} fill="white"/>${disc(r, 4, -3)} fill="black"/></mask>`;
    orb += `<rect width="100%" height="100%" fill="${light}" mask="url(#phase)"/>`;
  } else {
    orb += disc(r) + ` fill="${light}"/>`;
    if (celestial === 'moon') orb += disc(2, -3, 2) + ` fill="${haze}" opacity=".5"/>` + disc(1, 2, -3) + ` fill="${haze}" opacity=".55"/>`;
  }
  const sprite = featureSvg(feature, near, glow);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%" shape-rendering="crispEdges">
    ${terrainSvg}
    ${orb}
    <svg x="${100 * (focus - w / 2) / 180}%" y="${78.6 - h}%" width="${100 * w / 180}%" height="${h}%" viewBox="0 0 12 12" preserveAspectRatio="xMidYMax meet">${right ? sprite : `<g transform="translate(12 0) scale(-1 1)">${sprite}</g>`}</svg>
  </svg>`;
}
