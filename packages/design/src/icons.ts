/**
 * The interface icons, as data: each app draws them with its own SVG elements (`<svg>` in the
 * extension, `react-native-svg` on mobile).
 *
 * Every icon is on a 24 × 24 grid, drawn with a stroke of 2, round caps and joins, and no fill.
 */
export type IconShape =
  | readonly ['path', d: string]
  | readonly ['circle', cx: number, cy: number, r: number]
  | readonly ['rect', x: number, y: number, width: number, height: number, rx: number];

export const icons = {
  send: [['path', 'M7 17 17 7M8 7h9v9']],
  receive: [['path', 'M17 7 7 17M16 17H7V8']],
  back: [['path', 'M15 5l-7 7 7 7']],
  chevronDown: [['path', 'M6 9l6 6 6-6']],
  chevronRight: [['path', 'M9 6l6 6-6 6']],
  close: [['path', 'M6 6l12 12M18 6 6 18']],
  check: [['path', 'M5 12.5l4.5 4.5L19 7.5']],
  copy: [
    ['rect', 9, 9, 11, 11, 2],
    ['path', 'M5 15V5a1 1 0 0 1 1-1h10'],
  ],
  plus: [['path', 'M12 5v14M5 12h14']],
  search: [
    ['circle', 11, 11, 7],
    ['path', 'M20 20l-3.6-3.6'],
  ],
  archive: [
    ['rect', 3, 4, 18, 5, 1.5],
    ['path', 'M5 9v9a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9M10 13h4'],
  ],
  link: [['path', 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1']],
  nodes: [
    ['circle', 6, 6, 2.2],
    ['circle', 18, 6, 2.2],
    ['circle', 12, 18, 2.2],
    ['path', 'M8.2 6h7.6M7.1 7.9l3.8 8.2M16.9 7.9l-3.8 8.2'],
  ],
  sync: [['path', 'M20 11a8 8 0 0 0-14.6-4M4 4v4h4M4 13a8 8 0 0 0 14.6 4M20 20v-4h-4']],
  scan: [['path', 'M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3M7 12h10']],
  home: [['path', 'M4 10.5 12 4l8 6.5V19a1 1 0 0 1-1 1h-4v-6H9v6H5a1 1 0 0 1-1-1z']],
  portfolio: [
    ['circle', 12, 12, 9],
    ['path', 'M12 3v9h9'],
  ],
  swap: [['path', 'M4 8h15M15 4l4 4-4 4M20 16H5M9 12l-4 4 4 4']],
  flip: [['path', 'M8 4v15M4 15l4 4 4-4M16 20V5M12 9l4-4 4 4']],
  /** The private mark. */
  shield: [['path', 'M12 3 5 6v6c0 4.5 3 7.5 7 9 4-1.5 7-4.5 7-9V6z']],
  /** A name, such as mira.eth. */
  at: [
    ['circle', 12, 12, 4],
    ['path', 'M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-3.9 7.9'],
  ],
  globe: [
    ['circle', 12, 12, 9],
    ['path', 'M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18'],
  ],
  /** Show a hidden value. Not the mascot: that is `eye.ts`. */
  show: [
    ['path', 'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z'],
    ['circle', 12, 12, 2.8],
  ],
  bell: [
    ['path', 'M18 9a6 6 0 0 0-12 0c0 6.5-2.5 8-2.5 8h17S18 15.5 18 9'],
    ['path', 'M10.2 20.5a2 2 0 0 0 3.6 0'],
  ],
  fingerprint: [['path', 'M6 11a6 6 0 0 1 12 0v3M12 11c0 4 0 7-1.5 10M9 20c.8-3 .5-6 .5-9a2.5 2.5 0 0 1 5 0c0 4 0 6-.8 9M6 15v2']],
  words: [['path', 'M5 6h14M5 12h14M5 18h8']],
  lock: [
    ['rect', 5, 11, 14, 10, 2.5],
    ['path', 'M8 11V7.5a4 4 0 0 1 8 0V11'],
  ],
  settings: [
    ['circle', 12, 12, 3],
    [
      'path',
      'M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
    ],
  ],
} as const satisfies Record<string, readonly IconShape[]>;

export type IconName = keyof typeof icons;
