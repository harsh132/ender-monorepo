import type { Engine } from '../ports';
import type { EngineEvent, EngineMessage, EngineReport } from './protocol';
import { decode, encode, isEngineEvent } from './protocol';

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: Error) => void };
const deferred = <T>(): Deferred<T> => {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  // A close with no command waiting must not be an unhandled rejection.
  promise.catch(() => {});
  return { promise, resolve, reject };
};

/**
 * The SDK's side of an engine host that it reaches over a string channel: on mobile, the
 * WebView. From Ender's `engine-webview/bridge.ts`, made a factory so that the module has no
 * global state.
 *
 * Commands wait for the host's `ready` event. They have no timeout: a scan runs for minutes.
 * When the host dies (the WebView renderer can be killed for memory), `close` fails every
 * command in flight and every command still waiting for `ready`. A later `ready` starts a new
 * generation of the channel. `reload(doc)` asks the host for a new engine document
 * (`Engine.restart`): a new frame or WebView, whose listener passes `doc` to `receive`. A reload of
 * the same element would let the old document's messages through.
 */
export const createEngineChannel = (post: (json: string) => void, reload: (doc: number) => void) => {
  const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const listeners = new Set<(event: EngineEvent) => void>();
  let nextId = 0;
  let generation = 0;
  let ready = deferred<EngineReport>();
  // The engine document that the channel speaks to. Each restart asks the host for a new one with
  // the next number; a message from an earlier one (a late `ready`, an answer, an event) is dropped.
  let doc = 0;

  /** `from`: the document that the host's listener belongs to. */
  const receive = (data: string, from = doc): void => {
    if (from !== doc) return;
    let msg: EngineMessage;
    try {
      msg = decode<EngineMessage>(data);
    } catch {
      return;
    }
    if (isEngineEvent(msg)) {
      if (msg.event === 'ready') ready.resolve(msg.report);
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

  /** `from`: the document that died. A message about an earlier one changes nothing. */
  const close = (reason: string, from = doc): void => {
    if (from !== doc) return;
    const err = new Error(reason);
    for (const w of waiting.values()) w.reject(err);
    waiting.clear();
    generation += 1;
    ready.reject(err);
    ready = deferred<EngineReport>();
  };

  const engine: Engine = {
    send: async <T>(command: Parameters<Engine['send']>[0]): Promise<T> => {
      const gen = generation;
      await ready.promise;
      // A close between the call and here belongs to this command too.
      if (gen !== generation) throw new Error('The engine stopped before the command was sent.');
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
    restart: () => {
      close('The engine restarts.');
      doc += 1;
      reload(doc);
    },
  };

  return { engine, receive, close };
};
