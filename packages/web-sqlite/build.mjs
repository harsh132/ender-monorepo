// Build settings for the encrypted SQLite worker, for each host's build script.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

const pkg = (name) => {
  for (let dir = here; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return candidate;
    if (dirname(dir) === dir) throw new Error(`${name} is not installed`);
  }
};

/** The cipher build's WebAssembly (SQLite3 Multiple Ciphers). */
export const wasmPath = () => join(pkg('@journeyapps/wa-sqlite'), 'dist', 'mc-wa-sqlite.wasm');

/**
 * esbuild options for the worker. An ES module: the Emscripten loader reads `import.meta.url`.
 * Load it with `new Worker(url, { type: 'module' })`.
 */
export const workerBuildOptions = () => ({
  entryPoints: [join(here, 'src', 'worker.ts')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  legalComments: 'none',
  logLevel: 'warning',
});
