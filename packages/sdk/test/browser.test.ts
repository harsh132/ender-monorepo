// `bun test` in packages/sdk: the dapp browser's engine. The URL rules, the page's messages, the
// injected provider (run in a window of this test), and the history and bookmarks on SQLite.
import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { Wallet } from 'ethers';

import { ProviderError, createBrowser, hostRisk, isNavigable, openWalletDb, pageAnswer, parsePageMessage, providerScript, providerScriptFor, resolveInput, type OpenSql, type Sql } from '../src';

test('browser: what the address bar loads', () => {
  expect(resolveInput('app.uniswap.org')).toEqual({ kind: 'url', url: 'https://app.uniswap.org' });
  expect(resolveInput('http://app.uniswap.org/swap')).toEqual({ kind: 'url', url: 'https://app.uniswap.org/swap' });
  expect(resolveInput('  https://x.org ')).toEqual({ kind: 'url', url: 'https://x.org' });
  expect(resolveInput('uniswap swap fees')).toMatchObject({ kind: 'search', query: 'uniswap swap fees' });
  // Another scheme is never a navigation.
  expect(resolveInput('javascript:alert(1)')?.kind).toBe('search');
  expect(resolveInput('wc:abc@2')?.kind).toBe('search');
  expect(resolveInput('')).toBeNull();
  for (const no of ['http://a.org', 'file:///etc/hosts', 'data:text/html,hi', 'javascript:1', 'wc:abc', 'nonsense']) expect(isNavigable(no)).toBe(false);
  expect(isNavigable('https://a.org/x?y')).toBe(true);
  expect(hostRisk('https://app.uniswap.org')).toEqual({ level: 'plain' });
  // A Cyrillic "a" (U+0430) in "apple", as the URL parser gives it (punycode), and a host that mixes alphabets.
  expect(hostRisk('https://\u0430pple.com').level).toBe('confusable');
  expect(hostRisk('https://xn--pple-43d.com').level).toBe('confusable');
});

test("browser: the page's messages", () => {
  const t = 'secret';
  expect(parsePageMessage(JSON.stringify({ tag: 'ender:eip1193', token: t, id: 'a1', method: 'eth_chainId' }), t)).toEqual({ id: 'a1', method: 'eth_chainId', params: [] });
  expect(parsePageMessage(JSON.stringify({ tag: 'ender:eip1193', token: t, id: 'a1', method: 'personal_sign', params: ['0x00', '0x1'] }), t)?.params).toEqual(['0x00', '0x1']);
  for (const no of [
    'nope',
    '{}',
    JSON.stringify({ tag: 'other', token: t, id: 'a', method: 'm' }),
    JSON.stringify({ tag: 'ender:eip1193', token: t, id: 1, method: 'm' }),
    JSON.stringify({ tag: 'ender:eip1193', token: t, id: 'a', method: '' }),
    // A frame of another origin: it cannot read the token.
    JSON.stringify({ tag: 'ender:eip1193', id: 'a', method: 'personal_sign' }),
    JSON.stringify({ tag: 'ender:eip1193', token: 'guess', id: 'a', method: 'personal_sign' }),
  ])
    expect(parsePageMessage(no, t)).toBeNull();
  // No token on the host's side: nothing is the provider's.
  expect(parsePageMessage(JSON.stringify({ tag: 'ender:eip1193', token: '', id: 'a', method: 'm' }), '')).toBeNull();
});

/** A page's window: the provider posts to `ReactNativeWebView`, and scripts run in it as the WebView runs them. */
const page = () => {
  const win = new EventTarget() as EventTarget & Record<string, unknown>;
  const posted: string[] = [];
  win.ReactNativeWebView = { postMessage: (m: string) => posted.push(m) };
  win.crypto = crypto;
  win.location = { origin: 'https://app.example.org' };
  const run = (script: string) => new Function('window', script)(win);
  return { win, posted, run };
};

