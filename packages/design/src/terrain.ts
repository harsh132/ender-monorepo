import { pictureSeed } from './pictureSeed';

// These silhouettes share a 12 × 12 grid. Each one stands on the last row.
// The lit cutouts are large enough to survive the 24px account menu.
const features = {
  pine: ['M5 0h2v2h1v2h1v1H8v1h1v1h1v1H9v1h2v1H7v2H5v-2H1V9h2V8H2V7h1V6h1V5H3V4h1V2h1Z'],
  palm: ['M5 12V9h1V5H4v1H3v2H2V5h1V4h2V3H2v1H0V2h1V1h4v1h1V1h2V0h3v2H9v1H8v1h3v1h1v3h-1V7h-1V6H8v4H7v2Z'],
  oak: ['M5 12V9H4V8H2V7H1V4h1V2h2V1h4v1h2v2h1v3H9v1H7v4Z'],
  tower: ['M2 12V2h2v2h1V2h2v2h1V2h2v10Z', 'M4 6h1v2H4ZM7 6h1v2H7ZM5 10h2v2H5Z'],
  lighthouse: ['M3 12V9h1V6H3V5h1V3H3V2h2V1h2v1h2v1H8v2h1v1H8v3h1v3Z', 'M5 3h2v2H5ZM4 7h4v1H4ZM5 10h1v2H5Z'],
  cabin: ['M1 12V7H0V6h1V5h1V4h1V3h1V2h1V1h2v1h1v1h1V1h2v5h1v1h-1v5Z', 'M3 8h2v2H3ZM7 8h2v4H7ZM5 5h2v1H5Z'],
  windmill: ['M3 12V9h1V6h1V4h2v2h1v3h1v3ZM4 5V4H2V3H1V1h2v1h1v1h1v2ZM7 5V3h1V2h1V1h2v2h-1v1H8v1ZM4 5H2v1H1v2h2V7h1ZM8 5h2v1h1v2H9V7H8Z', 'M5 9h2v3H5ZM5 4h2v1H5Z'],
  cactus: ['M5 12V8H2V7H1V3h2v3h2V1h2v6h2V4h2v4h-1v1H7v3Z'],
  arch: ['M0 12V9h1V5h1V3h2V2h5v1h2v3h1v6H9V9H8V6H7V5H5v1H4v2H3v4Z'],
} as const;

// Width of the bottom row, including the opening between the feet of an arch.
const footprints = {
  pine: 2, palm: 2, oak: 2, tower: 8, lighthouse: 6, cabin: 10, windmill: 6, cactus: 2, arch: 12,
} satisfies Record<keyof typeof features, number>;

export const terrains = {
  mountains: ['pine', 'tower', 'cabin'],
  islands: ['palm', 'lighthouse'],
  valley: ['pine', 'cabin', 'windmill'],
  cliffs: ['lighthouse', 'arch', 'tower'],
  hills: ['oak', 'windmill', 'cabin'],
  desert: ['cactus', 'arch'],
} as const satisfies Record<string, readonly (keyof typeof features)[]>;

const terrainNames = Object.keys(terrains) as (keyof typeof terrains)[];
const skies = ['clear', 'stars', 'clouds', 'aurora'] as const;
const bodies = ['sun', 'crescent', 'moon'] as const;

/** Keep artwork choices independent of the palette and the number of pixels drawn. */
export function terrainOf(address: string) {
  const key = address.trim().toLowerCase();
  const pick = <T>(name: string, list: readonly T[]): T => list[pictureSeed(name + ':' + key) % list.length]!;
  const terrain = pick('region', terrainNames);
  const feature = pick('feature', terrains[terrain]);
  // Preserve the original four-way assignment. Only the retired fourth slot
  // is redistributed among the three remaining bodies.
  const bodySeed = pictureSeed('body:' + key);
  const body = bodies[bodySeed % 4] ?? bodies[bodySeed % bodies.length]!;
  const seed = pictureSeed(key);
  return {
    terrain, feature, footprint: footprints[feature], sky: pick('sky', skies), body,
    right: Boolean(seed & 8), peak: (seed >>> 4) % 6, height: (seed >>> 8) % 5, radius: (seed >>> 12) % 3,
  };
}

export function featureSvg(name: keyof typeof features, ink: string, light: string) {
  const [shape, windows] = features[name];
  return `<path fill="${ink}" d="${shape}"/>` + (windows ? `<path fill="${light}" d="${windows}"/>` : '');
}
