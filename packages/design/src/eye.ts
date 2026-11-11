/**
 * The eye: Ender's icon and mascot. Pixel art, as data: each app draws the runs as rectangles, at a
 * whole multiple of the grid, with no smoothing.
 *
 * `EYE_32` is the original Ender Wallet icon without its background square. `EYE_16` is its own
 * drawing for the 16-pixel toolbar icon: the large grid does not halve cleanly.
 */

/** One character for each pixel. `.` is transparent; every other character is a key of `EYE_COLORS`. */
export type PixelArt = { size: number; rows: readonly string[] };

export const EYE_COLORS: Readonly<Record<string, string>> = {
  /** The outline's upper part, and the upper lid. */
  O: '#113f30',
  /** The outline's lower part, and the lower lid. */
  D: '#0a261e',
  H: '#aaffd0',
  L: '#56eb98',
  M: '#2bbe74',
  S: '#1a744a',
  /** The pupil. */
  P: '#04100b',
};

export const EYE_32: PixelArt = {
  size: 32,
  rows: [
    '................................',
    '............OOOOOOOO............',
    '.........OOOOOOOOOOOOOO.........',
    '........OOOOHHLLLLLLOOOO........',
    '......OOOOHHHLLLLLLLLLOOOO......',
    '.....OOOHHHHLLLLLLLLLLMMOOO.....',
    '....OOOHHHHLLLLPPLLLLMMMMOOO....',
    '....OOHHHHLLLLLPPLLLMMMMMMOO....',
    '...OOHHHHHHLLLLPPLLMMMMMMMMOO...',
    '..OOOHHHHHHLLLLPPLMMMMMMMMSOOO..',
    '..OOHHHLHHHLLLLPPMMMMMMMMSSSOO..',
    '..OOHHLLLLLLLLPPPPMMMMMMSSSSOO..',
    '.OOHHLLLLLLLLLPPPPMMMMMSSSSSSOO.',
    '.OOHLLLLLLLLLLPPPPMMMMSSSSSSSOO.',
    '.OOLLLLLLLLLLMPPPPMMMSSSSSSSSOO.',
    '.OOLLLLLLLLLMMPPPPMMSSSSSSSSOOO.',
    '.DDLLLLLLLLMMMPPPPMSSSSSSSSOODD.',
    '.DDLLLLLLLMMMMPPPPSSSSSSSSOOODD.',
    '.DDLLLLLLMMMMMPPPPSSSSSSSOOOODD.',
    '.DDLLLLLMMMMMMPPPPSSSSSSOOOOODD.',
    '..DDLLLMMMMMMMPPPPSSSSSOOOOODD..',
    '..DDLLMMMMMMMMSPPSSSSSOOOOOODD..',
    '..DDDMMMMMMMMSSPPSSSSOOOOOODDD..',
    '...DDDMMMMMMSSSPPSSSOOOOOODDD...',
    '....DDDMMMMSSSSPPSSOOOOOODDD....',
    '....DDDDMMSSSSSPPSOOOOOODDDD....',
    '.....DDDDDSSSSSSSOOOOODDDDD.....',
    '......DDDDDDSSSSOOOODDDDDD......',
    '........DDDDDDDDDDDDDDDD........',
    '.........DDDDDDDDDDDDDD.........',
    '............DDDDDDDD............',
    '................................',
  ],
};

export const EYE_16: PixelArt = {
  size: 16,
  rows: [
    '.....OOOOOO.....',
    '...OOHHLLLLOO...',
    '..OHHHLLLLLLMO..',
    '.OHHHLLLLLLLLMO.',
    '.OHHLLLPPLLLMMO.',
    'OHHLLLLPPLMMMMSO',
    'OHLLLLPPPPMMMSSO',
    'OLLLLLPPPPMMSSSO',
    'DLLLLMPPPPMSSSSD',
    'DLLLMMPPPPSSSSSD',
    'DLLMMMMPPSSSSSOD',
    '.DMMMMMPPSSSSOD.',
    '.DMMMMSSSSSSOOD.',
    '..DMMSSSSSSOOD..',
    '...DDSSSSOODD...',
    '.....DDDDDD.....',
  ],
};

/**
 * The eye with its lids closed by `closure`, from 0 (open) to 1 (shut). The lids come from the top
 * and the bottom and meet in the middle; they cover only the eye's own pixels, so its outline stays.
 * A closure that is not a number counts as open.
 */
export const eyeRows = (eye: PixelArt, closure = 0): string[] => {
  // `closure > 0` is false for NaN, which every other comparison would let through as "shut".
  const lid = Math.round(((closure > 0 ? Math.min(1, closure) : 0) * eye.size) / 2);
  return eye.rows.map((row, y) => (y >= lid && y < eye.size - lid ? row : row.replace(/[^.]/g, y < eye.size / 2 ? 'O' : 'D')));
};

/** A horizontal line of pixels in one colour. */
export type Run = { x: number; y: number; width: number; color: string };

/** The rectangles to draw, one for each run of a colour in a row. */
export const eyeRuns = (eye: PixelArt, closure = 0): Run[] =>
  eyeRows(eye, closure).flatMap((row, y) =>
    [...row.matchAll(/([^.])\1*/g)].map((m) => ({ x: m.index, y, width: m[0].length, color: EYE_COLORS[m[1]!]! })),
  );

/** The blink, in milliseconds: it closes fast, stays shut for a moment, and opens more slowly. */
export const BLINK = { every: 5000, close: 120, hold: 60, open: 200 };

/** The closure at `ms` after a blink starts. 0 before it and after it. */
export const blinkClosure = (ms: number): number => {
  if (!(ms >= 0)) return 0;
  if (ms < BLINK.close) return ms / BLINK.close;
  if (ms < BLINK.close + BLINK.hold) return 1;
  return Math.max(0, 1 - (ms - BLINK.close - BLINK.hold) / BLINK.open);
};
