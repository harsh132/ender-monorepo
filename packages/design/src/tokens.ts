/**
 * The Hearth design's values. Plain data: the mobile app reads them in React Native styles, and the
 * extension turns them into CSS.
 */

/** The colours of one theme. Each is a CSS colour string, which React Native also accepts. */
export type Theme = {
  /** The page. */
  bg: string;
  /** Cards, fields and tiles on the page. */
  surface: string;
  /** A raised or selected part on a surface. */
  surface2: string;
  /** Hairline borders and dividers. */
  line: string;
  /** Text. */
  fg: string;
  /** Text of the second rank: sub lines and labels. */
  fg2: string;
  /** Text of the third rank: captions. Still readable on `bg` and `surface`. */
  fg3: string;
  /** The one accent: the main action, links, the private mark, and money that came in. */
  accent: string;
  accentPress: string;
  /** Text and icons on the accent. */
  accentInk: string;
  negative: string;
  warning: string;
};

/** Near-black surfaces with cream text, and Canon Thermal's green. */
export const dark: Theme = {
  bg: '#050605',
  surface: '#101210',
  surface2: '#1a1d1a',
  line: 'rgba(239, 237, 227, 0.1)',
  fg: '#efede3',
  fg2: '#a8a99b',
  fg3: '#85867a',
  accent: '#22c88c',
  accentPress: '#17a473',
  accentInk: '#08170f',
  negative: '#ff6b60',
  warning: '#e0a33a',
};

/** Canon Paper. */
export const light: Theme = {
  bg: '#ece9e0',
  surface: '#f7f6f1',
  surface2: '#e2dfd3',
  line: '#d3cfc1',
  fg: '#14150f',
  fg2: '#55574d',
  fg3: '#676458',
  accent: '#0d7150',
  accentPress: '#0a5c40',
  accentInk: '#f7f6f1',
  negative: '#b3261e',
  warning: '#8a5a00',
};

export const themes = { dark, light };
export type ThemeName = keyof typeof themes;

/** The font families. Each app loads the files and maps a weight to its own font name. */
export const fonts = {
  /** Amounts and large headings. Weight 500 only. */
  display: 'Newsreader',
  /** The interface. Weights 400 to 700. */
  ui: 'Geist',
  /** Addresses and hashes. */
  mono: 'Geist Mono',
};

export type TextStyle = {
  font: keyof typeof fonts;
  /** Size, line height and letter spacing in points (CSS pixels). */
  size: number;
  line: number;
  weight: 400 | 500 | 600 | 700;
  tracking?: number;
  uppercase?: true;
};

/** The type scale at phone size. Numbers in amounts use tabular figures. */
export const text = {
  hero: { font: 'display', size: 56, line: 62, weight: 500, tracking: -1.1 },
  headline: { font: 'display', size: 34, line: 40, weight: 500, tracking: -0.4 },
  title: { font: 'ui', size: 26, line: 32, weight: 700 },
  section: { font: 'ui', size: 19, line: 24, weight: 600 },
  body: { font: 'ui', size: 16, line: 22, weight: 500 },
  meta: { font: 'ui', size: 14, line: 20, weight: 400 },
  caption: { font: 'ui', size: 12, line: 16, weight: 500 },
  overline: { font: 'ui', size: 11.5, line: 16, weight: 500, tracking: 0.6, uppercase: true },
  address: { font: 'mono', size: 13, line: 18, weight: 400 },
} satisfies Record<string, TextStyle>;

/** Corner radii in points. Buttons, chips and the dock are pills. */
export const radius = { pill: 999, card: 22, field: 18 };