test('browser: the injected provider and its answers', async () => {
  const p = page();
  const announced: unknown[] = [];
  p.win.addEventListener('eip6963:announceProvider', (e) => announced.push((e as CustomEvent).detail.info.rdns));
  p.run(providerScript({ chainId: '0xaa36a7', token: 'tok' }));
  const eth = p.win.ethereum as { request(a: { method: string; params?: unknown[] }): Promise<unknown>; on(e: string, h: (x: unknown) => void): void; chainId: string; selectedAddress: string | null; isMetaMask: boolean };
  expect([eth.chainId, eth.selectedAddress, eth.isMetaMask, announced]).toEqual(['0xaa36a7', null, false, ['money.ender.wallet']]);

  // Each message goes to the site requests with the URL of the WebView, not one of the page's.
  const seen: { url: string; method: string; meta: unknown }[] = [];
  const requests = {
    chainOf: () => 9,
    request: async (url: string, c: { method: string; params?: unknown[] }, meta?: unknown) => {
      seen.push({ url, method: c.method, meta });
      if (c.method === 'eth_requestAccounts') return ['0xabc'];
      if (c.method === 'wallet_requestPermissions') return [{ parentCapability: 'eth_accounts' }];
      if (c.method === 'eth_accounts') return ['0xdef'];
      if (c.method === 'wallet_switchEthereumChain') return null;
      if (c.method === 'eth_call') throw new ProviderError(3, 'execution reverted', '0xdeadbeef');
      // An answer that must stay one expression in the script.
      return 'a</script>\u2028b';
    },
  };
  const answer = async () => p.run((await pageAnswer(requests, 'https://app.example.org/x', p.posted.shift()!, 'tok'))!);
  const events: unknown[] = [];
  eth.on('accountsChanged', (a) => events.push(['accounts', a]));
  eth.on('chainChanged', (c) => events.push(['chain', c]));

  const connecting = eth.request({ method: 'eth_requestAccounts' });
  await answer();
  expect(await connecting).toEqual(['0xabc']);
  expect(eth.selectedAddress).toBe('0xabc');

  const odd = eth.request({ method: 'eth_getCode', params: ['0x0'] });
  await answer();
  expect(await odd).toBe('a</script>\u2028b');

  const reverted = eth.request({ method: 'eth_call', params: [{}] }).catch((e: { code: number; data: unknown; message: string }) => e);
  await answer();
  expect(await reverted).toMatchObject({ code: 3, data: '0xdeadbeef', message: 'execution reverted' });

  const switching = eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x9' }] });
  await answer();
  expect(await switching).toBeNull();
  expect(eth.chainId).toBe('0x9');
  expect(events.slice(0, 2)).toEqual([
    ['accounts', ['0xabc']],
    ['chain', '0x9'],
  ]);
  // A connect through permissions: the page also gets its accounts.
  const permitting = eth.request({ method: 'wallet_requestPermissions', params: [{ eth_accounts: {} }] });
  await answer();
  expect(await permitting).toEqual([{ parentCapability: 'eth_accounts' }]);
  expect(eth.selectedAddress).toBe('0xdef');
  expect(events.at(-1)).toEqual(['accounts', ['0xdef']]);
  expect(seen.slice(0, 4).map((s) => s.url)).toEqual(Array(4).fill('https://app.example.org/x'));
  expect(seen[0]!.meta).toEqual({ verification: 'BROWSER' });

  // The script for a page seeds its site's network only: no account of any site.
  const seeded = await providerScriptFor({ request: async (_u: string, c: { method: string }) => (c.method === 'eth_chainId' ? '0x9' : ['0xabc']) }, 'https://app.example.org');
  expect(seeded.script).toContain('chainId: "0x9", accounts: []');
  expect(seeded.script).not.toContain('0xabc');
  // A new token for each script, in its closure (not on window).
  expect(seeded.token).toMatch(/^0x[0-9a-f]{32}$/);
  expect(seeded.script).toContain(`var token = "${seeded.token}"`);
  expect((await providerScriptFor({ request: async () => '0x1' }, 'https://a.org')).token).not.toBe(seeded.token);

  // The page went to another site before the answer ran: the answer does nothing there.
  const late = eth.request({ method: 'eth_chainId' }).then(() => 'answered');
  const lateScript = (await pageAnswer(requests, 'https://app.example.org/x', p.posted.shift()!, 'tok'))!;
  (p.win.location as { origin: string }).origin = 'https://evil.example';
  p.run(lateScript);
  expect(await Promise.race([late, Bun.sleep(50).then(() => 'not answered')])).toBe('not answered');
  (p.win.location as { origin: string }).origin = 'https://app.example.org';

  // Not the provider's message: nothing to answer.
  expect(await pageAnswer(requests, 'https://app.example.org/x', '{"hello":1}', 'tok')).toBeNull();
  // A message without the token (a frame of another origin): not answered, and not asked.
  const asked = seen.length;
  expect(await pageAnswer(requests, 'https://app.example.org/x', JSON.stringify({ tag: 'ender:eip1193', id: 'f', method: 'personal_sign', params: [] }), 'tok')).toBeNull();
  expect(seen.length).toBe(asked);
  expect(p.win.token).toBeUndefined();
  // A second injection does not replace the first provider.
  p.run(providerScript({ chainId: '0x1', token: 'other' }));
  expect(p.win.ethereum).toBe(eth);
});

