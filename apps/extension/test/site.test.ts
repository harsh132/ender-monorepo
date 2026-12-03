// `bun test` in apps/extension: a site's way into the core (`core/site.ts`) and its questions as the
// screens show them (`requestOf`): who is a site, a page's message, the limit on the questions that
// wait, and where a question shows.
import { expect, test } from 'bun:test';

import type { SiteRequest as SdkSiteRequest } from '@ender/sdk';

import { MAX_WAITING, mayAsk, narrow, showIn, siteOf, surfaceOf } from '../src/core/site';
import { MAX_MESSAGE, PAGE_TOKEN } from '../src/link';
import { requestOf, sitesOf } from '../src/wallet/adapt';

const ID = 'ender-id';
const TAB = { id: 7 } as chrome.tabs.Tab;
const main = (url: string): chrome.runtime.MessageSender => ({ id: ID, url, frameId: 0, tab: TAB });

test('site: the sender that Chrome names is the site: the main frame of a tab, an https page', () => {
  expect(siteOf(main('https://app.uniswap.org/swap?x=1'), ID)).toBe('https://app.uniswap.org/swap?x=1');
  // A page that the user runs on this computer.
  expect(siteOf(main('http://localhost:3000/'), ID)).toBe('http://localhost:3000/');
  expect(siteOf(main('http://127.0.0.1:8080/'), ID)).toBe('http://127.0.0.1:8080/');
  // A frame inside a page never gets the wallet.
  expect(siteOf({ ...main('https://app.uniswap.org/'), frameId: 3 }, ID)).toBeNull();
  // Plain http on the network can be changed on its way: no wallet.
  expect(siteOf(main('http://app.uniswap.org/'), ID)).toBeNull();
  // Not a tab (an extension's page), another extension, no URL, a URL that names no site.
  expect(siteOf({ id: ID, url: 'https://app.uniswap.org/', frameId: 0 }, ID)).toBeNull();
  expect(siteOf(main('https://app.uniswap.org/'), 'another-extension')).toBeNull();
  expect(siteOf({ id: ID, frameId: 0, tab: TAB }, ID)).toBeNull();
  for (const url of [`chrome-extension://${ID}/sidepanel.html`, 'file:///C:/page.html', 'data:text/html,hi', 'blob:https://a.org/1', 'about:blank']) expect(siteOf(main(url), ID)).toBeNull();
  expect(siteOf(undefined, ID)).toBeNull();
});

test("site: a page's message is data, narrowed before use", () => {
  const raw = (body: Record<string, unknown>) => JSON.stringify({ tag: 'ender:eip1193', token: PAGE_TOKEN, id: 'r1', method: 'eth_accounts', ...body });
  expect(narrow({ raw: raw({}), name: ' Uniswap ' })).toEqual({ request: { id: 'r1', method: 'eth_accounts', params: [] }, name: 'Uniswap' });
  expect(narrow({ raw: raw({ method: 'personal_sign', params: ['hi', '0x1'] }), name: '' })).toEqual({ request: { id: 'r1', method: 'personal_sign', params: ['hi', '0x1'] }, name: null });
  // A long title is cut; a title that is not text is none.
  expect(narrow({ raw: raw({}), name: 'x'.repeat(500) })?.name).toHaveLength(100);
  expect(narrow({ raw: raw({}), name: { toString: 1 } })?.name).toBeNull();
  // Params that are not a list are none.
  expect(narrow({ raw: raw({ params: { 0: 'x' } }) })?.request.params).toEqual([]);
  // A field that names another site changes nothing: the narrowed request has no such field.
  expect(narrow({ raw: raw({ origin: 'https://other.org', url: 'https://other.org' }) })).toEqual({ request: { id: 'r1', method: 'eth_accounts', params: [] }, name: null });
  for (const no of [
    null,
    'text',
    { raw: 5 },
    { raw: 'not json' },
    { raw: raw({ method: 7 }) },
    { raw: raw({ method: '' }) },
    { raw: raw({ method: 'm'.repeat(101) }) },
    { raw: raw({ id: 4 }) },
    { raw: raw({ token: 'another' }) },
    { raw: raw({ params: ['x'.repeat(MAX_MESSAGE)] }) },
  ])
    expect(narrow(no)).toBeNull();
});

