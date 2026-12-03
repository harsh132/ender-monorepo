// A check of the real build (the SDK in the core) in Chromium. It walks the vault as a user does:
// create a wallet with a new phrase, lock, a wrong password, unlock, change the password, show the
// phrase, the wallet's name, quick unlock with a passkey, a restart of the browser with the same
// profile, and the delete. It needs no funds. It also checks that a page cannot call an action that
// the core does not list, and that the password and the phrase are not on the disk.
//   CHROME=<a Chromium or Chrome for Testing binary> bun run e2e
// `bun run e2e` builds first. The script uses dist/ and a new profile in .cache/e2e-profile.
import { readFileSync, readdirSync, rmSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(app, 'dist');
const profile = join(app, '.cache', 'e2e-profile');
const shots = join(app, '.cache', 'e2e-shots');
if (!process.env.CHROME) throw new Error('Set CHROME to a Chromium binary.');
rmSync(profile, { recursive: true, force: true });
rmSync(shots, { recursive: true, force: true });
mkdirSync(shots, { recursive: true });

const t0 = Date.now();
const log = (line) => console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s ${line}`);
const errors = [];
const coreLog = [];
const check = (ok, message) => {
  if (!ok) errors.push(message);
};
const PASSWORD = 'a long e2e password 1';
const NEW_PASSWORD = 'another long e2e password 2';
const NAME = 'E2E wallet';

/** Chromium with the build, and the side panel's page in a tab. */
const launch = async () => {
  const browser = await puppeteer.launch({
    executablePath: process.env.CHROME,
    headless: true,
    userDataDir: profile,
    args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, '--no-first-run'],
  });
  const worker = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('background.js'), { timeout: 20_000 });
  const origin = `chrome-extension://${new URL(worker.url()).host}`;
  const core = await (await browser.waitForTarget((t) => t.url().endsWith('/offscreen.html'), { timeout: 20_000 })).asPage();
  core.on('pageerror', (e) => errors.push(`core page error: ${e.message}`));
  // The core's log, for a failure: its last lines show where it stopped.
  core.on('console', (m) => coreLog.push(`${((Date.now() - t0) / 1000).toFixed(1)}s ${m.type()} ${m.text().slice(0, 300)}`));
  const page = await browser.newPage();
  await page.setViewport({ width: 360, height: 720 });
  page.on('pageerror', (e) => errors.push(`page error: ${e.message}`));
  page.on('console', (m) => m.type() === 'error' && errors.push(`console error: ${m.text()}`));
  // A virtual authenticator with PRF stands in for Windows Hello, a phone or a security key, and
  // passes the user check by itself. The page has it before it loads: no passkey prompt of this
  // check can reach the computer's own authenticator.
  const cdp = await page.createCDPSession();
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true },
  });
  await page.goto(`${origin}/sidepanel.html`);
  return { browser, origin, core, page, passkeys: async () => (await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials.length };
};

