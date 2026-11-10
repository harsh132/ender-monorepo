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

const send = (msg: EngineMessage): void => window.ReactNativeWebView?.postMessage(encode(msg));
const host = createEngineHost(send, { openSql: createWebSqlite(worker, wasm) });

const onMessage = (event: MessageEvent): void => {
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
};

// Android delivers postMessage to `document`, iOS to `window`.
window.addEventListener('message', onMessage as EventListener);
document.addEventListener('message', onMessage as EventListener);
