// Copies RAILGUN's proving files (vkey, zkey and wasm of each circuit) from RAILGUN's public gateway,
// for Ender's R2 copy (`packages/engine/src/circuits.ts` reads it). It checks each file: a zkey and a
// wasm against the hash in RAILGUN's wallet SDK, and a vkey against the key that its zkey holds.
// It writes the vkeys' hashes to `packages/engine/src/vkey-hashes.json`.
//
//   node scripts/circuits-export.mjs [outDir]                     about 1.05 GB; run it again to go on
//   node scripts/circuits-export.mjs [outDir] --upload <bucket>   and puts them in R2
//
// Run it again when an update of the SDK changes the circuits: the IPFS hash is in each path.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import { brotliDecompressSync } from 'node:zlib';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(root, 'packages', 'engine', 'package.json'));
const artifacts = join(dirname(require.resolve('@railgun-community/wallet')), 'services', 'artifacts');
const { getArtifactUrl } = require(join(artifacts, 'artifact-util.js'));
const hashes = require(join(artifacts, 'json', 'artifact-v2-hashes.json'));
const { zKey } = require('snarkjs');

const at = process.argv.indexOf('--upload');
const bucket = at > 0 ? process.argv[at + 1] : undefined;
if (at > 0 && !bucket) throw new Error('--upload needs a bucket');
const out = resolve(process.argv[2] && at !== 2 ? process.argv[2] : 'circuits-out');
const GATEWAY = 'https://ipfs-lb.com/ipfs/';
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

const pooled = async (items, size, work) => {
  const queue = items.values();
  await Promise.all(Array.from({ length: size }, async () => {
    for (const item of queue) await work(item);
  }));
};

/** The path of a file under `circuits/`: the gateway's path, with its IPFS hash. */
const pathOf = (name, variant) => {
  const url = getArtifactUrl(name, variant);
  if (!url.startsWith(GATEWAY)) throw new Error(`RAILGUN's gateway changed: ${url}`);
  return url.slice(GATEWAY.length);
};
const fetched = async (path, check) => {
  const file = join(out, path);
  if (existsSync(file)) {
    const bytes = readFileSync(file);
    if (check(bytes)) return bytes;
    console.warn(`wrong on the disk, downloading again: ${path}`);
  }
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(`${GATEWAY}${path}`, { signal: AbortSignal.timeout(20 * 60_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = Buffer.from(await res.arrayBuffer());
      if (!check(bytes)) throw new Error('wrong content');
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(`${file}.part`, bytes);
      renameSync(`${file}.part`, file);
      return bytes;
    } catch (err) {
      console.warn(`${path}, try ${i}: ${err?.message ?? err}`);
      if (i === 6) throw err;
    }
  }
};
const opened = (bytes) => {
  try {
    return brotliDecompressSync(bytes);
  } catch {
    return Buffer.alloc(0);
  }
};

const vkeys = {};
const paths = [];
let done = 0;
await pooled(Object.keys(hashes), 8, async (variant) => {
  const path = { vkey: pathOf('vkey', variant), zkey: pathOf('zkey', variant), wasm: pathOf('wasm', variant) };
  const right = (name) => (bytes) => sha256(opened(bytes)) === hashes[variant][name];
  const zkey = opened(await fetched(path.zkey, right('zkey')));
  await fetched(path.wasm, right('wasm'));
  const key = JSON.parse(JSON.stringify(await zKey.exportVerificationKey(new Uint8Array(zkey), { debug() {}, info() {} })));
  const text = (bytes) => {
    try {
      return JSON.parse(bytes.toString('utf8'));
    } catch {
      return undefined;
    }
  };
  const vkey = text(await fetched(path.vkey, (bytes) => {
    const theirs = text(bytes);
    return theirs !== undefined && Object.keys(key).every((k) => isDeepStrictEqual(theirs[k], key[k]));
  }));
  // The wallet's downloader stores this form, so the hash is of this form.
  vkeys[variant] = sha256(JSON.stringify(vkey));
  paths.push(...Object.values(path));
  console.log(`${++done}/${Object.keys(hashes).length} ${variant}`);
});
writeFileSync(join(root, 'packages', 'engine', 'src', 'vkey-hashes.json'), `${JSON.stringify(Object.fromEntries(Object.keys(hashes).map((v) => [v, vkeys[v]])), null, 1)}\n`);
console.log(`${paths.length} files are right, in ${out}`);

if (bucket) {
  const run = promisify(execFile);
  let sent = 0;
  // The shell splits the arguments, so the values with spaces are quoted.
  await pooled(paths, 6, async (path) => {
    const args = ['wrangler', 'r2', 'object', 'put', `${bucket}/circuits/${path}`, '--file', `"${join(out, path)}"`, '--content-type', path.endsWith('.json') ? 'application/json' : 'application/octet-stream', '--cache-control', '"public, max-age=31536000, immutable"', '--remote'];
    for (let i = 1; ; i++) {
      try {
        await run('bunx', args, { shell: true });
        break;
      } catch (err) {
        if (i === 3) throw err;
      }
    }
    if (++sent % 20 === 0 || sent === paths.length) console.log(`uploaded ${sent}/${paths.length}`);
  });
}
// snarkjs leaves its worker threads open, so the script would not end.
process.exit(0);