let browser;
try {
  let core, page, passkeys;
  ({ browser, core, page, passkeys } = await launch());

  const screen = (name, timeout = 30_000) => page.waitForSelector(`[data-screen="${name}"]`, { visible: true, timeout });
  /** A click on the control that shows `text`, inside `within`, when it can be used and has stopped moving. */
  const click = async (text, tag = 'button', within = 'body') => {
    const found = await page.waitForFunction(
      (text, tag, within) => {
        const moves = (el) => el.getAnimations().some((a) => a.playState === 'running' && Number.isFinite(a.effect.getComputedTiming().endTime));
        const inPlace = (el) => !el || (!moves(el) && inPlace(el.parentElement));
        const usable = (el) => !el.disabled && !el.closest('[inert]') && el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
        return [...document.querySelectorAll(`${within} ${tag}`)].find((el) => el.textContent.trim().includes(text) && usable(el) && inPlace(el)) ?? false;
      },
      { timeout: 30_000 },
      text,
      tag,
      within,
    );
    await found.asElement().click();
  };
  const shoot = async (name) => {
    for (const theme of ['light', 'dark']) {
      await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }]);
      await new Promise((done) => setTimeout(done, 250));
      await page.screenshot({ path: join(shots, `${name}-${theme}.png`) });
    }
  };
  const sheet = 'dialog[open]';
  const sheetGone = () => page.waitForFunction(() => !document.querySelector('dialog[open]'));
  const text = (selector) => page.$eval(selector, (el) => el.textContent.trim()).catch(() => null);
  const view = async (label, name) => {
    await page.locator(`.dock button[aria-label="${label}"]`).click();
    await screen(name);
  };
  const lock = async () => {
    await page.locator('button[aria-label="Lock the wallet"]').click();
    await screen('unlock');
  };
  const unlock = async (password) => {
    await page.locator('input[type="password"]').fill(password);
    // The password's own button, when it is on: never the passkey's.
    await page.locator('[data-screen="unlock"] button[type="submit"]:not([disabled])').click();
  };
  const security = async () => {
    await view('Settings', 'settings');
    await click('Security');
    await screen('security');
  };
  /** From a screen back to the view below it. */
  const back = async (to = 'settings') => {
    await page.locator('button[aria-label="Back"]').click();
    await screen(to);
  };

  // Create a wallet with a new phrase.
  await screen('welcome');
  await shoot('welcome');
  await click('Create a new wallet');
  await screen('phrase');
  const words = await page.$$eval('.words li', (items) => items.map((li) => li.textContent));
  check(words.length === 12, `the new phrase has ${words.length} words`);
  const phrase = words.join(' ');
  await click('I wrote the words down', 'label');
  await click('Continue');
  await screen('password');
  await page.type('input[autocomplete="new-password"]', PASSWORD);
  await page.keyboard.press('Tab');
  await page.keyboard.type(PASSWORD);
  await shoot('password');
  await click('Create the wallet');
  await screen('quick');
  await click('Not now');
  await screen('home');
  log('created');
  check(!(await text('.wname'))?.includes(NAME), 'a new wallet has a name');
  await shoot('home');

  // Every view opens, and shows its empty state: the other parts of the wallet come later.
  await view('Public addresses', 'public');
  await shoot('public');
  await view('Settings', 'settings');
  check(!(await page.$$eval('button', (els) => els.some((b) => /A site asks|Reset the balances/.test(b.textContent)))), "the settings have the mock's developer part");
  await shoot('settings');
  await click('Networks');
  await screen('networks');
  await back();
  await click('Connected sites');
  await screen('sites');
  await back();
  await view('Home', 'home');

  // A page can call only the actions that the core lists.
  const refused = await page.evaluate(
    (calls) =>
      new Promise((done) => {
        const port = chrome.runtime.connect({ name: 'ender-core' });
        const answers = {};
        port.onMessage.addListener((msg) => {
          if (msg.type !== 'result') return;
          answers[msg.id] = msg.error ?? `value: ${JSON.stringify(msg.value)}`;
          if (Object.keys(answers).length === calls.length) {
            port.disconnect();
            done(answers);
          }
        });
        calls.forEach(([service, action], i) => port.postMessage({ type: 'call', id: i + 1, service, action, args: [] }));
      }),
    [
      ['vault', 'phrase'],
      ['vault', 'destroy'],
      ['vault', 'load'],
      ['vault', 'constructor'],
      ['vault', '__proto__'],
      ['accounts', 'signer'],
      ['session', 'open'],
      ['walletName', 'close'],
      ['toString', 'call'],
    ],
  );
  for (const [id, answer] of Object.entries(refused)) check(/^The wallet has no action /.test(answer), `call ${id} was not refused: ${answer}`);

  // Lock, a wrong password, unlock.
  await lock();
  check(!(await page.$('.wname')), 'the lock screen shows the wallet');
  await shoot('unlock');
  await unlock('wrong password here');
  await page.waitForSelector('[role="alert"]', { timeout: 30_000 });
  check((await text('[role="alert"]')) === 'Incorrect password.', `a wrong password shows "${await text('[role="alert"]')}"`);
  await unlock(PASSWORD);
  await screen('home');
  log('unlocked');

  // Change the password: the old one is refused after it, the new one opens.
  await security();
  await click('Change the password');
  const fields = await page.$$(`${sheet} input[type="password"]`);
  for (const [i, value] of [PASSWORD, NEW_PASSWORD, NEW_PASSWORD].entries()) await fields[i].type(value);
  await click('Change the password', 'button', sheet);
  await sheetGone();
  check((await text('[data-screen="security"] .notice'))?.startsWith('The password is changed'), 'no note says that the password is changed');
  await back();
  await view('Home', 'home');
  await lock();
  await unlock(PASSWORD);
  await page.waitForSelector('[role="alert"]', { timeout: 30_000 });
  await unlock(NEW_PASSWORD);
  await screen('home');
  log('password changed');

  // The phrase that the wallet shows is the phrase of the creation.
  await security();
  await click('Show the recovery phrase');
  await page.type(`${sheet} input[type="password"]`, NEW_PASSWORD);
  await click('Show the phrase', 'button', sheet);
  await page.waitForSelector('[data-phrase="shown"]', { timeout: 30_000 });
  const shown = await page.$$eval('[data-phrase="shown"] li', (items) => items.map((li) => li.textContent).join(' '));
  check(shown === phrase, 'the phrase that the wallet shows is not the phrase of the creation');
  await click('Done', 'button', sheet);
  await sheetGone();
  await back();

  // The wallet's name: in the bar of the views.
  await view('Settings', 'settings');
  await click('Wallet name');
  await page.waitForSelector(`${sheet} [data-sheet="wallet-name"]`, { visible: true });
  await page.keyboard.type(NAME);
  await page.keyboard.press('Enter');
  await sheetGone();
  await page.waitForFunction((name) => document.querySelector('.wname')?.textContent.trim() === name, { timeout: 10_000 }, NAME).catch(() => {});
  check((await text('.wname')) === NAME, `the bar shows the name "${await text('.wname')}"`);

  // Quick unlock with a passkey, on the page's virtual authenticator.
  await security();
  await page.locator('button[role="switch"]').click();
  await page.type(`${sheet} input[type="password"]`, NEW_PASSWORD);
  await click('Turn on the passkey', 'button', sheet);
  await page.waitForSelector('button[role="switch"][aria-checked="true"]', { timeout: 30_000 });
  check((await passkeys()) === 1, 'the passkey was not made');
  const sealed = await core.evaluate(() => localStorage.getItem('wallet.passkey.v1'));
  check(!!sealed && !sealed.includes(NEW_PASSWORD), 'the sealed record is missing, or holds the password');
  await back();
  await view('Home', 'home');
  await lock();
  await click('Unlock with a passkey');
  await screen('home');
  log('passkey');

  // A restart of the browser with the same profile: the wallet is there, locked, with its name.
  await browser.close();
  ({ browser, core, page, passkeys } = await launch());
  await screen('unlock');
  check(!!(await page.$$eval('button', (els) => els.some((b) => b.textContent.includes('Unlock with a passkey')))), 'quick unlock is off after the restart');
  await unlock(NEW_PASSWORD);
  await screen('home');
  check((await text('.wname')) === NAME, `after the restart the bar shows the name "${await text('.wname')}"`);
  log('restarted');

  // Neither the password nor the phrase is on the disk. Chrome's code cache holds scripts, not these.
  const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
  const secrets = [PASSWORD, NEW_PASSWORD, phrase].map((s) => [Buffer.from(s, 'utf8'), Buffer.from(s, 'utf16le')]).flat();
  for (const file of files(profile)) {
    if (statSync(file).size > 200_000_000) continue;
    let bytes;
    try {
      bytes = readFileSync(file);
    } catch {
      continue; // Locked by Chromium.
    }
    if (secrets.some((s) => bytes.includes(s))) errors.push(`a password or the phrase is in ${file}`);
  }

  // Delete the wallet: the setup starts again.
  await security();
  await click('Delete the wallet from this browser');
  await click('I have my recovery phrase', 'label', sheet);
  await click('Delete the wallet', 'button', sheet);
  await screen('welcome', 60_000);
  check((await core.evaluate(() => localStorage.getItem('wallet.vault.v1'))) === null, 'the keystore is still there after the delete');
  log('deleted');
} catch (e) {
  errors.push(e?.message ?? String(e));
  for (const p of (await browser?.pages()) ?? []) {
    const at = await p.$eval('[data-screen]', (el) => el.getAttribute('data-screen')).catch(() => null);
    if (at) errors.push(`stopped at the "${at}" screen: see failure.png`), await p.screenshot({ path: join(shots, 'failure.png') });
  }
} finally {
  await browser?.close();
}

if (errors.length) {
  console.error(`The core's last lines:\n${coreLog.slice(-25).join('\n')}\n`);
  console.error(errors.join('\n'));
  process.exit(1);
}
console.log(`e2e: every step passed in ${((Date.now() - t0) / 1000).toFixed(0)} s. Pictures: ${shots}`);
