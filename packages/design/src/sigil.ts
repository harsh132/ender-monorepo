import type { IconShape } from './icons';

/**
 * A sigil: the avatar of an address or a name. Four glyphs in a 2 × 2 arrangement on a 24 × 24
 * grid, chosen by a hash of the seed, so that one address always has one face.
 *
 * A filled shape takes the colour as its fill. The others are drawn as a line of `SIGIL_STROKE`
 * with round caps.
 */
export type SigilShape = { shape: IconShape; filled: boolean };

export const SIGIL_STROKE = 1.8;

/** The six glyphs, for the 12-point cell whose corner is at x, y. */
const GLYPHS: ((x: number, y: number) => SigilShape)[] = [
  (x, y) => ({ shape: ['path', `M${x} ${y}h12a12 12 0 0 1-12 12z`], filled: true }),
  (x, y) => ({ shape: ['path', `M${x + 12} ${y + 12}h-12a12 12 0 0 1 12-12z`], filled: true }),
  (x, y) => ({ shape: ['circle', x + 6, y + 6, 3.6], filled: false }),
  (x, y) => ({ shape: ['path', `M${x + 1.5} ${y + 10.5}l9-9`], filled: false }),
  (x, y) => ({ shape: ['path', `M${x + 12} ${y}v12a12 12 0 0 1-12-12z`], filled: true }),
  (x, y) => ({ shape: ['path', `M${x} ${y + 12}v-12a12 12 0 0 1 12 12z`], filled: true }),
];
const CELLS = [
  [0, 0],
  [12, 0],
  [0, 12],
  [12, 12],
] as const;

/** FNV-1a, 32 bits. Not for security: it only spreads the seeds over the glyphs. */
const hash = (text: string): number => {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
};

/** The seed's four shapes. Case does not count: a checksummed address and its lower-case form give the same sigil. */
export const sigil = (seed: string): SigilShape[] => {
  let h = hash(seed.toLowerCase());
  return CELLS.map(([x, y]) => {
    const glyph = GLYPHS[h % GLYPHS.length]!;
    h = Math.floor(h / GLYPHS.length);
    return glyph(x, y);
  });
};
