import type { Engine } from '../ports';
import type { EngineEvent, EngineMessage, EngineReport } from './protocol';
import { decode, encode, isEngineEvent } from './protocol';

/**
 * The SDK's side of an engine host that it reaches over a string channel: on mobile, the
 * WebView. From Ender's `engine-webview/bridge.ts`, made a factory so that the module has no
 * global state.
 *
 * Commands wait for the host's `ready` event. They have no timeout: a scan runs for minutes.
 * When the host dies (the WebView renderer can be killed for memory), `close` fails every
 * command in flight, and a new `ready` starts the channel again.
 */
export const createEngineChannel = (post: (json: string) => void) => {
  const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const listeners = new Set<(event: EngineEvent) => void>();
  let nextId = 0;
  let resolveReady!: (report: EngineReport) => void;
  let ready = new Promise<EngineReport>((r) => (resolveReady = r));

  const receive = (data: string): void => {
    let msg: EngineMessage;
    try {
      msg = decode<EngineMessage>(data);
    } catch {
      return;
    }
    if (isEngineEvent(msg)) {
      if (msg.event === 'ready') resolveReady(msg.report);
      for (const l of listeners) l(msg);
      return;
    }
    const w = waiting.get(msg.id);
    if (!w) return;
    waiting.delete(msg.id);
    if (msg.ok) w.resolve(msg.result);
    // The host sends the stack. The first line is the message; the rest stays on `stack`.
    else w.reject(Object.assign(new Error(msg.error.split('\n')[0]!.replace(/^Error:\s*/, '')), { stack: msg.error }));
  };

  const close = (reason: string): void => {
    for (const w of waiting.values()) w.reject(new Error(reason));
    waiting.clear();
    ready = new Promise<EngineReport>((r) => (resolveReady = r));
  };

  const engine: Engine = {
    send: async <T>(command: Parameters<Engine['send']>[0]): Promise<T> => {
      await ready;
      const id = nextId++;
      return new Promise<T>((resolve, reject) => {
        waiting.set(id, { resolve: resolve as (v: unknown) => void, reject });
        post(encode({ ...command, id }));
      });
    },
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  return { engine, receive, close };
};
