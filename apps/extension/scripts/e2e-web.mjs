// A check of the web build (the wallet in a page of a site, `--web`) in Chromium, with the headers
// of `web/_headers`. Its files hold no keyed RPC. It imports anvil's test phrase (no real funds),
// and on a wide window: the sidebar, the search dialog (Ctrl+K), Nox, a local anvil chain that it
// adds as a network, a public payment on it, a wallet with a passkey only and quick unlock with a passkey (a virtual authenticator),
// a second tab that waits while the first one is open and starts when it closes, the wallet after
// that (locked, with its network), and the phone's layout on a narrow window. No page breaks the
// policy, and no page has an error. Every transaction is on the local chain.
// `anvil` (Foundry) must be on the PATH.
//   CHROME=<a Chromium or Chrome for Testing binary> bun run e2e:web
// It builds dist-web/ itself, with a made-up keyed URL for each RPC variable, and uses a new profile in
// .cache/e2e-web-profile.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

import { serveWeb } from './serve-web.mjs';

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(app, 'dist-web');
const profile = join(app, '.cache', 'e2e-web-profile');
const shots = join(app, '.cache', 'e2e-web-shots');
if (!process.env.CHROME) throw new Error('Set CHROME to a Chromium binary.');
rmSync(profile, { recursive: true, force: true });
rmSync(shots, { recursive: true, force: true });
mkdirSync(shots, { recursive: true });

