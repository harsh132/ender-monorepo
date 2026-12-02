// `bun test` in packages/design: the eye's grids and blink, and the contrast of each theme.
import { expect, test } from 'bun:test';

import { BLINK, EYE_16, EYE_32, EYE_COLORS, blinkClosure, eyeRows, eyeRuns, sigilSvg, themes, type PixelArt } from '../src';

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

  // Half shut: a quarter of the rows under each lid, and the middle as drawn.
  const quarter = eye.size / 4;
  eyeRows(eye, 0.5).forEach((row, y) => {
    if (y < quarter) expect(row).not.toMatch(/[^.O]/);
    else if (y >= eye.size - quarter) expect(row).not.toMatch(/[^.D]/);
    else expect(row).toBe(eye.rows[y]!);
  });

  const shut = eyeRows(eye, 1);
  shut.forEach((row, y) => expect(row).not.toMatch(y < eye.size / 2 ? /[^.O]/ : /[^.D]/));
});

test.each(EYES)('%s: the lid moves by whole rows, and a closure out of range is clamped', (_name, eye) => {
  // The first row that a lid changes: the rows above it are outline only.
  const first = eye.rows.findIndex((row) => /[^.O]/.test(row));
  const closureFor = (rows: number) => rows / (eye.size / 2);
  expect(eyeRows(eye, closureFor(first + 0.4))[first]).toBe(eye.rows[first]!);
  expect(eyeRows(eye, closureFor(first + 0.5))[first]).not.toMatch(/[^.O]/);

  expect(eyeRows(eye, -1)).toEqual([...eye.rows]);
  expect(eyeRows(eye, Number.NaN)).toEqual([...eye.rows]);
  expect(eyeRows(eye, 2)).toEqual(eyeRows(eye, 1));
});

test('a blink closes, holds and opens', () => {
  const end = BLINK.close + BLINK.hold + BLINK.open;
  expect(blinkClosure(-1)).toBe(0);
  expect(blinkClosure(0)).toBe(0);
  expect(blinkClosure(BLINK.close / 2)).toBe(0.5);
  expect(blinkClosure(BLINK.close)).toBe(1);
  expect(blinkClosure(BLINK.close + BLINK.hold - 1)).toBe(1);
  expect(blinkClosure(BLINK.close + BLINK.hold)).toBe(1);
  expect(blinkClosure(BLINK.close + BLINK.hold + BLINK.open / 2)).toBe(0.5);
  expect(blinkClosure(Number.NaN)).toBe(0);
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
    [t.accentInk, t.accentHover],
    // Instrument's surfaces that have no alpha. The others lie on a blur, and the picture checks them.
    ...([t.raised, t.sheet, t.thumb] as const).flatMap((on) => [t.fg, t.fg2, t.fg3].map((ink): [string, string] => [ink, on])),
    [t.fg2, t.track],
  ];
  for (const [ink, on] of pairs) expect(`${ink} on ${on}: ${contrast(ink, on) >= 4.5}`).toBe(`${ink} on ${on}: true`);
});

/** The four symbols of a sigil, without their places. */
const symbols = (svg: string): string[] => svg.split("<g transform='").slice(1).map((s) => s.slice(s.indexOf('>')));

test('a sigil is a square picture of four symbols, the same for one seed in any case', () => {
  const a = sigilSvg('0x4F2A9c1b7e3d5a6082f1b4c7d9e0a3b5c6d7C81E', { size: 20, foreground: 'red', background: 'blue' });
  expect(a.startsWith('<svg')).toBe(true);
  expect(a).toContain('viewBox="0 0 20 20"');
  expect(a).not.toContain('style=');
  expect(symbols(a).length).toBe(4);
  expect(a).toContain("fill='red'");
  expect(a).toContain('<rect fill="blue"');
  expect(sigilSvg('0x4f2a9c1b7e3d5a6082f1b4c7d9e0a3b5c6d7c81e', { size: 20, foreground: 'red', background: 'blue' })).toBe(a);
  // Seeds spread over the symbols: a hundred seeds must not share faces.
  const faces = new Set(Array.from({ length: 100 }, (_, i) => symbols(sigilSvg(`seed-${i}`)).join()));
  expect(faces.size).toBeGreaterThan(95);
});

test('each syllable of the two lists draws', () => {
  // Enough seeds to use each first and each second syllable: the library throws for a syllable that it does not know.
  for (let i = 0; i < 4000; i++) expect(() => sigilSvg(`seed-${i}`, { size: 64 })).not.toThrow();
});

test('addresses that differ in the last character only get different symbols in each place', () => {
  // The full symbols, which are all different: the simple ones have 10 and 13 shapes only.
  const faces = [...'0123456789abcdef'].map((c) => symbols(sigilSvg(`0x4f2a9c1b7e3d5a6082f1b4c7d9e0a3b5c6d7c81${c}`, { size: 64 })));
  for (let place = 0; place < 4; place++) expect(new Set(faces.map((f) => f[place])).size).toBeGreaterThan(12);
});
