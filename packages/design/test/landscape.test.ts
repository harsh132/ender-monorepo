import { expect, test } from 'bun:test';
import { addressPalette, avatarSvg, landscapeSvg, paletteNames } from '../src';

const address = '0x4f2a9c1b7e3d5a6082f1b4c7d9e0a3b5c6d7c81e';
const pictures = (seed: string) => [
  avatarSvg(seed),
  landscapeSvg(seed, 'light'),
  landscapeSvg(seed, 'dark'),
  landscapeSvg(seed, 'light', 'banner'),
  landscapeSvg(seed, 'light', 'panorama'),
];

test('the same address keeps its artwork across casing and whitespace changes', () => {
  expect(pictures('  ' + address.toUpperCase() + ' ')).toEqual(pictures(address));
  expect(pictures(address)).toEqual(pictures(address));
});

test('the whole address contributes, including the middle and last digit', () => {
  const original = pictures(address);
  for (const other of [address.replace('6082', '6982'), address.slice(0, -1) + 'a']) {
    pictures(other).forEach((image, i) => expect(image).not.toBe(original[i]));
  }
});

test('changing the time of day retains the terrain and landmarks', () => {
  for (const layout of ['home', 'banner', 'panorama'] as const) {
    const day = landscapeSvg(address, 'light', layout);
    const night = landscapeSvg(address, 'dark', layout);
    expect(day).not.toBe(night);
    const geometry = (image: string) => image.match(/ (?:d|cx|cy|r)="[^"]+"/g);
    expect(geometry(day)).toEqual(geometry(night));
  }
});

test('the lock screen shares only the chosen colours, regardless of the address', () => {
  for (const theme of ['light', 'dark'] as const) {
    const locked = landscapeSvg('', theme, 'lock', 'Tide');
    expect(landscapeSvg(address, theme, 'lock', 'Tide')).toBe(locked);
    expect(landscapeSvg(address, theme, 'lock', 'Iris')).not.toBe(locked);
    expect(locked).not.toMatch(/href|<script|NaN|Infinity|undefined/);
  }
});

test('the sun and halo stay outside the stretched terrain at the same relative position', () => {
  const position = (layout: 'home' | 'panorama' | 'banner') => {
    const image = landscapeSvg(address, 'light', layout);
    const discs = image.split('</svg>')[1]!.match(/<circle cx="[\d.]+%" cy="[\d.]+%" r="[\d.]+%"/g);
    expect(discs).toHaveLength(2);
    return discs!.map((disc) => disc.split(' r=')[0]);
  };
  expect(position('panorama')).toEqual(position('home'));
  position('banner');
});

test('a Home palette recolours the same landmarks without changing the generated address artwork', () => {
  const automatic = addressPalette(address);
  const original = pictures(address);
  expect(avatarSvg(address, automatic)).toBe(original[0]!);
  expect(landscapeSvg(address, 'dark', 'home', automatic)).toBe(original[2]!);
  const geometry = (svg: string) => svg.replace(/#[a-f0-9]{6}/gi, '#colour');
  const avatars = new Set<string>();
  for (const palette of paletteNames) {
    const avatar = avatarSvg(address, palette);
    avatars.add(avatar);
    expect(geometry(avatar)).toBe(geometry(original[0]!));
    for (const theme of ['light', 'dark'] as const) {
      const chosen = landscapeSvg(address, theme, 'home', palette);
      expect(geometry(chosen)).toBe(geometry(landscapeSvg(address, theme)));
    }
  }
  expect(avatars.size).toBe(paletteNames.length);
  expect(pictures(address)).toEqual(original);
});

test('names and addresses never enter SVG markup', () => {
  for (const seed of [address, '"><image href="https://example.com"/>', '0zk1' + 'a'.repeat(123)]) {
    for (const image of pictures(seed)) {
      expect(image).not.toContain(seed);
      expect(image).not.toMatch(/href|<script|NaN|Infinity|undefined/);
    }
  }
});
