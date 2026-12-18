// `bun test` in packages/engine. RAILGUN's proving files: the R2 copy, then RAILGUN's gateway. It
// runs RAILGUN's own downloader with the build's patches.
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test';
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { engineBuildOptions } from '../build.mjs';
import VKEY_HASHES from '../src/vkey-hashes.json';

const COPY = 'https://sync.ender.money/circuits/';
const GATEWAY = 'https://ipfs-lb.com/ipfs/';
const PATH = 'QmUsmnK4PFc7zDp2cmC4wBZxYLjNyRgWfs5GNcJJ2uLcpU/circuits/01x02/vkey.json';

const dir = mkdtempSync(join(tmpdir(), 'ender-circuits-'));
const artifacts = join(dirname(require.resolve('@railgun-community/wallet')), 'services', 'artifacts');
const { entryPoints: _, ...options } = { entryPoints: [], ...engineBuildOptions({ dev: true, wakuInline: false, noxInline: false }) };
await build({
  ...options,
  format: 'cjs',
  stdin: { contents: `module.exports = require(${JSON.stringify(join(artifacts, 'artifact-downloader.js'))});`, resolveDir: import.meta.dir },
  outfile: join(dir, 'downloader.cjs'),
});
const { ArtifactDownloader } = require(join(dir, 'downloader.cjs'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const real = globalThis.fetch;
afterEach(() => void (globalThis.fetch = real));
spyOn(console, 'warn').mockImplementation(() => {});

/** A download of 01x02's vkey: `answers` by source, what was asked and what was stored. */
const run = async (answers: Record<string, () => Response>) => {
  const asked: string[] = [];
  const stored: string[] = [];
  globalThis.fetch = (async (url: string) => {
    asked.push(url);
    return answers[url.startsWith(COPY) ? 'copy' : 'gateway']!();
  }) as unknown as typeof fetch;
  const store = { exists: async () => false, get: async () => null, store: async (_dir: string, _path: string, data: string) => void stored.push(data) };
  const error = await new ArtifactDownloader(store, false).downloadArtifact('vkey', '01x02').then(() => undefined, (e: Error) => e);
  return { asked, stored, error };
};

const real01x02 = await Bun.file(join(import.meta.dir, 'vkey-01x02.json')).text();
const good = () => new Response(real01x02);
const wrong = () => new Response(real01x02.replace('groth16', 'groth17'));
const down = () => new Response('', { status: 503 });

test('the copy gives the file, and the gateway is not asked', async () => {
  const { asked, stored, error } = await run({ copy: good, gateway: down });
  expect(error).toBeUndefined();
  expect(asked).toEqual([COPY + PATH]);
  expect(createHash('sha256').update(stored[0]!).digest('hex')).toBe(VKEY_HASHES['01x02']);
});

test('the gateway gives it when the copy is down or has a wrong file', async () => {
  for (const copy of [down, wrong]) {
    const { asked, stored, error } = await run({ copy, gateway: good });
    expect(error).toBeUndefined();
    expect(asked).toEqual([COPY + PATH, GATEWAY + PATH]);
    expect(stored).toEqual([JSON.stringify(JSON.parse(real01x02))]);
  }
});

test('a wrong file from both is not stored', async () => {
  const { stored, error } = await run({ copy: wrong, gateway: wrong });
  expect(error?.message).toContain('Invalid hash for artifact download');
  expect(stored).toEqual([]);
});
