/**
 * The engine host in a React Native WebView. Bundled into one HTML document by the mobile
 * app's build (see `../build.mjs`); it never runs under Metro.
 */
import { decode, encode, type EngineMessage, type EngineRequest } from '@ender/sdk/protocol';

import { createEngineHost, describeError } from './host';

declare global {
  interface Window {
    ReactNativeWebView?: { postMessage: (msg: string) => void };
  }
}

const send = (msg: EngineMessage): void => window.ReactNativeWebView?.postMessage(encode(msg));
const host = createEngineHost(send);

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
