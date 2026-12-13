/**
 * The link between the extension's pages (the side panel, the request window) and the core (the
 * SDK in the offscreen document): one Chrome port for each page.
 *
 * The core gives each page a registry of services by name (`serve`). Each service is a store and
 * an allow-list of actions (`expose`). The page gets each store's state when it connects and after
 * each change, and calls an action by its name: it gets the result or the error. The page has no
 * other way into the core: a name that the allow-list does not have fails.
 *
 * The core can also ask the page a question that only a page that the user sees can answer (the
 * passkey prompt): `ask` on the core, `onAsk` on the page.
 *
 * The web build has the core in the wallet's own page: the same link, over a `MessageChannel` in
 * place of a Chrome port.
 */
import type { Store } from '@ender/sdk';

/** The port's name. */
const PORT = 'ender-core';

/** One end of the link: a Chrome port, or an end of the web build's channel. */
export type Port = {
  postMessage(message: unknown): void;
  // `any`, as Chrome's: each side narrows what it gets.
  onMessage: { addListener(listener: (message: any) => void): void };
  onDisconnect: { addListener(listener: () => void): void };
};

/**
 * An end of a `MessageChannel`, as a port. Each message goes as JSON, as through a Chrome port: the
 * page gets a copy, never an object of the core. The page and the core close together, so it has no
 * disconnect.
 */
const local = (end: MessagePort): Port => {
  const listeners = new Set<(message: never) => void>();
  end.onmessage = (e: MessageEvent<string>) => {
    const message = JSON.parse(e.data) as never;
    for (const l of listeners) l(message);
  };
  return {
    postMessage: (message) => end.postMessage(JSON.stringify(message)),
    onMessage: { addListener: (l) => void listeners.add(l) },
    onDisconnect: { addListener: () => {} },
  };
};
/** The web build's core takes each page's end here (`serve`); the ends that come before it wait. */
let accept: ((port: Port) => void) | null = null;
const waiting: Port[] = [];

type Action = (...args: never[]) => unknown;
/** A service as the core gives it to a page. */
export type Exposed<S, A extends Record<string, Action>> = { store: Store<S>; actions: A };
type Registry = Record<string, Exposed<unknown, Record<string, Action>>>;

/** A service with its store, and the actions that a page can call: only these. */
export const expose = <S, A extends Record<string, Action>>(store: Store<S>, actions: A): Exposed<S, A> => ({ store, actions });

type ToCore = { type: 'call'; id: number; service: string; action: string; args: unknown[] } | { type: 'answer'; id: number; value?: unknown; error?: string };
type ToPage = { type: 'state'; service: string; state: unknown } | { type: 'result'; id: number; value?: unknown; error?: string } | { type: 'ask'; id: number; question: unknown };

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The core's questions that wait for a page's answer. */
const asks = new Map<number, { port: Port; resolve: (value: unknown) => void; reject: (e: Error) => void }>();
let asked = 0;

/**
 * Asks one page a question, and waits for its answer. Null when the page closes first: for a prompt,
 * the same as a cancel.
 */
export const ask = <T>(port: Port, question: unknown): Promise<T | null> =>
  new Promise((resolve, reject) => {
    const id = ++asked;
    asks.set(id, { port, resolve: resolve as (value: unknown) => void, reject });
    try {
      port.postMessage({ type: 'ask', id, question } satisfies ToPage);
    } catch {
      asks.delete(id);
      resolve(null);
    }
  });

/**
 * The core's side. `servicesFor` gives the registry for one page; it gets the page's port, for an
 * action that must ask that page.
 */
export const serve = (servicesFor: (page: Port) => Registry): void => {
  const take = (port: Port): void => {
    const post = (msg: ToPage): void => {
      try {
        port.postMessage(msg);
      } catch {
        // The page closed.
      }
    };
    const services = servicesFor(port);
    const offs = Object.entries(services).map(([service, { store }]) => {
      const push = (): void => post({ type: 'state', service, state: store.getState() });
      push();
      return store.subscribe(push);
    });
    port.onDisconnect.addListener(() => {
      for (const off of offs) off();
      for (const [id, a] of asks) {
        if (a.port !== port) continue;
        asks.delete(id);
        a.resolve(null);
      }
    });
    port.onMessage.addListener(async (msg: ToCore) => {
      if (msg?.type === 'answer') {
        const a = asks.get(msg.id);
        // A page answers only its own questions.
        if (a?.port !== port) return;
        asks.delete(msg.id);
        if (msg.error) a.reject(new Error(msg.error));
        else a.resolve(msg.value ?? null);
        return;
      }
      if (msg?.type !== 'call' || typeof msg.id !== 'number') return;
      // Own properties only: a name such as `constructor` or `__proto__` is not an action.
      const service = Object.hasOwn(services, msg.service) ? services[msg.service] : undefined;
      const action = service && Object.hasOwn(service.actions, msg.action) ? service.actions[msg.action] : undefined;
      try {
        if (!action) throw new Error(`The wallet has no action ${msg.service}.${msg.action}.`);
        const value = await (action as (...args: unknown[]) => unknown)(...(Array.isArray(msg.args) ? msg.args : []));
        post({ type: 'result', id: msg.id, value });
      } catch (e) {
        post({ type: 'result', id: msg.id, error: message(e) });
      }
    });
  };
  if (__WEB__) {
    accept = take;
    for (const port of waiting.splice(0)) take(port);
    return;
  }
  chrome.runtime.onConnect.addListener((port) => {
    // The extension's own pages only. A content script reaches `onConnect` too, with the URL of its
    // web page as the sender.
    if (port.name === PORT && port.sender?.url?.startsWith(chrome.runtime.getURL(''))) take(port);
  });
};