test("browser: the provider of an extension posts to the page's own window", async () => {
  const p = page();
  // A message event as the browser makes it: `source` is the window that posted.
  const deliver = (data: unknown, source: unknown) => p.win.dispatchEvent(Object.assign(new Event('message'), { data, source }));
  const out: { raw: string }[] = [];
  p.win.postMessage = (data: { ender: string; raw: string }) => {
    if (data.ender === 'request') out.push(data);
    deliver(data, p.win);
  };
  // Another wallet came first: it keeps `window.ethereum`, and Ender is still announced.
  const other = { isMetaMask: true };
  p.win.ethereum = other;
  const announced: { rdns: string; provider: unknown }[] = [];
  p.win.addEventListener('eip6963:announceProvider', (e) => announced.push({ rdns: (e as CustomEvent).detail.info.rdns, provider: (e as CustomEvent).detail.provider }));
  p.run(providerScript({ chainId: '0x1', token: 'ext', post: 'window' }));
  expect(p.win.ethereum).toBe(other);
  expect(announced.map((a) => a.rdns)).toEqual(['money.ender.wallet']);
  const eth = announced[0]!.provider as { request(a: { method: string; params?: unknown[] }): Promise<unknown>; on(e: string, h: (x: unknown) => void): void; chainId: string; networkVersion: string; selectedAddress: string | null };
  expect(p.posted).toEqual([]);

  const asked = eth.request({ method: 'eth_accounts' });
  expect(parsePageMessage(out[0]!.raw, 'ext')).toMatchObject({ method: 'eth_accounts', params: [] });
  const { id } = JSON.parse(out[0]!.raw) as { id: string };
  // A frame of another origin posts an answer to the page: it is not the page's own window.
  deliver({ ender: 'answer', fn: 'resolve', args: [id, ['0xframe']] }, { other: true });
  expect(await Promise.race([asked, Bun.sleep(20).then(() => 'waits')])).toBe('waits');
  deliver({ ender: 'answer', fn: 'resolve', args: [id, []] }, p.win);
  expect(await asked).toEqual([]);

  // `init` sets the old field with no event; `emit` tells the event.
  const events: unknown[] = [];
  eth.on('chainChanged', (c) => events.push(c));
  eth.on('accountsChanged', (a) => events.push(a));
  deliver({ ender: 'answer', fn: 'init', args: ['0xaa36a7'] }, p.win);
  expect([eth.chainId, eth.networkVersion, events]).toEqual(['0xaa36a7', '11155111', []]);
  deliver({ ender: 'answer', fn: 'emit', args: ['accountsChanged', ['0xabc']] }, p.win);
  expect([eth.selectedAddress, events]).toEqual(['0xabc', [['0xabc']]]);
  // Only the provider's own answers: no other name of the bridge.
  deliver({ ender: 'answer', fn: 'constructor', args: [] }, p.win);

  const refused = eth.request({ method: 'personal_sign', params: ['hi', '0xabc'] }).catch((e: { code: number }) => e.code);
  const second = (JSON.parse(out[1]!.raw) as { id: string }).id;
  deliver({ ender: 'answer', fn: 'reject', args: [second, 4001, 'no'] }, p.win);
  expect(await refused).toBe(4001);
});

