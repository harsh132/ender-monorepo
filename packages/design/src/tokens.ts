/**
 * The design's values. Plain data: the mobile app reads them in React Native styles, and the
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

  // The materials of Instrument. The colours with an alpha lie on a blur of what is behind them.
  /** A part that floats above the page: a menu, a pressed row. */
  raised: string;
  /** A hairline that must show more than `line`: the border of a menu or of a field. */
  line2: string;
  accentHover: string;
  /** A bottom sheet, and `shade` on the page behind it. */
  sheet: string;
  shade: string;
  /** A tile and a field that lie on the blurred page: the search grid and the search field. */
  tile: string;
  field: string;
  /** The dock: its glass, the border of the glass, and the lens on the selected item. */
  glass: string;
  glassLine: string;
  lens: string;
  /** The tab selector: its track and the thumb on the selected tab. */
  track: string;
  thumb: string;
  /** The stage of the eye: the glow below it, the wash of accent behind it, and a dot of its grid. */
  floor: string;
  wash: string;
  gridDot: string;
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
  raised: '#1a1d1a',
  line2: 'rgba(239, 237, 227, 0.16)',
  accentHover: '#2bd699',
  sheet: '#0b0d0b',
  shade: 'rgba(0, 0, 0, 0.55)',
  tile: 'rgba(14, 16, 14, 0.94)',
  field: 'rgba(22, 25, 22, 0.92)',
  glass: 'rgba(239, 237, 227, 0.06)',
  glassLine: 'rgba(239, 237, 227, 0.14)',
  lens: 'rgba(239, 237, 227, 0.09)',
  track: '#101210',
  thumb: '#1a1d1a',
  floor: 'rgba(34, 200, 140, 0.32)',
  wash: 'rgba(34, 200, 140, 0.13)',
  gridDot: 'rgba(239, 237, 227, 0.17)',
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
  raised: '#fbfaf6',
  line2: '#c5c0b0',
  accentHover: '#0a5c40',
  sheet: '#f7f6f1',
  shade: 'rgba(20, 21, 15, 0.38)',
  tile: 'rgba(247, 246, 241, 0.96)',
  field: 'rgba(251, 250, 246, 0.95)',
  glass: 'rgba(247, 246, 241, 0.74)',
  glassLine: 'rgba(20, 21, 15, 0.1)',
  lens: 'rgba(20, 21, 15, 0.07)',
  track: '#e2dfd3',
  thumb: '#f7f6f1',
  floor: 'rgba(20, 21, 15, 0.2)',
  wash: 'rgba(13, 113, 80, 0.09)',
  gridDot: 'rgba(20, 21, 15, 0.15)',
};

export const themes = { dark, light };
export type ThemeName = keyof typeof themes;

/**
 * The shadows of one theme, in the syntax of CSS `box-shadow`, which React Native's `boxShadow`
 * also reads. The dark theme has edges of light where the light theme has shadows.
 */
export type Shadows = {
  /** The light on the top edge of a surface. */
  edge: string;
  /** The light on the top edge of the accent. */
  accentEdge: string;
  /** A card that lies on the page. */
  lift: string;
  /** A menu. */
  pop: string;
  sheet: string;
  glass: string;
  lens: string;
  thumb: string;
};

export const shadows: Record<ThemeName, Shadows> = {
  dark: {
    edge: 'inset 0 1px 0 rgba(255, 255, 255, 0.05)',
    accentEdge: 'inset 0 1px 0 rgba(255, 255, 255, 0.35)',
    lift: '0 0 0 0 transparent',
    pop: '0 24px 44px -20px #000',
    sheet: '0 -30px 60px -30px #000',
    glass: '0 24px 50px -22px rgba(0, 0, 0, 0.95), inset 0 1px 0 rgba(255, 255, 255, 0.07)',
    lens: 'inset 0 0 0 1px rgba(239, 237, 227, 0.1), inset 0 1px 0 rgba(255, 255, 255, 0.16), 0 6px 14px -8px rgba(0, 0, 0, 0.8)',
    thumb: 'inset 0 1px 0 rgba(255, 255, 255, 0.08), 0 4px 10px -6px #000',
  },
  light: {
    edge: 'inset 0 1px 0 rgba(255, 255, 255, 0.8)',
    accentEdge: 'inset 0 1px 0 rgba(255, 255, 255, 0.18)',
    lift: '0 1px 2px rgba(20, 21, 15, 0.07)',
    pop: '0 24px 44px -22px rgba(20, 21, 15, 0.4)',
    sheet: '0 -24px 50px -30px rgba(20, 21, 15, 0.45)',
    glass: '0 20px 40px -22px rgba(20, 21, 15, 0.4), inset 0 1px 0 rgba(255, 255, 255, 0.85)',
    lens: 'inset 0 0 0 1px rgba(20, 21, 15, 0.05), inset 0 1px 0 rgba(255, 255, 255, 0.5)',
    thumb: 'inset 0 1px 0 #fff, 0 1px 3px rgba(20, 21, 15, 0.16)',
  },
};

/** How parts move. The times are in milliseconds. */
export const motion = {
  /** The one curve, as the four numbers of a cubic Bézier: a fast start and a long, soft stop. */
  ease: [0.22, 1, 0.36, 1],
  time: {
    /** A press, a hover, a change of colour. */
    quick: 150,
    /** A part that changes its state: a chip, a switch, a fade. */
    state: 200,
    /** A part that moves in its place: the thumb of the tabs, the lens of the dock, a menu. */
    move: 300,
    /** A sheet, a page or the search field that comes in. */
    enter: 500,
  },
  /** The step between the parts of a list that come in one after the other. */
  stagger: 55,
} as const;

/** The font families. Each app loads the files and maps a weight to its own font name. */
export const fonts = {
  /** Amounts of money and of tokens that are the subject of a screen: the total, a typed amount. One weight. The file is in `fonts/`. */
  dot: 'Dotrice',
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
};

/** The type scale at phone size. Numbers in amounts use tabular figures. */
export const text = {
  /** The total, and the amount that the user types. */
  hero: { font: 'dot', size: 56, line: 62, weight: 400, tracking: -1.1 },
  /** The amount in a review and in a result. */
  headline: { font: 'dot', size: 38, line: 44, weight: 400, tracking: -0.8 },
  /** The name of a view: "Public addresses", "Settings". */
  title: { font: 'ui', size: 24, line: 30, weight: 600, tracking: -0.3 },
  /** The title of a bar and of a sheet. */
  section: { font: 'ui', size: 15, line: 20, weight: 600 },
  /** The first line of a row. */
  body: { font: 'ui', size: 14.5, line: 19, weight: 600 },
  /** The second line of a row. */
  meta: { font: 'ui', size: 12.5, line: 17, weight: 400 },
  caption: { font: 'ui', size: 12, line: 16, weight: 500 },
  address: { font: 'mono', size: 13.5, line: 19, weight: 500 },
} satisfies Record<string, TextStyle>;

/** Corner radii in points. Buttons, chips and the dock are pills. */
export const radius = { pill: 999, card: 22, field: 18 };