const t0 = Date.now();
const log = (line) => console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s ${line}`);
const errors = [];
const check = (ok, message) => {
  if (!ok) errors.push(message);
};
const PASSWORD = 'a long web e2e password 1';
// Anvil's test phrase and its first address: public test keys, with no real funds.
const ANVIL_PHRASE = 'test test test test test test test test test test test junk';
const ANVIL_ADDRESS = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';
const OUTSIDE = '0x1234567890abcdef1234567890abcdef12345678';
const PORT = 18547;
const ANVIL_RPC = `http://127.0.0.1:${PORT}`;
const rpc = async (method, params = []) => {
  const res = await fetch(ANVIL_RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const body = await res.json();
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
};
const balanceOf = async (address) => BigInt(await rpc('eth_getBalance', [address, 'latest']));
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

// The files of the web build are public: no keyed RPC is in them. The build gets a made-up keyed URL
// for each RPC variable (in the environment, which comes before `.env`), and none may be in the files;
// nor may a keyed RPC of `.env`.
const RPC_NAMES = ['ETHEREUM_RPC', 'ARBITRUM_RPC', 'POLYGON_RPC', 'BSC_RPC', 'SEPOLIA_RPC'];
const fake = Object.fromEntries(RPC_NAMES.map((name) => [name, `https://rpc.invalid/ender-key-mark-path-${name}?key=ender-key-mark-query-${name}`]));
const built = spawnSync('bun', ['scripts/build.mjs', '--web'], { cwd: app, stdio: 'inherit', env: { ...process.env, ...fake } });
if (built.status !== 0) throw new Error('The web build failed.');
const env = existsSync(join(app, '.env')) ? readFileSync(join(app, '.env'), 'utf8') : '';
const keyed = [...env.matchAll(/^\s*(?:ETHEREUM|ARBITRUM|POLYGON|BSC|SEPOLIA)_RPC\s*=\s*["']?([^"'\s]+)["']?\s*$/gm)].map((m) => m[1]);
// The URL, and its path and query alone: a key is in one of them. A value that is no URL counts whole
// (and no error shows it).
const parts = (url) => {
  try {
    const u = new URL(url);
    return [url, u.pathname.slice(1), u.search.slice(1)];
  } catch {
    return [url];
  }
};
const marks = [...keyed.flatMap(parts), 'ender-key-mark'].filter((part) => part.length >= 8);
for (const file of readdirSync(dist, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())) {
  const text = readFileSync(join(file.parentPath, file.name), 'latin1');
  check(!marks.some((mark) => text.includes(mark)), `${file.name} holds a keyed RPC`);
}
log(`no keyed RPC in the files (${RPC_NAMES.length} made up, ${keyed.length} in .env)`);

const server = serveWeb(dist, 0);
const origin = `http://localhost:${server.port}`;
// Nox's frame, after the HTML redirect (`/nox-frame.html` to `/nox-frame`), has the sandbox's policy only.
// The redirect has no origin, so it also works behind an HTTPS proxy, and never goes to another site.
{
  for (const [path, to] of [['/nox-frame.html?a=1', '/nox-frame?a=1'], ['/index.html', '/'], ['//other.invalid/a.html', '/other.invalid/a']]) {
    const { status, headers } = await fetch(`${origin}${path}`, { redirect: 'manual' });
    check(status === 307 && headers.get('location') === to, `${path} goes to ${headers.get('location')} (${status}), not to ${to}`);
  }
  const res = await fetch(`${origin}/nox-frame.html`);
  const csp = res.headers.get('content-security-policy') ?? '';
  check(res.ok && new URL(res.url).pathname === '/nox-frame' && csp.startsWith('sandbox allow-scripts;') && !csp.includes(','), `Nox's frame: ${res.url} has the policy ${csp}`);
}
let browser;
let anvil;
try {
  anvil = spawn(process.env.ANVIL ?? 'anvil', ['--port', String(PORT), '--silent'], { stdio: 'ignore' });
  for (let i = 0; ; i++) {
    try {
      await rpc('eth_chainId');
      break;
    } catch (e) {
      if (i > 100) throw new Error(`anvil did not start: ${e?.message ?? e}`);
      await wait(100);
    }
  }
  // The balance is there before the network: the first read of the new network has it.
  await rpc('anvil_setBalance', [ANVIL_ADDRESS, '0x29a2241af62c0000']); // 3 ETH

  browser = await puppeteer.launch({ executablePath: process.env.CHROME, headless: true, userDataDir: profile, args: ['--no-first-run'] });
  /** A page of the wallet, watched for errors and for a break of the policy. */
  const open = async (width = 1280, height = 860) => {
    const page = await browser.newPage();
    await page.setViewport({ width, height });
    page.on('pageerror', (e) => errors.push(`page error: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error' && /Content Security Policy|violates/.test(m.text())) errors.push(`policy: ${m.text().replace(/https?:\/\/[^ ]+/g, '<url>').slice(0, 200)}`);
    });
    await page.goto(origin);
    return page;
  };
  let page = await open();
  // A virtual authenticator with PRF stands in for Windows Hello, a phone or a security key.
  const cdp = await page.createCDPSession();
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true },
  });
  const passkeys = async () => (await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials.length;

  const screen = (name, timeout = 30_000, on = page) => on.waitForSelector(`[data-screen="${name}"]`, { visible: true, timeout });
  const text = (selector, on = page) => on.$eval(selector, (el) => el.textContent.trim()).catch(() => null);
  const sheet = 'dialog[open]';
  const sheetGone = () => page.waitForFunction(() => !document.querySelector('dialog[open]'));
  /** A click on the control that shows `text`, inside `within`, when it can be used and has stopped moving. */
  const click = async (label, tag = 'button', within = 'body', on = page) => {
    const found = await on.waitForFunction(
      (label, tag, within) => {
        const moves = (el) => el.getAnimations().some((a) => a.playState === 'running' && Number.isFinite(a.effect.getComputedTiming().endTime));
        const inPlace = (el) => !el || (!moves(el) && inPlace(el.parentElement));
        const usable = (el) => !el.disabled && !el.closest('[inert]') && el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
        return [...document.querySelectorAll(`${within} ${tag}`)].find((el) => el.textContent.trim().includes(label) && usable(el) && inPlace(el)) ?? false;
      },
      { timeout: 30_000 },
      label,
      tag,
      within,
    );
    await found.asElement().click();
  };
  /** A place in the sidebar. */
  const side = (label) => click(label, '.side-nav button');
  const shoot = async (name, on = page) => {
    await on.evaluate(() => Promise.all(document.getAnimations()
      .filter((a) => Number.isFinite(a.effect?.getComputedTiming().endTime) && a.playState === 'running')
      .map((a) => a.finished.catch(() => {}))));
    await on.screenshot({ path: join(shots, `${name}.png`) });
  };

  // A wallet with a passkey only: no phrase and no password on the way.
  await screen('welcome');
  // Another passkey of this site, as quick unlock's, holds no wallet: it must not open an empty one.
  await page.evaluate(() => navigator.credentials.create({ publicKey: { rp: { name: 'x' }, user: { id: crypto.getRandomValues(new Uint8Array(16)), name: 'x', displayName: 'x' }, challenge: new Uint8Array(32), pubKeyCredParams: [{ type: 'public-key', alg: -7 }], authenticatorSelection: { residentKey: 'required' }, extensions: { prf: {} } } }).then(() => {}));
  await click('I already have a wallet');
  await screen('open');
  await click('Passkey');
  await page.waitForFunction(() => document.querySelector('[data-screen="open"] .notice')?.textContent.includes('does not hold a wallet'), { timeout: 30_000 });
  await cdp.send('WebAuthn.clearCredentials', { authenticatorId });
  await page.locator('button[aria-label="Back"]').click();
  await click('Create a wallet');
  await screen('choose');
  await shoot('choose');
  await click('Passkey');
  // The virtual authenticator does not sync its passkeys: the setup offers the phrase at once.
  await screen('device', 60_000);
  await shoot('device');
  await click('Not now');
  await screen('ready');
  await page.waitForFunction(() => document.querySelector('.ready .lead'), { timeout: 60_000 });
  await shoot('ready');
  // The restore that failed above must not leave its button, which deletes the wallet, on a new one.
  check(!(await text('.ready'))?.includes('Use another passkey'), 'a new wallet offers to delete itself for another passkey');
  await click('Look around first');
  await screen('home', 60_000);
  const [made] = (await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials;
  check(made.rpId === 'localhost' && made.isResidentCredential, 'the passkey is not for this exact host, or a new device cannot find it');
  /** The phrase, from Security: after the passkey's prompt, with no password. */
  const phraseShown = async () => {
    await side('Security');
    await screen('security');
    check(!(await page.$$eval('[data-screen="security"] .row', (rows) => rows.some((r) => r.textContent.includes('password')))), 'a wallet with no password offers a change of it');
    await click('Show the recovery phrase');
    await click('Show the phrase', 'button', sheet);
    await page.waitForSelector(`${sheet} [data-phrase="shown"]`, { timeout: 30_000 });
    const words = (await page.$$eval(`${sheet} .words li`, (items) => items.map((li) => li.textContent))).join(' ');
    await click('I wrote them down', 'button', sheet);
    await sheetGone();
    check((await text('[data-screen="security"] .notice'))?.includes('marked as saved'), 'the phrase is not marked as saved');
    return words;
  };
  const words = await phraseShown();
  check(words.split(' ').length === 12, 'the passkey wallet has no phrase of 12 words');
  const kept = await page.evaluate(() => JSON.stringify(localStorage));
  check(!kept.includes(words), 'the phrase is in the storage in the clear');
  await side('Home');
  await page.locator('button[aria-label="Lock the wallet"]').click();
  await screen('unlock');
  check(!(await page.$('[data-screen="unlock"] input')), 'the lock screen of a passkey wallet asks for a password');
  await shoot('unlock-passkey');
  await click('Unlock with your passkey');
  await screen('home', 60_000);
  log('passkey wallet');
  // Deleted here, then opened again by the passkey alone, as on a new device.
  const removeWallet = async () => {
    await side('Security');
    await screen('security');
    await click('Delete the wallet from this browser');
    await click('I have my', 'label', sheet);
    await click('Delete the wallet', 'button', sheet);
    await screen('welcome', 60_000);
  };
  await removeWallet();
  check(await page.evaluate(() => !Object.keys(localStorage).some((k) => k.startsWith('wallet.'))), 'the delete left the keystore or the passkey record');
  await click('I already have a wallet');
  await screen('open');
  await click('Passkey');
  await screen('ready', 60_000);
  check((await text('.ready'))?.includes('Use another passkey'), 'a restore does not offer another passkey');
  check(/0x[0-9a-fA-F]{4}…/.test((await text('.ready')) ?? ''), 'the restore does not say which wallet it opened');
  await click('Open the wallet');
  await screen('home', 60_000);
  check((await phraseShown()) === words, 'the passkey opened another wallet after the delete');
  await removeWallet();
  await cdp.send('WebAuthn.clearCredentials', { authenticatorId });
  log('passkey restore');

  // Import anvil's test phrase.
  await screen('welcome');
  await click('I already have a wallet');
  await screen('open');
  await click('Recovery phrase');
  await screen('import');
  await page.type('textarea', ANVIL_PHRASE);
  await click('Continue');
  await screen('password');
  await page.type('input[autocomplete="new-password"]', PASSWORD);
  await page.keyboard.press('Tab');
  await page.keyboard.type(PASSWORD);
  await click('Import the wallet');
  await screen('quick', 120_000);
  await click('Not now');
  await screen('ready');
  await click('Open the wallet');
  await screen('home', 120_000);
  log('imported');

  // A wide window: the sidebar in place of the dock.
  check(await page.$eval('.side', (el) => el.checkVisibility()), 'a wide window has no sidebar');
  check(!(await page.$eval('.dock', (el) => el.checkVisibility())), 'a wide window shows the dock');
  await shoot('home-wide');

  // The search: a dialog at the top of the window, from Ctrl+K. Enter opens the first hit.
  await page.keyboard.down('Control');
  await page.keyboard.press('k');
  await page.keyboard.up('Control');
  await page.waitForSelector('.search-open', { timeout: 5_000 });
  await wait(600);
  const bar = await page.$eval('.search-bar', (el) => el.getBoundingClientRect().toJSON());
  check(bar.top < 200 && Math.abs(bar.x + bar.width / 2 - 640) < 4, `the search field is not at the top in the middle: ${JSON.stringify(bar)}`);
  await shoot('search');
  await page.keyboard.type('receive');
  await wait(300);
  await page.keyboard.press('Enter');
  await screen('receive');
  await click('Home', '.side-nav button');
  await screen('home');
  log('sidebar and search');

  // Nox starts in the page, under the page's policy.
  await side('Settings');
  await screen('settings');
  const nox = await page.waitForSelector('[data-rpc="nox"][data-worker="ready"]', { timeout: 120_000 }).then(
    () => 'ready',
    () => page.$eval('[data-worker]', (el) => el.dataset.worker).catch(() => 'none'),
  );
  check(nox === 'ready', `Nox is "${nox}" after 120 s`);
  check((await text('.side-rpc')) === 'RPC through Nox', `the sidebar says "${await text('.side-rpc')}"`);
  log(`nox ${nox}`);

  // The local chain, through the network's form. Its requests go direct: it is on this computer.
  await side('Networks');
  await screen('networks');
  await click('Add a network');
  await screen('add-network');
  for (const [field, value] of [['name', 'Anvil'], ['chainId', '31337'], ['rpcUrl', ANVIL_RPC], ['symbol', 'ETH']]) await page.locator(`[data-screen="add-network"] input[name="${field}"]`).fill(value);
  await click('Add the network');
  await screen('networks', 30_000);
  await side('Home');
  await screen('home');
  const anvilRow = () => page.$$eval('[data-list="tokens"] .row', (rows) => rows.map((r) => r.textContent).find((t) => t.includes('Anvil ETH')) ?? null);
  await page.waitForFunction(() => [...document.querySelectorAll('[data-list="tokens"] .row')].some((r) => r.textContent.includes('Anvil ETH')), { timeout: 60_000 }).catch(() => {});
  check(/3 ETH/.test((await anvilRow()) ?? ''), `home does not show 3 ETH of the local network: ${await anvilRow()}`);
  log('local network');

  // A public payment from Account 1, from Home. The chain says what arrived.
  const before = await balanceOf(OUTSIDE);
  await click('Send', '.acts button');
  await screen('send');
  await page.type('input[placeholder^="0zk"]', OUTSIDE);
  await page.waitForSelector('.send-rest', { timeout: 10_000 });
  await page.locator('[data-pick="source"]').click();
  await page.waitForSelector(`${sheet} [data-sheet="source"]`, { visible: true });
  await click('Account 1', 'button', sheet);
  await sheetGone();
  await page.locator('[data-pick="asset"]').click();
  await page.waitForSelector(`${sheet} [data-sheet="asset"]`, { visible: true });
  await click('Anvil ETH', 'button.row', sheet);
  await sheetGone();
  await page.locator('input[inputmode="decimal"]').fill('0.5');
  await click('Review');
  await page.waitForSelector(`${sheet} [data-sheet="review"]`, { visible: true, timeout: 60_000 });
  // A sheet is a dialog in the middle of a wide window.
  const dialog = await page.$eval(sheet, (el) => el.getBoundingClientRect().toJSON());
  check(dialog.bottom < 860 - 8 && dialog.top > 8, `the review is not a dialog in the middle: ${JSON.stringify(dialog)}`);
  check(!await page.$('dialog[open] .unlisted'), 'A native currency has a contract warning');
  await shoot('review');
  await click('Send', 'button', sheet);
  await page.waitForSelector('[data-screen="send-done"]', { timeout: 90_000 }).catch(async () => check(false, `the payment did not end: ${await text('.run')}`));
  check((await balanceOf(OUTSIDE)) - before === 500_000_000_000_000_000n, 'the receiver did not get 0.5 ETH on the local chain');
  await click('Done');
  await screen('home');
  log('payment');

  // Quick unlock with a passkey of this site.
  await side('Security');
  await screen('security');
  await page.locator('button[role="switch"][aria-label="Unlock with a passkey"]').click();
  await page.type(`${sheet} input[type="password"]`, PASSWORD);
  await click('Turn on the passkey', 'button', sheet);
  await page.waitForSelector('button[role="switch"][aria-label="Unlock with a passkey"][aria-checked="true"]', { timeout: 30_000 });
  check((await passkeys()) === 1, 'the passkey was not made');
  await side('Home');
  await page.locator('button[aria-label="Lock the wallet"]').click();
  await screen('unlock');
  await click('Unlock with a passkey');
  await screen('home', 60_000);
  log('passkey');

  // One tab at a time: a second tab waits, and starts when the first one closes.
  const second = await open();
  await screen('other-tab', 30_000, second);
  await shoot('other-tab', second);
  await page.close();
  page = second;
  await screen('unlock', 60_000);
  check(!!(await page.$$eval('button', (els) => els.some((b) => b.textContent.includes('Unlock with a passkey')))), 'quick unlock is off in the new tab');
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.locator('[data-screen="unlock"] button[type="submit"]:not([disabled])').click();
  await screen('home', 60_000);
  await page.waitForFunction(() => [...document.querySelectorAll('[data-list="tokens"] .row')].some((r) => r.textContent.includes('Anvil ETH')), { timeout: 60_000 }).catch(() => {});
  check(/2\.4\d* ETH/.test((await anvilRow()) ?? ''), `the new tab does not show the local network after the payment: ${await anvilRow()}`);
  log('second tab');

  // A narrow window: the phone's layout, with the dock.
  await page.setViewport({ width: 390, height: 844 });
  await wait(400);
  check(!(await page.$eval('.side', (el) => el.checkVisibility())), 'a narrow window shows the sidebar');
  check(await page.$eval('.dock', (el) => el.checkVisibility()), 'a narrow window has no dock');
  await shoot('home-narrow');
  log('narrow');
} finally {
  await browser?.close();
  anvil?.kill();
  server.stop(true);
}

if (errors.length) {
  console.error(`\n${errors.length} problem(s):\n- ${errors.join('\n- ')}`);
  process.exit(1);
}
log('web e2e passed');
