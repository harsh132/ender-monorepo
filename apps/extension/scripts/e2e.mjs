// A check of the real build (the SDK in the core) in Chromium. It walks the vault as a user does:
// create a wallet with a new phrase, lock, a wrong password, unlock, change the password, show the
// phrase, the wallet's name, quick unlock with a passkey, a restart of the browser with the same
// profile, and the delete. It also checks that a page cannot call an action that the core does not
// list, and that the password and the phrase are not on the disk. Then the read side, with no real
// funds: the wallet of anvil's test phrase, a local anvil chain that the check adds as a network,
// a balance on it, the address book, the toast of a part that is not there yet, Receive, and what
// the page has after a lock. `anvil` (Foundry) must be on the PATH.
//   CHROME=<a Chromium or Chrome for Testing binary> bun run e2e
// `bun run e2e` builds first. The script uses dist/ and a new profile in .cache/e2e-profile.
import { spawn } from 'node:child_process';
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
// Anvil's test phrase and its first address: public test keys, with no real funds.
const ANVIL_PHRASE = 'test test test test test test test test test test test junk';
const ANVIL_ADDRESS = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';
const ANVIL_RPC = 'http://127.0.0.1:18545';
const rpc = async (method, params = []) => {
  const res = await fetch(ANVIL_RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const body = await res.json();
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
};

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
let anvil;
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
  /**
   * The page's own port to the core, as a screen has it: the answer of each call, or its error, and
   * every state that the core sends in `wait` ms.
   */
  const fromCore = (calls, wait = 0) =>
    page.evaluate(
      (calls, wait) =>
        new Promise((done) => {
          const port = chrome.runtime.connect({ name: 'ender-core' });
          const answers = {};
          const states = {};
          const finish = () => {
            if (Object.keys(answers).length < calls.length) return;
            setTimeout(() => {
              port.disconnect();
              done({ answers, states });
            }, wait);
          };
          port.onMessage.addListener((msg) => {
            if (msg.type === 'state') states[msg.service] = msg.state;
            if (msg.type !== 'result') return;
            answers[msg.id] = msg.error ? { error: msg.error } : { value: msg.value };
            finish();
          });
          calls.forEach(([service, action, args = []], i) => port.postMessage({ type: 'call', id: i + 1, service, action, args }));
          finish();
          // A call that does not end in 30 s gives no answer, and its check fails.
          setTimeout(() => {
            port.disconnect();
            done({ answers, states });
          }, 30_000);
        }),
      calls,
      wait,
    );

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
      ['accounts', 'setAutoShield'],
      ['accounts', 'open'],
      ['networks', 'select'],
      ['balances', 'open'],
      ['balances', 'loadNetwork'],
      ['sites', 'signer'],
      ['sites', 'connect'],
      ['transport', 'setMode'],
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

  // The read side, on a local anvil chain with a balance that the check sets: no real funds. The
  // wallet of anvil's test phrase.
  anvil = spawn(process.env.ANVIL ?? 'anvil', ['--port', '18545', '--silent'], { stdio: 'ignore' });
  for (let i = 0; ; i++) {
    try {
      await rpc('eth_chainId');
      break;
    } catch (e) {
      if (i > 100) throw new Error(`anvil did not start: ${e?.message ?? e}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  await click('I have a recovery phrase');
  await screen('import');
  await page.type('textarea', ANVIL_PHRASE);
  await click('Continue');
  await screen('password');
  await page.type('input[autocomplete="new-password"]', PASSWORD);
  await page.keyboard.press('Tab');
  await page.keyboard.type(PASSWORD);
  await click('Import the wallet');
  await screen('quick');
  await click('Not now');
  await screen('home');
  // Before the first read ends: the lists load.
  await shoot('read-home-loading');
  log('imported');

  // The public address of the phrase: index 0, which the core writes into the address book.
  await view('Public addresses', 'public');
  const SHORT = `${ANVIL_ADDRESS.slice(0, 6)}…${ANVIL_ADDRESS.slice(-4)}`;
  await page.waitForFunction((s) => document.querySelector('[data-screen="public"]').textContent.includes(s), { timeout: 30_000 }, SHORT).catch(() => {});
  check((await text('[data-screen="public"]'))?.includes(`Account 1${SHORT}`), `the public addresses do not show Account 1 at ${SHORT}: ${await text('[data-screen="public"]')}`);

  // The local chain as a network, through the link: no screen adds a network yet.
  const added = await fromCore([['networks', 'add', [{ chainId: 31337, name: 'Anvil', nativeCurrency: { symbol: 'ETH', name: 'Anvil Ether', decimals: 18 }, rpcUrls: [ANVIL_RPC], isTestnet: true }]]]);
  check(added.answers[1]?.value === 'custom-31337', `the local network was not added: ${JSON.stringify(added.answers[1])}`);
  await rpc('anvil_setBalance', [ANVIL_ADDRESS, '0x29a2241af62c0000']); // 3 ETH
  // The refresh ends when every network's read ends, and the real networks go through Nox, which
  // can be slow or down: the check does not wait for its answer. The local chain reads direct, and
  // a slow network holds back no other.
  await page.evaluate(() => {
    const port = chrome.runtime.connect({ name: 'ender-core' });
    port.postMessage({ type: 'call', id: 1, service: 'publicBalances', action: 'refresh', args: [] });
    setTimeout(() => port.disconnect(), 200);
  });
  // Home: the local network's native currency has its own row (it is not built in), with the exact
  // amount, and no dollar value: the network has no price.
  await view('Home', 'home');
  const anvilRow = () =>
    page.$$eval('[data-list="tokens"] .row', (rows) => rows.map((r) => r.textContent).find((t) => t.includes('Anvil Ether')) ?? null);
  await page.waitForFunction(() => [...document.querySelectorAll('[data-list="tokens"] .row')].some((r) => r.textContent.includes('Anvil Ether')), { timeout: 60_000 }).catch(() => {});
  const homeRow = await anvilRow();
  check(/3 ETH/.test(homeRow ?? ''), `home does not show 3 ETH of the local network: ${homeRow}`);
  check(!/\$/.test(homeRow ?? '$'), `the local network's row has a dollar value: ${homeRow}`);
  await shoot('read-home');
  // Every built-in token that has a price shows a dollar value; any real funds of this public test
  // address on the real networks can be there too, so the check reads the rows' form, not a sum.
  const priced = await page.$$eval('[data-list="tokens"] .row', (rows) => rows.filter((r) => !r.closest('[data-pending]') && !r.querySelector('[aria-label="Not a built-in token"]')).every((r) => r.textContent.includes('$')));
  check(priced, 'a built-in token on home has no dollar value');

  // The public addresses: the account's sheet has the exact amount on the local network.
  await view('Public addresses', 'public');
  await shoot('read-public');
  await click('Account 1', '.row');
  await page.waitForSelector(`${sheet} [data-sheet="address"]`, { visible: true });
  const has = await page.$$eval(`${sheet} [data-sheet="address"] .arow`, (rows) => rows.map((r) => r.textContent));
  check(has.some((t) => t.includes('Anvil Ether') && t.includes('Anvil') && /3 ETH/.test(t)), `the sheet of Account 1 does not have 3 ETH on Anvil: ${has.join(' | ')}`);

  // "Make incoming private" is not there yet: a toast says so, and the switch stays off.
  await page.locator(`${sheet} button[role="switch"]`).click();
  await page.waitForSelector(`${sheet} .toast[role="alert"]`, { timeout: 10_000 });
  check((await text(`${sheet} .toast`)) === 'Making incoming funds private is not available yet.', `the toast says "${await text(`${sheet} .toast`)}"`);
  check((await page.$eval(`${sheet} button[role="switch"]`, (b) => b.getAttribute('aria-checked'))) === 'false', 'the switch is on after the toast');
  await shoot('read-toast');
  await page.click(`${sheet} .toast`);
  await page.waitForFunction(() => !document.querySelector('.toast'), { timeout: 5_000 });
  await page.keyboard.press('Escape');
  await sheetGone();

  // A new address with the switch on makes none; without it, one.
  const book = async () => (await fromCore([], 300)).states.accounts?.accounts ?? [];
  await click('New');
  await page.waitForSelector(`${sheet} [data-sheet="new"]`, { visible: true });
  await page.keyboard.type('Savings');
  await page.locator(`${sheet} button[role="switch"]`).click();
  await click('Make the address', 'button', sheet);
  await page.waitForSelector(`${sheet} .toast[role="alert"]`, { timeout: 10_000 });
  check((await book()).length === 1, 'an address was made with "Make incoming private" on');
  await page.locator(`${sheet} button[role="switch"]`).click();
  await click('Make the address', 'button', sheet);
  await sheetGone();
  await page.waitForFunction(() => document.querySelector('[data-screen="public"]').textContent.includes('Savings'), { timeout: 10_000 }).catch(() => {});
  check((await text('[data-screen="public"]'))?.includes('Savings'), 'the new address is not in the list');
  // Rename it, then archive it. The new address is anvil's second test account, which can have real
  // test funds on Sepolia: the screen keeps "Archive" off for an address with funds, so the check
  // archives it through the link, as the button does, and the list keeps it with the archive's mark.
  await click('Savings', '.row');
  await page.waitForSelector(`${sheet} [data-part="name"] input`, { visible: true });
  await page.$eval(`${sheet} [data-part="name"] input`, (i) => i.select());
  await page.keyboard.type('Rainy day');
  await click('Save', 'button', sheet);
  await page.waitForFunction(() => document.querySelector('dialog[open] .sheet-top')?.textContent.includes('Rainy day'), { timeout: 10_000 }).catch(() => {});
  check((await text(`${sheet} .sheet-top`))?.includes('Rainy day'), 'the rename does not show');
  await page.keyboard.press('Escape');
  await sheetGone();
  const saved = (await book()).find((a) => a.label === 'Rainy day');
  check(!!saved, 'the rename is not in the address book');
  check(!(await fromCore([['accounts', 'setArchived', [saved?.index, true]]])).answers[1]?.error, 'the archive failed');
  await page
    .waitForFunction(() => ![...document.querySelectorAll('[data-screen="public"] .row')].some((r) => r.textContent.includes('Rainy day') && !r.querySelector('[aria-label="In the archive"]')), { timeout: 10_000 })
    .catch(() => {});
  const rainy = await page.$$eval('[data-screen="public"] .row', (rows) => rows.filter((r) => r.textContent.includes('Rainy day')).map((r) => !!r.querySelector('[aria-label="In the archive"]')));
  check(rainy.length === 0 || rainy.every(Boolean), 'the archived address is in the list without the mark');

  // Receive: a public address, and the private address once the engine has the wallet.
  await view('Home', 'home');
  await click('Receive');
  await screen('receive');
  await shoot('read-receive-private');
  await page.waitForSelector('code[data-address="private"]', { timeout: 180_000 }).catch(() => {});
  const zk = await text('code[data-address="private"]');
  check(/^0zk1[0-9a-z]{100,}$/.test(zk ?? ''), `Receive does not show a private address: ${zk}`);
  await click('Private balance', 'button');
  await page.waitForSelector(`${sheet} [data-sheet="receive-into"]`, { visible: true });
  await click('Account 1', 'button', sheet);
  await sheetGone();
  check((await text('code[data-address="public"]')) === ANVIL_ADDRESS, `Receive shows "${await text('code[data-address="public"]')}" for Account 1`);
  await shoot('read-receive-public');
  await back('home');
  log('read side');

  // A lock: no state of the page has an address or a balance. The vault keeps the keystore's
  // address while locked, as before this step: the lock screen can name the wallet.
  await lock();
  const locked = (await fromCore([], 1_000)).states;
  delete locked.vault?.address;
  const leak = JSON.stringify(locked).toLowerCase();
  check(!leak.includes(ANVIL_ADDRESS) && !leak.includes('0zk'), `a state of the page has an address after the lock: ${leak.slice(0, 400)}`);
  check(
    !locked.accounts?.accounts.length && !locked.publicBalances?.balances.length && !locked.balances?.balances.length && !locked.sites?.sites.length && !Object.keys(locked.prices?.prices ?? {}).length,
    'a state of the page has data after the lock',
  );
  // After an unlock, the address book still has the rename and the archive.
  await unlock(PASSWORD);
  await screen('home');
  const after = await book();
  check(after.some((a) => a.label === 'Rainy day' && a.archived) && after.length === 2, `the address book after the lock: ${JSON.stringify(after.map((a) => [a.label, a.archived]))}`);
  await view('Public addresses', 'public');
  await page.locator('button[aria-label="Archived addresses"]').click();
  await page.waitForSelector(`${sheet} [data-sheet="archive"]`, { visible: true });
  check((await text(`${sheet} [data-sheet="archive"]`))?.includes('Rainy day'), 'the archive does not have the renamed address after the lock');
  await page.keyboard.press('Escape');
  await sheetGone();
  // The local network goes again.
  check(!(await fromCore([['networks', 'remove', ['custom-31337']]])).answers[1]?.error, 'the local network was not removed');
  log('locked and unlocked');
} catch (e) {
  errors.push(e?.message ?? String(e));
  for (const p of (await browser?.pages()) ?? []) {
    const at = await p.$eval('[data-screen]', (el) => el.getAttribute('data-screen')).catch(() => null);
    if (at) errors.push(`stopped at the "${at}" screen: see failure.png`), await p.screenshot({ path: join(shots, 'failure.png') });
  }
} finally {
  await browser?.close();
  anvil?.kill();
}

if (errors.length) {
  console.error(`The core's last lines:\n${coreLog.slice(-25).join('\n')}\n`);
  console.error(errors.join('\n'));
  process.exit(1);
}
console.log(`e2e: every step passed in ${((Date.now() - t0) / 1000).toFixed(0)} s. Pictures: ${shots}`);