/**
 * A site's own way in: the port of the content script in a site's page (`content.ts`) to the core
 * (`core/site.ts`). It is not the registry: a site can only make provider requests, each for the
 * site that Chrome names as the port's sender.
 */
export const SITE_PORT = 'ender-site';
/**
 * The token of the page's provider (`providerScript`). It proves nothing here: Chrome names the
 * frame of each message. It is in the page, as `parsePageMessage` needs one.
 */
export const PAGE_TOKEN = 'extension';
/** The most characters of one request of a page: typed data is a few kilobytes. */
export const MAX_MESSAGE = 128 * 1024;
/** The longest URL of an icon that a page's request carries: the SDK keeps a site's icon URL whole up to this length. */
export const MAX_ICON_URL = 2048;
/** A page's request: the provider's message, the page's title and the URL of its icon (the site's own words, both). */
export type FromSite = { raw: string; name: string; icon: string | null };
/** To a page: an answer, an EIP-1193 event, or the site's network when the port opens (`init`, with no event). */
export type ToSite =
  | { id: string; result: unknown }
  | { id: string; error: { code: number; message: string; data?: unknown } }
  | { event: 'accountsChanged' | 'chainChanged'; payload: unknown }
  | { init: string };

type StateOf<E> = E extends Exposed<infer S, Record<string, Action>> ? S : never;
type ActionsOf<E> = E extends Exposed<unknown, infer A> ? A : never;
/** A service of the core, in a page. Its state is null until the core sends it, and after the port closes. */
export type Remote<E> = Store<StateOf<E> | null> & {
  call<K extends keyof ActionsOf<E> & string>(action: K, ...args: Parameters<ActionsOf<E>[K]>): Promise<Awaited<ReturnType<ActionsOf<E>[K]>>>;
};

/**
 * The page's side. It asks the service worker for the core first (Chrome can close the offscreen
 * document), and connects again when the port closes. `onAsk` answers the core's questions; it
 * throws for an error.
 */
export const connect = <R extends Registry>(onAsk: (question: unknown) => Promise<unknown>) => {
  let port: Port | null = null;
  const states = new Map<string, unknown>();
  const listeners = new Map<string, Set<() => void>>();
  const calls = new Map<number, { resolve: (value: unknown) => void; reject: (e: Error) => void }>();
  let called = 0;
  const notify = (service: string): void => {
    for (const l of listeners.get(service) ?? []) l();
  };

  /** The core's end of the web build's channel goes to the core; the page keeps the other. */
  const open = async (): Promise<Port> => {
    if (__WEB__) {
      const channel = new MessageChannel();
      const theirs = local(channel.port1);
      if (accept) accept(theirs);
      else waiting.push(theirs);
      return local(channel.port2);
    }
    await chrome.runtime.sendMessage('ensure-core').catch(() => {});
    return chrome.runtime.connect({ name: PORT });
  };
  const start = async (): Promise<void> => {
    const own = await open();
    port = own;
    own.onMessage.addListener((msg: ToPage) => {
      if (msg.type === 'state') {
        states.set(msg.service, msg.state);
        notify(msg.service);
      } else if (msg.type === 'result') {
        const c = calls.get(msg.id);
        calls.delete(msg.id);
        if (msg.error) c?.reject(new Error(msg.error));
        else c?.resolve(msg.value);
      } else if (msg.type === 'ask') {
        onAsk(msg.question).then(
          (value) => own.postMessage({ type: 'answer', id: msg.id, value } satisfies ToCore),
          (e: unknown) => own.postMessage({ type: 'answer', id: msg.id, error: message(e) } satisfies ToCore),
        );
      }
    });
    own.onDisconnect.addListener(() => {
      // Expected while the core starts ("Receiving end does not exist"): the page connects again.
      // Chrome logs an error for a `lastError` that no one reads.
      void chrome.runtime.lastError;
      port = null;
      for (const c of calls.values()) c.reject(new Error('The connection to the wallet closed. Try again.'));
      calls.clear();
      // What the page had can be old now: the core sends it all again at the next connect.
      const had = [...states.keys()];
      states.clear();
      for (const service of had) notify(service);
      setTimeout(() => void start(), 500);
    });
  };
  void start();

  return {
    service: <N extends keyof R & string>(service: N): Remote<R[N]> => ({
      getState: () => (states.get(service) ?? null) as StateOf<R[N]> | null,
      subscribe: (listener) => {
        const set = listeners.get(service) ?? new Set();
        listeners.set(service, set.add(listener));
        return () => set.delete(listener);
      },
      call: (action, ...args) =>
        new Promise((resolve, reject) => {
          if (!port) return reject(new Error('The wallet is not connected. Try again.'));
          const id = ++called;
          calls.set(id, { resolve: resolve as (value: unknown) => void, reject });
          port.postMessage({ type: 'call', id, service, action, args } satisfies ToCore);
        }),
    }),
  };
};
