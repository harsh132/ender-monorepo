// Ender's sponsor for the default build: the proof of concept's (Canon's hosted one), which pays the
// network fee of private spends on Sepolia, with no fee. A check never builds with it: it builds with
// a local stand-in, or with none (`--no-sponsor`), and stops when a build has this URL.
export const SPONSOR = { url: 'https://canon-sponsor.prakashharsh32.workers.dev', chainIds: [11155111] };
