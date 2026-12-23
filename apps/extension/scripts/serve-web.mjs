// Serves a web build on this computer, with the headers of `web/_headers`, as Cloudflare serves it.
//   bun scripts/serve-web.mjs [folder] [port]     (default: dist-web, 4620)
// The checks start it with `serveWeb`. Only `/*`, exact paths and `! Name` (remove a header) of the
// headers file: the ones that `web/_headers` uses. HTML as Cloudflare's default (`auto-trailing-slash`)
// for files: `/a.html` goes to `/a` (307), which serves `a.html`, and `/index.html` goes to `/`. The
// headers are those of the final path.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.otf': 'font/otf' };

/** The rules of a `_headers` file: a path pattern, the headers that it sets, and the ones that it removes. */
const rulesOf = (text) => {
  const rules = [];
  for (const line of text.split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) rules.push({ path: line.trim(), set: [], remove: [] });
    else if (line.trim().startsWith('!')) rules.at(-1).remove.push(line.trim().slice(1).trim().toLowerCase());
    else {
      const at = line.indexOf(':');
      rules.at(-1).set.push([line.slice(0, at).trim(), line.slice(at + 1).trim()]);
    }
  }
  return rules;
};
const matches = (pattern, path) => (pattern.endsWith('*') ? path.startsWith(pattern.slice(0, -1)) : pattern === path);

export const serveWeb = (folder = join(app, 'dist-web'), port = 4620) => {
  const rules = rulesOf(readFileSync(join(folder, '_headers'), 'utf8'));
  return Bun.serve({
    port,
    hostname: 'localhost',
    fetch: (req) => {
      const url = new URL(req.url);
      const path = url.pathname;
      // A relative address: behind an HTTPS proxy (`tailscale serve`) this server sees `http:`, and the page
      // refuses a redirect to it. One leading slash only: `//name` is another site.
      if (path.endsWith('.html')) return new Response(null, { status: 307, headers: { location: path.replace(/(index)?\.html$/, '').replace(/^\/+/, '/') + url.search } });
      const file = normalize(join(folder, path === '/' ? 'index.html' : extname(path) ? path : `${path}.html`));
      if (!file.startsWith(folder) || !existsSync(file) || !statSync(file).isFile() || path.startsWith('/_headers')) return new Response('Not found', { status: 404 });
      const headers = new Headers({ 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
      for (const rule of rules.filter((r) => matches(r.path, path))) {
        for (const name of rule.remove) headers.delete(name);
        for (const [name, value] of rule.set) headers.append(name, value);
      }
      return new Response(Bun.file(file), { headers });
    },
  });
};

if (import.meta.main) {
  const [folder, port] = process.argv.slice(2);
  const server = serveWeb(folder ? join(process.cwd(), folder) : undefined, port ? Number(port) : undefined);
  console.log(`http://localhost:${server.port}`);
}
