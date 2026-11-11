// `bun test` in packages/design: the eye's grids and blink, and the contrast of each theme.
import { expect, test } from 'bun:test';

import { BLINK, EYE_16, EYE_32, EYE_COLORS, blinkClosure, eyeRows, eyeRuns, themes, type PixelArt } from '../src';

const EYES: [string, PixelArt][] = [
  ['EYE_32', EYE_32],
  ['EYE_16', EYE_16],
];

test.each(EYES)('%s is a square grid of known colours', (_name, eye) => {
  expect(eye.rows.length).toBe(eye.size);
  for (const row of eye.rows) {
    expect(row.length).toBe(eye.size);
    for (const c of row) expect(c === '.' || c in EYE_COLORS).toBe(true);
  }
});

test.each(EYES)('%s: the runs paint the same pixels as the rows', (_name, eye) => {
  for (const closure of [0, 0.5, 1]) {
    const key = Object.fromEntries(Object.entries(EYE_COLORS).map(([c, hex]) => [hex, c]));
    const canvas = Array.from({ length: eye.size }, () => Array<string>(eye.size).fill('.'));
    for (const r of eyeRuns(eye, closure)) for (let x = r.x; x < r.x + r.width; x++) canvas[r.y]![x] = key[r.color]!;
    expect(canvas.map((row) => row.join(''))).toEqual(eyeRows(eye, closure));
  }
});

test.each(EYES)('%s: a blink keeps the outline and ends in the two lid colours', (_name, eye) => {
  const shape = (rows: readonly string[]) => rows.map((row) => row.replace(/[^.]/g, '#'));
  expect(eyeRows(eye, 0)).toEqual([...eye.rows]);
  for (const closure of [0.25, 0.5, 1]) expect(shape(eyeRows(eye, closure))).toEqual(shape(eye.rows));

  const half = eyeRows(eye, 0.5);
  expect(half.join('')).toContain('P');
  expect(half[0]).not.toMatch(/[^.O]/);

  const shut = eyeRows(eye, 1);
  shut.forEach((row, y) => expect(row).not.toMatch(y < eye.size / 2 ? /[^.O]/ : /[^.D]/));
});

test('a blink closes, holds and opens', () => {
  const end = BLINK.close + BLINK.hold + BLINK.open;
  expect(blinkClosure(-1)).toBe(0);
  expect(blinkClosure(0)).toBe(0);
  expect(blinkClosure(BLINK.close / 2)).toBe(0.5);
  expect(blinkClosure(BLINK.close)).toBe(1);
  expect(blinkClosure(BLINK.close + BLINK.hold + BLINK.open / 2)).toBe(0.5);
  expect(blinkClosure(end)).toBe(0);
  expect(blinkClosure(end + 1000)).toBe(0);
  expect(end).toBeLessThan(BLINK.every);
});

/** WCAG 2 contrast ratio of two `#rrggbb` colours. */
const contrast = (a: string, b: string): number => {
  const luminance = (hex: string): number => {
    const [r, g, bl] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * bl!;
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};

test.each(Object.entries(themes))('%s: text has a contrast of 4.5 or more', (_name, t) => {
  const pairs: [string, string][] = [
    ...([t.bg, t.surface] as const).flatMap((on) => [t.fg, t.fg2, t.fg3, t.accent, t.negative, t.warning].map((ink): [string, string] => [ink, on])),
    [t.fg, t.surface2],
    [t.fg2, t.surface2],
    [t.accentInk, t.accent],
    [t.accentInk, t.accentPress],
  ];
  for (const [ink, on] of pairs) expect(`${ink} on ${on}: ${contrast(ink, on) >= 4.5}`).toBe(`${ink} on ${on}: true`);
});
