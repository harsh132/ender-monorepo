// Fails when packages/sdk imports a platform module or uses the `chrome` global. The SDK must
// run in Hermes and in a browser document alike; platform code goes behind its ports.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..', 'packages', 'sdk', 'src');
const FORBIDDEN = /^(react|react-dom|react-native|@react-native|expo|@expo|chrome)(\/|-|$)/;

const files = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : /\.(ts|tsx|js|mjs)$/.test(e.name) ? [join(dir, e.name)] : [],
  );

const problems = [];
for (const file of files(root)) {
  const src = readFileSync(file, 'utf8');
  for (const [, spec] of src.matchAll(/(?:from|import|require\()\s*['"]([^'"]+)['"]/g)) {
    if (FORBIDDEN.test(spec)) problems.push(`${file}: imports ${spec}`);
  }
  if (/\bchrome\.\w/.test(src)) problems.push(`${file}: uses the chrome global`);
}

if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log('packages/sdk: no platform imports');
