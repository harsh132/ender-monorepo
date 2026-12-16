/**
 * The engine host in a frame of the offscreen document: the extension's version of the mobile
 * engine WebView (`packages/engine/src/webview-entry.ts`). The core replaces this document at each
 * lock and after a reset.
 */
import { decode, encode, type EngineMessage, type EngineRequest } from '@ender/sdk/protocol';
import { createEngineHost, describeError } from '@ender/engine';
import { createWebSqlite } from '@ender/web-sqlite';

// Only as the core's frame. A tab that opens this page alone (on the web, `/engine`) would hold the
// engine's database files, and the wallet's tab, with the lock, could not open them.
if (window.parent === window) throw new Error('The engine runs only inside the wallet.');

// Its own worker and pool: the core's worker holds the pool `ender`. A new document gives a new
// worker, which closes the store's file with the old one.
const sql = createWebSqlite(
  new Worker(new URL('sql-worker.js', location.href), { type: 'module' }),
  new URL('mc-wa-sqlite.wasm', location.href).href,
  'ender-engine',
);

const send = (msg: EngineMessage): void => window.parent.postMessage(encode(msg), location.origin);
// Nox's iframe from a sandbox page of this extension: this frame's policy refuses inline scripts.
// Nym's worker (18.6 MB) is read from this extension's files only when the user chooses it.
const host = createEngineHost(send, {
  ...sql,
  cpuWorker: () => new Worker(new URL('cpu-worker.js', location.href)),
  noxFrame: new URL('nox-frame.html', location.href).href,
  nymBundle: () => fetch(new URL('nym-worker.js', location.href)).then((r) => (r.ok ? r.text() : Promise.reject(new Error(`Nym's worker did not load (${r.status}).`)))),
});

window.addEventListener('message', (event) => {
  // The core only: the parent, from this extension.
  if (event.source !== window.parent || event.origin !== location.origin) return;
  let request: EngineRequest;
  try {
    request = decode<EngineRequest>(String(event.data));
  } catch {
    return;
  }
  if (typeof request?.id !== 'number') return;
  host.handle(request).then(
    (result) => send({ id: request.id, ok: true, result }),
    (err: unknown) => send({ id: request.id, ok: false, error: describeError(err) }),
  );
});
