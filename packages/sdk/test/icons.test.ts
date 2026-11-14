// `bun test` in packages/sdk: sites' icons as data: URLs, fetched once through the transport.
import { expect, test } from 'bun:test';
import { encodeBase64 } from 'ethers';

import { createIcons, createTransport, type EngineCommand } from '../src';
import { readLimited } from '../src/transport';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

/** A transport that answers from a table, and counts each fetch. */
const fake = (table: Record<string, { status: number; type: string; bytes: Uint8Array }>, slow = 0) => {
  const asked: string[] = [];
  return {
    asked,
    transport: {
      fetchBytes: async (url: string, maxBytes: number) => {
        asked.push(url);
        expect(maxBytes).toBe(256_000);
        if (slow) await Bun.sleep(slow);
        return table[url] ?? { status: 404, type: 'text/html', bytes: new Uint8Array() };
      },
    },
  };
};

const until = async (check: () => boolean) => {
  for (let i = 0; i < 400 && !check(); i++) await Bun.sleep(5);
  expect(check()).toBe(true);
};

test('icons: an https image becomes a data: URL, fetched once; nothing else does', async () => {
  const f = fake({
    'https://a.org/icon.png': { status: 200, type: 'image/png; charset=binary', bytes: PNG },
    'https://a.org/page': { status: 200, type: 'text/html', bytes: PNG },
    'https://a.org/huge.png': { status: 200, type: 'image/png', bytes: new Uint8Array(256_001) },
    'https://a.org/gone.png': { status: 404, type: 'image/png', bytes: PNG },
  });
  const icons = createIcons(f);
  expect(icons.icon('https://a.org/icon.png')).toBeNull();
  await until(() => !!icons.getState().icons['https://a.org/icon.png']);
  expect(icons.icon('https://a.org/icon.png')).toBe(`data:image/png;base64,${encodeBase64(PNG)}`);
  for (const no of ['https://a.org/page', 'https://a.org/huge.png', 'https://a.org/gone.png', 'http://a.org/icon.png', 'javascript:alert(1)', 'data:text/html,hi', 'not a url', '']) icons.icon(no);
  icons.icon('https://a.org/icon.png');
  await Bun.sleep(50);
  expect(Object.keys(icons.getState().icons)).toEqual(['https://a.org/icon.png']);
  // Each URL once; never one that is not https.
  expect(f.asked.sort()).toEqual(['https://a.org/gone.png', 'https://a.org/huge.png', 'https://a.org/icon.png', 'https://a.org/page']);
  // A data: image is taken as it is, with no fetch, up to 256 KB decoded (text or base64).
  const inline = `data:image/png;base64,${encodeBase64(PNG)}`;
  icons.icon(inline);
  await until(() => icons.getState().icons[inline] === inline);
  const svg = `data:image/svg+xml,${encodeURIComponent('<svg/>')}`;
  const bigText = `data:image/svg+xml,${'a'.repeat(256_001)}`;
  const bigB64 = `data:image/png;base64,${encodeBase64(new Uint8Array(256_001))}`;
  for (const u of [svg, bigText, bigB64]) icons.icon(u);
  await until(() => !!icons.getState().icons[svg]);
  expect(icons.getState().icons[bigText]).toBeUndefined();
  expect(icons.getState().icons[bigB64]).toBeUndefined();
  // A host on the device or its network: never asked, through Nox or not.
  const before = f.asked.length;
  for (const u of ['https://localhost/i.png', 'https://127.0.0.1/i.png', 'https://[::1]/i.png', 'https://192.168.1.1/i.png', 'https://10.0.0.5/i.png', 'https://printer.local/i.png', 'https://[fe80::1]/i.png'])
    icons.icon(u);
  await Bun.sleep(30);
  expect(f.asked.length).toBe(before);
});

test('icons: a lock forgets them, and an answer that comes after it is not shown', async () => {
  const f = fake({ 'https://a.org/icon.png': { status: 200, type: 'image/png', bytes: PNG } }, 100);
  const icons = createIcons(f);
  icons.icon('https://a.org/icon.png');
  icons.close();
  await Bun.sleep(200);
  expect(icons.getState().icons).toEqual({});
  // The next unlock asks again.
  await icons.open(null as never, '');
  icons.icon('https://a.org/icon.png');
  await until(() => !!icons.getState().icons['https://a.org/icon.png']);
  expect(f.asked).toEqual(['https://a.org/icon.png', 'https://a.org/icon.png']);
});

test('transport: fetchBytes asks the engine for a base64 body in nox mode', async () => {
  const commands: EngineCommand[] = [];
  const engine = {
    send: async <T>(c: EngineCommand): Promise<T> => {
      commands.push(c);
      if (c.type === 'rpcFetch') return { status: 200, statusText: 'OK', headers: { 'Content-Type': 'image/png' }, body: encodeBase64(PNG) } as T;
      return undefined as T;
    },
    onEvent: () => () => {},
  };
  const t = createTransport({ engine: engine as never });
  const got = await t.fetchBytes('https://a.org/icon.png', 256_000);
  expect(got).toEqual({ status: 200, type: 'image/png', bytes: PNG });
  expect(commands.find((c) => c.type === 'rpcFetch')).toMatchObject({ type: 'rpcFetch', url: 'https://a.org/icon.png', method: 'GET', body: null, base64: true, maxBytes: 256_000 });
  // A local address goes through Nox too (the engine refuses it for a site): no direct request.
  await t.fetchBytes('https://127.0.0.1/icon.png', 256_000);
  expect(t.getState().clear).toBe(0);
  expect(t.getState().mixed).toBe(2);
});

test('transport: readLimited stops a body at its limit while it comes', async () => {
  const body = () => new Response(new ReadableStream({ start(c) { for (let i = 0; i < 10; i++) c.enqueue(new Uint8Array(1000)); c.close(); } }));
  expect((await readLimited(body(), 10_000)).length).toBe(10_000);
  await expect(readLimited(body(), 9_999)).rejects.toThrow('larger than 9999 bytes');
  await expect(readLimited(new Response('x', { headers: { 'content-length': '500000' } }), 256_000)).rejects.toThrow('larger');
});