const memorySql = (): OpenSql => {
  const files = new Map<string, Database>();
  return async (name, key) => {
    if (!files.has(`${name}:${key}`)) files.set(`${name}:${key}`, new Database(':memory:'));
    const db = files.get(`${name}:${key}`)!;
    const sql: Sql = {
      exec: async (s) => void db.exec(s),
      run: async (s, p = []) => void db.query(s).run(...(p as never[])),
      all: async (s, p = []) => db.query(s).all(...(p as never[])) as never,
      close: async () => {},
    };
    return sql;
  };
};

test('browser: history and bookmarks in the wallet database', async () => {
  const words = Wallet.createRandom().mnemonic!.phrase;
  const db = await openWalletDb(memorySql(), words);
  const b = createBrowser();
  await expect(b.visit('https://a.org', null)).rejects.toThrow('Unlock');
  await b.open(db, words);
  await b.visit('https://app.uniswap.org/swap', 'Uniswap');
  // The same page within a minute: one row, with its new title.
  await b.visit('https://app.uniswap.org/swap', 'Uniswap Interface');
  await b.visit('https://aave.com/', null);
  // Not https: not kept.
  await b.visit('http://bad.example/', 'x');
  expect(b.getState().history.map((h) => [h.origin, h.title])).toEqual([
    ['aave.com', null],
    ['app.uniswap.org', 'Uniswap Interface'],
  ]);
  await b.clear('aave.com');
  expect(b.getState().history.map((h) => h.origin)).toEqual(['app.uniswap.org']);
  await b.forget(b.getState().history[0]!.id);
  expect(b.getState().history).toEqual([]);

  await b.bookmark('https://app.uniswap.org/swap', 'Swap');
  await b.bookmark('https://aave.com/', 'Aave');
  await b.bookmark('https://app.uniswap.org/swap', null);
  expect(b.getState().bookmarks.map((x) => [x.url, x.title, x.position])).toEqual([
    ['https://app.uniswap.org/swap', 'Swap', 0],
    ['https://aave.com/', 'Aave', 1],
  ]);
  await b.reorder(['https://aave.com/', 'https://app.uniswap.org/swap']);
  expect(b.getState().bookmarks.map((x) => x.url)).toEqual(['https://aave.com/', 'https://app.uniswap.org/swap']);
  await expect(b.bookmark('http://x.org', null)).rejects.toThrow('https');
  await b.unbookmark('https://aave.com/');
  expect(b.getState().bookmarks.map((x) => x.url)).toEqual(['https://app.uniswap.org/swap']);

  // Two at once: one row for the page, and two positions.
  await Promise.all([b.visit('https://x.org/', 'X'), b.visit('https://x.org/', 'X')]);
  expect(b.getState().history.filter((h) => h.url === 'https://x.org/')).toHaveLength(1);
  await Promise.all([b.bookmark('https://p.org/', null), b.bookmark('https://q.org/', null)]);
  expect(b.getState().bookmarks.map((x) => x.position)).toEqual([1, 2, 3]);

  // Locked: nothing shows; at the next unlock it is all there.
  await b.close();
  expect(b.getState()).toEqual({ phase: 'locked', history: [], bookmarks: [], error: null });
  await b.open(db, words);
  expect(b.getState().bookmarks.map((x) => x.url)).toEqual(['https://app.uniswap.org/swap', 'https://p.org/', 'https://q.org/']);
});

test('browser: a lock waits for the changes that it accepted', async () => {
  const words = Wallet.createRandom().mnemonic!.phrase;
  const real = await openWalletDb(memorySql(), words);
  // A database that is slow in a change, and that the session closes after the lock.
  let closed = false;
  const db: typeof real = {
    ...real,
    all: (q, p) => (closed ? Promise.reject(new Error('database closed')) : real.all(q, p)),
    run: (q, p) => (closed ? Promise.reject(new Error('database closed')) : real.run(q, p)),
    transaction: (body) => real.transaction(async (tx) => {
      await Bun.sleep(50);
      if (closed) throw new Error('database closed');
      await body(tx);
    }),
  };
  const b = createBrowser();
  await b.open(db, words);
  const visiting = b.visit('https://app.uniswap.org/', 'Uniswap');
  await b.close();
  closed = true;
  await visiting;
  expect(await real.all<{ url: string }>('SELECT url FROM browser_history')).toEqual([{ url: 'https://app.uniswap.org/' }]);
  expect(b.getState().history).toEqual([]);
});
