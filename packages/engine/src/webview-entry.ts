/**
 * The engine host in a React Native WebView. Bundled into one HTML document by the mobile
 * app's build (see `../build.mjs`); it never runs under Metro.
 */
import { decode, encode, type EngineMessage, type EngineRequest } from '@ender/sdk/protocol';

import { createWebSqlite } from '@ender/web-sqlite';

import { createEngineHost, describeError } from './host';

declare global {
  interface Window {
    ReactNativeWebView?: { postMessage: (msg: string) => void };
  }
}

/** Set by the mobile build: the encrypted SQLite worker's code, and its WebAssembly in base64. */
declare const __SQL_WORKER__: string;
declare const __SQL_WASM_B64__: string;

// The document is one string with no files beside it, so the worker comes from a blob URL and its
// WebAssembly from bytes. The CSP allows blob: workers.
const worker = new Worker(URL.createObjectURL(new Blob([__SQL_WORKER__], { type: 'text/javascript' })), { type: 'module' });
const wasm = Uint8Array.from(atob(__SQL_WASM_B64__), (c) => c.charCodeAt(0)).buffer;

// The Nox worker's code comes from the app after the load: the WebView loads no document above about
// 14 MB. The host still checks its keccak against the specifier contract.
let giveNox: (code: string) => void = () => {};
const noxBundle = new Promise<string>((resolve) => (giveNox = resolve));
// RAILGUN's broadcaster client too (about 2 MB), for the same reason (`loadWaku`).
let giveWaku: (code: string) => void = () => {};
const wakuBundle = new Promise<string>((resolve) => (giveWaku = resolve));

const send = (msg: EngineMessage): void => window.ReactNativeWebView?.postMessage(encode(msg));
const host = createEngineHost(send, { ...createWebSqlite(worker, wasm), noxBundle, wakuBundle });

const onMessage = (event: MessageEvent): void => {
  // The app only: its bridge's events have no source. A frame of this document (Nox's sandbox) posts
  // with one, and must not command the engine.
  if (event.source) return;
  const raw = String(event.data);
  if (raw.startsWith('{"noxBundle":')) {
    giveNox((JSON.parse(raw) as { noxBundle: string }).noxBundle);
    return;
  }
  if (raw.startsWith('{"wakuBundle":')) {
    giveWaku((JSON.parse(raw) as { wakuBundle: string }).wakuBundle);
    return;
  }
  let request: EngineRequest;
  try {
    request = decode<EngineRequest>(raw);
  } catch {
    return;
  }
  if (typeof request?.id !== 'number') return;
  host.handle(request).then(
    (result) => send({ id: request.id, ok: true, result }),
    (err: unknown) => send({ id: request.id, ok: false, error: describeError(err) }),
  );
};

// Android delivers postMessage to `document`, iOS to `window`.
window.addEventListener('message', onMessage as EventListener);
document.addEventListener('message', onMessage as EventListener);