test('site: at most a few questions wait for one site', () => {
  const waiting = (n: number, origin = 'a.org') => Array.from({ length: n }, () => ({ origin }));
  expect(mayAsk(waiting(MAX_WAITING - 1), false, 'a.org')).toBe(true);
  expect(mayAsk(waiting(MAX_WAITING), false, 'a.org')).toBe(false);
  // A connect that waits for the unlock counts.
  expect(mayAsk(waiting(MAX_WAITING - 1), true, 'a.org')).toBe(false);
  // Another site's questions do not.
  expect(mayAsk([...waiting(MAX_WAITING, 'b.org'), ...waiting(MAX_WAITING - 1)], false, 'a.org')).toBe(true);
});

test('site: a question shows in the side panel, else in one request window', () => {
  expect(surfaceOf('chrome-extension://x/sidepanel.html')).toBe('panel');
  expect(surfaceOf('chrome-extension://x/request.html')).toBe('window');
  expect(surfaceOf('chrome-extension://x/request.html?kind=connect')).toBe('window');
  expect(surfaceOf('chrome-extension://x/gallery.html')).toBeNull();
  expect(surfaceOf(undefined)).toBeNull();
  expect(showIn([])).toBe('open-window');
  expect(showIn(['window'])).toBe('window');
  expect(showIn(['window', 'panel'])).toBe('panel');
  expect(showIn(['panel'])).toBe('panel');
});

test("site: the SDK's questions as the screens show them", () => {
  const base = { id: 'q1', origin: 'app.example.org', address: '0xabc', chainId: 11155111 };
  const connect: SdkSiteRequest = { ...base, kind: 'connect', name: 'Example', iconUri: 'https://app.example.org/i.png', verification: 'BROWSER', known: true };
  // The origin as a URL; no icon; the site's name as it gave it.
  expect(requestOf(connect)).toEqual({ id: 'q1', origin: 'https://app.example.org', address: '0xabc', risk: null, kind: 'connect', name: 'Example', known: true });
  // A page on this computer keeps its scheme and port.
  expect(requestOf({ ...connect, origin: 'http://localhost:3000' })?.origin).toBe('http://localhost:3000');
  // A lookalike host: the screen says why, with the host as the browser gave it (punycode).
  expect(requestOf({ ...connect, origin: 'xn--pple-43d.com' })?.risk).toContain('The host is xn--pple-43d.com.');

  expect(requestOf({ ...base, kind: 'sign', method: 'personal_sign', message: 'Sign in\nNonce: 1' })).toMatchObject({ kind: 'sign', message: 'Sign in\nNonce: 1', typed: null });
  const permit = {
    domain: { name: 'USD Coin', version: '2', chainId: 11155111, verifyingContract: '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238' },
    types: { Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }] },
    message: { owner: '0xabc', spender: '0xdef', value: '1000000' },
  };
  const typed = requestOf({ ...base, kind: 'sign', method: 'eth_signTypedData_v4', message: JSON.stringify(permit) });
  // The whole domain and message, and the primary type (the one that no other type names, when the data gives none).
  expect(typed).toMatchObject({ kind: 'sign', typed: { primaryType: 'Permit', domain: JSON.stringify(permit.domain, null, 2) }, message: JSON.stringify(permit.message, null, 2) });
  const nested = { ...permit, types: { Mail: [{ name: 'from', type: 'Person' }, { name: 'cc', type: 'Person[]' }], Person: [{ name: 'name', type: 'string' }] }, message: {} };
  expect(requestOf({ ...base, kind: 'sign', method: 'eth_signTypedData_v4', message: JSON.stringify(nested) })).toMatchObject({ typed: { primaryType: 'Mail' } });
  expect(requestOf({ ...base, kind: 'sign', method: 'eth_signTypedData_v4', message: JSON.stringify({ ...nested, primaryType: 'Person' }) })).toMatchObject({ typed: { primaryType: 'Person' } });

  // A transaction has no screen in this step: it never shows.
  expect(requestOf({ ...base, kind: 'transaction', to: null, value: '0', data: '0x', fee: '0', preview: { status: 'pending' } })).toBeNull();
  // A locked wallet shows no question; the sites that wait for the unlock are URLs.
  expect(sitesOf(null, { phase: 'locked', requests: [connect], held: ['app.example.org'] })).toEqual({ sites: [], requests: [], held: ['https://app.example.org'] });
  expect(sitesOf(null, { phase: 'ready', requests: [connect], held: [] }).requests).toHaveLength(1);
});
