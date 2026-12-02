// A check of the built extension in Chromium: it walks the screens as a user does, and fails on a
// page error or a missing screen. It also saves a picture of each screen, in both themes.
//   CHROME=<a Chromium or Chrome for Testing binary> bun scripts/smoke.mjs
// Branded Chrome does not load an unpacked extension from the command line.
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(app, 'dist');
const shots = join(app, '.cache', 'shots');
if (!process.env.CHROME) throw new Error('Set CHROME to a Chromium binary.');
rmSync(join(app, '.cache'), { recursive: true, force: true });
mkdirSync(shots, { recursive: true });

const browser = await puppeteer.launch({
  executablePath: process.env.CHROME,
  headless: true,
  userDataDir: join(app, '.cache', 'profile'),
  args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, '--no-first-run'],
});
const errors = [];
try {
  const worker = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('background.js'), { timeout: 20_000 });
  const origin = `chrome-extension://${new URL(worker.url()).host}`;
  // The check reads the clipboard after a copy.
  await browser.defaultBrowserContext().overridePermissions(origin, ['clipboard-read', 'clipboard-write']);

  const page = await browser.newPage();
  // VIEW=420x1500 takes the pictures in a panel of that size. The checks are the same.
  const [width, height] = (process.env.VIEW ?? '360x720').split('x').map(Number);
  await page.setViewport({ width, height });
  page.on('pageerror', (e) => errors.push(`page error: ${e.message}`));
  page.on('console', (m) => m.type() === 'error' && errors.push(`console error: ${m.text()}`));

  // Visible: the screens below the top one stay in the page, hidden.
  const screen = (name) => page.waitForSelector(`[data-screen="${name}"]`, { visible: true, timeout: 10_000 });
  /**
   * A real mouse click on the control that shows `text`, inside `within`. It waits until the control
   * is on and in its place: a sheet or a screen that comes in has stopped. A motion without an end
   * (the eye) does not count. A control that the user cannot see or use is not found: the closed
   * search keeps its tiles in the page.
   */
  const click = async (text, tag = 'button', within = 'body') => {
    const found = await page.waitForFunction(
      (text, tag, within) => {
        const moves = (el) => el.getAnimations().some((a) => a.playState === 'running' && Number.isFinite(a.effect.getComputedTiming().endTime));
        const inPlace = (el) => !el || (!moves(el) && inPlace(el.parentElement));
        const usable = (el) => !el.disabled && !el.closest('[inert]') && el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
        return [...document.querySelectorAll(`${within} ${tag}`)].find((el) => el.textContent.trim().includes(text) && usable(el) && inPlace(el)) ?? false;
      },
      { timeout: 10_000 },
      text,
      tag,
      within,
    );
    await found.asElement().click();
  };
  /** A picture of the page in each theme. The blink can be in any frame: these are for people, not for a comparison. */
  const shoot = async (name, target = page) => {
    for (const theme of ['light', 'dark']) {
      await target.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }]);
      // The colours change over 150 ms.
      await new Promise((done) => setTimeout(done, 250));
      await target.screenshot({ path: join(shots, `${name}-${theme}.png`) });
    }
  };

  /** From the welcome page to the passkey offer: the phrase, the password. */
  const toPasskeyOffer = async (pictures) => {
    const shot = (name) => (pictures ? shoot(name) : null);
    await screen('welcome');
    await shot('welcome');
    await click('Create a new wallet');
    await screen('phrase');
    const words = await page.$$eval('.words li', (items) => items.map((li) => li.textContent));
    if (words.length !== 12) errors.push(`the phrase has ${words.length} words`);
    // The way to copy the phrase is closed. Open, it shows the warning before the button, and the
    // button puts the 12 words on the clipboard.
    if (await page.$('.more[open]')) errors.push('the row that copies the phrase is open at the start');
    await click('Copy to the clipboard', 'summary');
    await page.waitForSelector('.more[open] .notice');
    await click('Copy the recovery phrase');
    await page.waitForFunction(() => [...document.querySelectorAll('.more button')].some((b) => b.textContent.includes('Copied')), { timeout: 5_000 });
    const clipboard = await page.evaluate(() => navigator.clipboard.readText());
    if (clipboard !== words.join(' ')) errors.push(`the clipboard has "${clipboard}", not the recovery phrase`);
    await shot('phrase');
    await click('I wrote the words down', 'label');
    await click('Continue');
    await screen('password');
    await page.type('input[autocomplete="new-password"]', 'a long test password');
    // Tab goes to "Password again", not to the button that shows the password.
    await page.keyboard.press('Tab');
    await page.keyboard.type('a long test password');
    if ((await page.$eval('.field-wrap:nth-of-type(2) input', (el) => el.value)) !== 'a long test password') errors.push('Tab after the password does not go to "Password again"');
    await shot('password');
    await click('Create the wallet');
    await screen('quick');
    await shot('quick');
  };

  await page.goto(`${origin}/sidepanel.html`);
  await toPasskeyOffer(true);

  // Another page deletes the wallet during the offer: the setup starts again from its first page.
  const other = await browser.newPage();
  await other.goto(`${origin}/gallery.html`);
  await other.evaluate(() => localStorage.removeItem('ender.mock.v6'));
  await other.close();
  await toPasskeyOffer(false);
  await click('Not now');
  await screen('home');
  // The first show of home: the eye opens, the total counts up, then the rest comes.
  await page.waitForSelector('.home.settled');
  const balance = await page.$eval('.total', (el) => el.textContent);
  if (!/^\$[\d,]+\.\d\d$/.test(balance)) errors.push(`the total reads "${balance}"`);
  if ((await page.$$('[data-screen="home"] .row')).length !== 4) errors.push('home does not show the four tokens of the sample wallet');
  await shoot('home');

  // Lock, a refused password, then the right one.
  await page.locator('button[aria-label="Lock the wallet"]').click();
  await screen('unlock');
  await page.type('input[type="password"]', 'wrong');
  await click('Unlock');
  await page.waitForSelector('[role="alert"]', { timeout: 10_000 });
  await shoot('unlock-refused');
  await page.locator('input[type="password"]').fill('a long test password');
  await click('Unlock');
  await screen('home');

  // The wallet is the same after the page opens again.
  await page.reload();
  await screen('home');

  // Receive: a code and the address, for each balance.
  const text = (selector) => page.$eval(selector, (el) => el.textContent.trim());
  const dollars = async (selector) => Number((await text(selector)).replace(/[$,]/g, ''));
  /** A view of the dock. */
  const view = async (label, name) => {
    await page.locator(`.dock button[aria-label="${label}"]`).click();
    await screen(name);
  };
  /** Home's total: all the networks, the private balance and the public addresses. */
  const total = () => dollars('.total');
  /** What the public addresses have: their view shows the sum. */
  const publicTotal = async () => {
    await view('Public addresses', 'public');
    const sum = await dollars('[data-balance="public"]');
    await view('Home', 'home');
    return sum;
  };
  const back = async (to = 'home') => {
    await page.locator('button[aria-label="Back"]').click();
    await screen(to);
  };
  // The first show is over: the total does not count up now.
  await page.waitForSelector('.home.settled');
  if ((await total()) !== 9648.79) errors.push(`the total of the sample wallet is ${await total()}`);
  if ((await publicTotal()) !== 1236.18) errors.push('the public addresses of the sample wallet do not have $1,236.18');
  await click('Receive');
  await screen('receive');
  if (!(await text('[data-address="private"]')).startsWith('0zk1')) errors.push('receive does not show the private address');
  await shoot('receive');
  await click('Public', 'label');
  if (!/^0x[0-9a-f]{40}$/.test(await text('[data-address="public"]'))) errors.push('receive does not show the public address');
  if (!(await page.$('.qr path'))) errors.push('receive shows no code');
  // The browser refuses the clipboard: the page says so, and has no error.
  await page.evaluate(() => (navigator.clipboard.writeText = () => Promise.reject(new DOMException('refused', 'NotAllowedError'))));
  await click('Copy the address');
  await page.waitForSelector('.actions [role="alert"]', { timeout: 5_000 });
  await page.evaluate(() => delete navigator.clipboard.writeText);
  await back();

  // A payment from the private balance to a public address: the form refuses too much, then the
  // review, the proof, the result, and details that name the balance that paid.
  const totalBefore = await total();
  await click('Send');
  await screen('send');
  await page.type('input[placeholder^="0zk"]', '0x1111111111111111111111111111111111111111');
  await page.type('input[inputmode="decimal"]', '25');
  await page.waitForSelector('[role="alert"]');
  await shoot('send');
  await page.locator('input[inputmode="decimal"]').fill('0.1');
  await click('Review');
  await screen('send-review');
  await shoot('send-review');
  await click('Send 0.1 ETH');
  await screen('send-running');
  await shoot('send-running');
  await page.waitForSelector('[data-screen="send-done"]', { timeout: 20_000 });
  await shoot('send-done');
  await click('See the details');
  await screen('activity-detail');
  const details = await text('[data-screen="activity-detail"]');
  if (!details.includes('BalancePrivate')) errors.push('the details of a payment from the private balance do not name that balance');
  if (!details.includes('Not who sent it')) errors.push('the details of a payment do not say what the chain shows');
  await back();
  const totalAfter = await total();
  if (!(totalAfter < totalBefore)) errors.push(`the total did not go down after a payment: ${totalBefore} to ${totalAfter}`);

  // A payment that the network refuses: the error, and nothing leaves.
  const publicBefore = await publicTotal();
  await click('Send');
  await screen('send');
  await click('Public', 'label');
  await page.type('input[placeholder^="0zk"]', '0x000000000000000000000000000000000000dead');
  await page.type('input[inputmode="decimal"]', '0.01');
  await click('Review');
  await click('Send 0.01 ETH');
  await page.waitForSelector('[data-screen="send-failed"]', { timeout: 20_000 });
  await shoot('send-failed');
  await click('Close');
  await screen('home');
  if ((await publicTotal()) !== publicBefore || (await total()) !== totalAfter) errors.push('a refused payment changed a balance');

  // The public addresses: one address in its sheet, a new address, the archive.
  await view('Public addresses', 'public');
  await shoot('public');
  const addressRows = () => page.$$eval('[data-screen="public"] > .row .row-title:first-child', (titles) => titles.map((el) => el.textContent));
  if ((await addressRows()).join() !== 'Account 1,NFT drops,Payroll,app.uniswap.org') errors.push(`the public addresses are ${await addressRows()}`);
  if ((await page.$$('[data-screen="public"] .marks [role="img"]')).length !== 2) errors.push('the list does not mark the address of the connected site and the address that makes incoming funds private');
  const sheetIs = (name) => page.waitForSelector(`dialog[open] [data-sheet="${name}"]`, { visible: true });
  const sheetGone = () => page.waitForFunction(() => !document.querySelector('dialog[open]'));
  await click('Account 1');
  await sheetIs('address');
  if (!/^0x[0-9a-f]{40}$/.test(await text('dialog[open] .address'))) errors.push('the sheet of an address does not show the address');
  // An address with funds does not go to the archive.
  if (!(await page.$eval('dialog[open] .part .btn:disabled', (el) => el.textContent.includes('Archive')).catch(() => false))) errors.push('an address with funds can go to the archive');
  await page.locator('dialog[open] button[role="switch"]').click();
  await page.waitForSelector('dialog[open] button[role="switch"][aria-checked="true"]');
  await shoot('address-sheet');
  await page.locator('dialog[open] button[role="switch"]').click();
  await page.keyboard.press('Escape');
  await sheetGone();
  await click('New');
  await sheetIs('new');
  await page.keyboard.type('Cold');
  await shoot('new-address');
  await click('Make the address', 'button', 'dialog[open]');
  await sheetGone();
  if (!(await addressRows()).includes('Cold')) errors.push('the new address is not in the list');
  await click('Cold');
  await sheetIs('address');
  await click('Archive this address', 'button', 'dialog[open]');
  await sheetGone();
  if ((await addressRows()).includes('Cold')) errors.push('the archived address is still in the list');
  await page.locator('button[aria-label="Archived addresses"]').click();
  await sheetIs('archive');
  await shoot('archive');
  await click('Restore', 'button', 'dialog[open]');
  await page.waitForFunction(() => document.querySelector('dialog[open] .sheet-note'));
  await page.keyboard.press('Escape');
  await sheetGone();
  if (!(await addressRows()).includes('Cold')) errors.push('the address that came back from the archive is not in the list');

  // Make the public funds private, from the same view.
  await click('Make private');
  await screen('move');
  await click('Use all');
  await shoot('move');
  await click('Review');
  await screen('move-review');
  await click('Make private');
  await page.waitForSelector('[data-screen="move-done"]', { timeout: 20_000 });
  await click('Done');
  await screen('home');
  if (!((await publicTotal()) < publicBefore)) errors.push('the public addresses did not go down after "make private"');
  // A move between the two balances does not change the total.
  if ((await total()) !== totalAfter) errors.push('"make private" changed the total');

  // A swap, and from its result to its details.
  await click('Swap');
  await screen('swap');
  await page.type('input[aria-label="Amount to pay"]', '0.5');
  await page.waitForSelector('[data-quote="ready"]');
  await shoot('swap');
  await click('Swap privately');
  await page.waitForSelector('[data-screen="swap-done"]', { timeout: 20_000 });
  await click('See the details');
  await screen('activity-detail');
  await shoot('activity-detail');
  await back();

  // A token opens in a sheet: its two parts, each network, and the public addresses that have it.
  const sheetOf = (name) => page.waitForSelector(`dialog[open] [data-sheet="${name}"]`, { visible: true });
  const noSheet = () => page.waitForFunction(() => !document.querySelector('dialog[open]'));
  await click('USD Coin');
  await sheetOf('token');
  const usdc = await text('dialog[open]');
  for (const part of ['Private', 'Public', 'Ethereum', 'Arbitrum', 'app.uniswap.org', '316.29 USDC', 'Make private']) if (!usdc.includes(part)) errors.push(`the sheet of USDC does not show "${part}"`);
  await shoot('token-sheet');
  await page.keyboard.press('Escape');
  await noSheet();
  // A token with no public part has no way to make it private. Its Send goes to the Send screen with the token.
  await click('Wrapped Ether');
  await sheetOf('token');
  if ((await text('dialog[open] .sheet-acts')).includes('Make private')) errors.push('the sheet of a token with no public part offers "Make private"');
  await click('Send', 'button', 'dialog[open]');
  await screen('send');
  if (await page.$('dialog[open]')) errors.push('the sheet of the token stays open over the Send screen');
  if (!(await text('[data-screen="send"] .token-btn')).includes('WETH')) errors.push('Send from the sheet of a token does not have the token');
  await back();
  // The lists of home: the hidden balances, the activity in days, one network.
  const list = (name) => page.waitForSelector(`[data-list="${name}"]`, { visible: true });
  const tab = () => page.$eval('[data-screen="home"] .seg label:has(input:checked)', (el) => el.textContent);
  const totalText = () => text('.total');
  const afterSwap = await total();
  await page.locator('.stage-eye').click();
  await page.waitForFunction(() => !/\d/.test(document.querySelector('.total').textContent));
  const dots = (await page.$$('[data-screen="home"] [aria-label="Hidden"]')).length;
  if (dots !== 9) errors.push(`the shut eye hides ${dots} amounts of home, not the total and the two amounts of each of the four tokens`);
  await shoot('home-hidden');
  // The choice stays when the page opens again.
  await page.reload();
  await screen('home');
  if (!(await page.$('.stage-eye[aria-pressed="true"]')) || /\d/.test(await totalText())) errors.push('the balances show again after the page opens again');
  await page.locator('.stage-eye').click();
  await page.waitForSelector('.home.settled');
  await page.waitForFunction(() => /\d/.test(document.querySelector('.total').textContent));
  if ((await total()) !== afterSwap) errors.push('the total is not the same after the eye opens again');
  await click('Activity', 'label');
  await list('activity');
  const rows = (await page.$$('[data-list="activity"] .row')).length;
  if (rows !== 8) errors.push(`the activity list has ${rows} rows, not the 5 samples and 3 new ones`);
  if ((await text('[data-list="activity"] .sec h2')) !== 'Today') errors.push('the activity is not in days, with today first');
  await shoot('activity');
  // The network selector is a filter on the lists, not on the total.
  await page.locator('.menu-btn').click();
  await shoot('networks-menu');
  await click('Arbitrum', '.menu label');
  await page.waitForFunction(() => document.querySelectorAll('[data-list="activity"] .row').length === 1 && !document.querySelector(':popover-open'));
  if ((await total()) !== afterSwap) errors.push('the network selector changed the total');
  await page.locator('.menu-btn').click();
  await click('All networks', '.menu label');
  await page.waitForFunction(() => document.querySelectorAll('[data-list="activity"] .row').length === 8 && !document.querySelector(':popover-open'));
  // "Back" shows the view below as the user left it: the tab stays.
  await click('mira.eth');
  await screen('activity-detail');
  await back();
  if ((await tab()) !== 'Activity') errors.push(`after "Back" from a detail, the tab of home is "${await tab()}", not "Activity"`);
  await click('NFTs', 'label');
  await list('nfts');
  await click('Tokens', 'label');
  await list('tokens');
  // A screen that a button opens is new: it has nothing of its last time.
  await click('Send');
  await screen('send');
  await page.type('input[placeholder^="0zk"]', 'typed and left');
  await back();
  await click('Send');
  await screen('send');
  if ((await page.$eval('input[placeholder^="0zk"]', (el) => el.value)) !== '') errors.push('the Send screen, opened again, has the text of its last time');
  await back();

  // The search: "/" opens its field with the focus in it. Before the user types, it shows the last
  // receivers and tokens, and the grid.
  const searchOpen = async () => {
    await page.keyboard.press('/');
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Search the wallet');
  };
  const searchGone = () => page.waitForFunction(() => !document.querySelector('.search-open'));
  /** Types into the open search, and waits for what it finds. */
  const find = async (typed) => {
    await page.keyboard.type(typed);
    await page.waitForSelector('.search-results');
  };
  /** The titles of the results, from the field up. ">" is before the chosen one. */
  const results = () => page.$$eval('[role="option"]', (options) => options.map((el) => `${el.getAttribute('aria-selected') === 'true' ? '>' : ''}${el.querySelector('.row-title').textContent}`));
  await searchOpen();
  const recent = await page.$$eval('.search-recent button', (buttons) => buttons.map((el) => el.lastElementChild.textContent));
  if (recent.length !== 5 || !['0zk1…k4x9', 'mira.eth', 'USDC'].every((name) => recent.includes(name))) errors.push(`the search shows these recent ones: ${recent}`);
  if ((await page.$$('.search-grid button')).length !== 9) errors.push('the grid of the search does not have nine tiles');
  await shoot('search');
  // Escape closes it, and the focus goes back to its button.
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Search' && !document.querySelector('.search-open'));
  // The best result is next to the field. "Up" goes to the next one, and Enter opens the chosen
  // one: here, home's lists on one network.
  await searchOpen();
  await find('eth');
  if ((await results()).join() !== '>Ether,Ethereum Mainnet,Wrapped Ether') errors.push(`"eth" finds ${await results()}`);
  await shoot('search-results');
  await page.keyboard.press('ArrowUp');
  await page.waitForFunction(() => document.querySelectorAll('[role="option"]')[1]?.getAttribute('aria-selected') === 'true');
  await page.keyboard.press('Enter');
  await searchGone();
  await page.waitForFunction(() => document.querySelector('.menu-btn').textContent.includes('Ethereum'));
  await page.locator('.menu-btn').click();
  await click('All networks', '.menu label');
  await page.waitForFunction(() => !document.querySelector(':popover-open'));
  // A token opens in its sheet.
  await searchOpen();
  await find('usd');
  await page.keyboard.press('Enter');
  await sheetOf('token');
  if (!(await text('dialog[open] .sheet-top')).includes('USD Coin')) errors.push('the search does not open the sheet of the token that it found');
  await page.keyboard.press('Escape');
  await noSheet();
  // A public address opens in its sheet, on the view of the public addresses.
  await searchOpen();
  await find('payroll');
  await page.keyboard.press('Enter');
  await screen('public');
  await sheetIs('address');
  if (!(await text('dialog[open] .sheet-top')).includes('Payroll')) errors.push('the search does not open the sheet of the address that it found');
  await page.keyboard.press('Escape');
  await sheetGone();
  // A whole address is a receiver: the form of the payment has it.
  const receiver = '0x2222222222222222222222222222222222222222';
  await searchOpen();
  await find(receiver);
  if ((await results())[0] !== '>Send to 0x2222…2222') errors.push(`a typed address finds ${await results()}`);
  await page.keyboard.press('Enter');
  await screen('send');
  if ((await page.$eval('input[placeholder^="0zk"]', (el) => el.value)) !== receiver) errors.push('Send from the search does not have the receiver');
  // A screen is above the views: "/" does not open the search.
  await page.evaluate(() => document.activeElement.blur());
  await page.keyboard.press('/');
  if (await page.$('.search-open')) errors.push('the search opens over a screen');
  await back('public');
  await view('Home', 'home');
  // Nothing matches. A click on the view behind closes the search.
  await searchOpen();
  await find('zzzz');
  if (!(await text('.search-results')).includes('Nothing in this wallet matches')) errors.push('the search does not say that nothing matches');
  await page.locator('.veil').click({ offset: { x: 40, y: 40 } });
  await searchGone();
  // A tile of the grid opens its place. The tile of a site opens the site in a tab of its own.
  await searchOpen();
  await click('Networks', 'button', '.search-grid');
  await screen('networks');
  await back();
  await page.evaluate(() => (window.open = (...args) => void (window.opened = args)));
  await searchOpen();
  await click('Uniswap', 'button', '.search-grid');
  await searchGone();
  const opened = await page.evaluate(() => window.opened);
  if (opened?.[0] !== 'https://app.uniswap.org' || opened[1] !== '_blank' || !opened[2].includes('noreferrer')) errors.push(`the tile of a site opened ${opened}`);

  // Settings: the theme, an account and its name, a network.
  const password = 'a long test password';
  const sheet = 'dialog[open]';
  await view('Settings', 'settings');
  await shoot('settings');
  const forced = () => page.evaluate(() => document.documentElement.dataset.theme ?? null);
  await click('Dark', 'label');
  if ((await forced()) !== 'dark') errors.push('the dark theme is not set on the page');
  await click('System', 'label');
  if ((await forced()) !== null) errors.push('the system theme leaves a theme on the page');
  await click('Accounts');
  await screen('accounts');
  await click('Add an account');
  // The three accounts of the sample wallet, the one that the view of the public addresses made, and this one.
  await page.waitForFunction(() => document.querySelectorAll('[data-screen="accounts"] .row').length === 5);
  await page.locator('[data-screen="accounts"] input').fill('Savings');
  await click('Save');
  await page.waitForFunction(() => [...document.querySelectorAll('.row-title')].some((el) => el.textContent === 'Savings'));
  await shoot('accounts');
  await back('settings');
  await click('Networks');
  await screen('networks');
  await click('Arbitrum One');
  await page.waitForFunction(() => document.querySelector('.row:has(.mark)')?.textContent.includes('Arbitrum One'));
  await shoot('networks');
  await click('Sepolia Testnet');
  await back('settings');

  // Security: the passkey needs the password; the phrase shows after it.
  await click('Security');
  await screen('security');
  await page.locator('button[role="switch"]').click();
  await page.type(`${sheet} input[type="password"]`, 'wrong');
  await click('Turn on the passkey', 'button', sheet);
  await page.waitForSelector(`${sheet} [role="alert"]`);
  await page.locator(`${sheet} input[type="password"]`).fill(password);
  await click('Turn on the passkey', 'button', sheet);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('dialog[open]'));
  // The answer comes after its sheet was closed and another one was opened: that one stays.
  await click('Delete the wallet from this browser');
  await click('I have my recovery phrase', 'label', sheet);
  await page.waitForSelector('button[role="switch"][aria-checked="true"]');
  await new Promise((done) => setTimeout(done, 300));
  if (!(await page.$(`${sheet} input[type="checkbox"]:checked`))) errors.push('a late answer of the passkey closed the sheet that was opened after it');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('dialog[open]'));
  // The same sheet opened again during its operation: the late answer leaves the new opening as it is.
  await click('Change the password');
  const fields = `${sheet} input[type="password"]`;
  const fill = async (values) => {
    const inputs = await page.$$(fields);
    for (const [i, value] of values.entries()) await inputs[i].type(value);
  };
  await fill([password, password, password]);
  await click('Change the password', 'button', sheet);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('dialog[open]'));
  await click('Change the password');
  await fill(['typed in the new opening']);
  await page.waitForSelector('button[role="switch"][aria-checked="false"]');
  await new Promise((done) => setTimeout(done, 300));
  if ((await page.$eval(fields, (el) => el.value).catch(() => null)) !== 'typed in the new opening') errors.push('a late answer of the password change closed or cleared the sheet that was opened again');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('dialog[open]'));
  await page.locator('button[role="switch"]').click();
  await page.type(fields, password);
  await click('Turn on the passkey', 'button', sheet);
  await page.waitForSelector('button[role="switch"][aria-checked="true"]');

  // A sheet that closes while the phrase is looked up shows no phrase when it opens again.
  await click('Show the recovery phrase');
  await page.type(`${sheet} input[type="password"]`, password);
  await click('Show the phrase', 'button', sheet);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('dialog[open]'));
  await new Promise((done) => setTimeout(done, 1200));
  await click('Show the recovery phrase');
  await page.waitForSelector(`${sheet} input[type="password"]`);
  if (await page.$('[data-phrase="shown"]')) errors.push('the recovery phrase shows without the password, after its sheet closed during the lookup');
  await page.type(`${sheet} input[type="password"]`, password);
  await click('Show the phrase', 'button', sheet);
  await page.waitForSelector('[data-phrase="shown"]');
  if (!(await page.$('[data-phrase="shown"] .more:not([open])'))) errors.push('the shown recovery phrase has no closed row to copy it');
  if ((await page.$$('[data-phrase="shown"] li')).length !== 12) errors.push('the shown recovery phrase does not have 12 words');
  await shoot('phrase-shown');
  await click('Done', 'button', sheet);
  await shoot('security');
  await back('settings');
  await view('Home', 'home');
  await page.locator('button[aria-label="Lock the wallet"]').click();
  await screen('unlock');
  await click('Unlock with a passkey');
  await screen('home');

  // A site asks to connect. This page is a tab, not the side panel, so the request gets its own window.
  await view('Settings', 'settings');
  await click('A site asks to connect');
  const popup = await (await browser.waitForTarget((t) => t.url().includes('/request.html'), { timeout: 20_000 })).asPage();
  popup.on('pageerror', (e) => errors.push(`request window error: ${e.message}`));
  await popup.waitForSelector('[data-request="connect"]', { timeout: 10_000 });
  await shoot('request-window', popup);
  const closed = new Promise((done) => popup.once('close', done));
  await popup.locator('.request .btn-primary').click();
  await Promise.race([closed, new Promise((_, fail) => setTimeout(() => fail(new Error('the request window did not close after the answer')), 10_000))]);
  await page.bringToFront();
  await click('Connected sites');
  await screen('sites');
  // The sample wallet has one site from the start. Each site has its own address.
  await page.waitForFunction(() => document.querySelectorAll('[data-screen="sites"] .row').length === 2);
  const siteRows = await page.$$eval('[data-screen="sites"] .row', (rows) => rows.map((row) => [row.querySelector('.row-title').textContent, row.querySelector('.row-meta').textContent]));
  if (siteRows.map(([site]) => site).join() !== 'app.uniswap.org,app.example.org') errors.push(`the connected sites are ${siteRows.map(([site]) => site)}`);
  if (siteRows[0][1] === siteRows[1][1]) errors.push(`two sites show the same address: ${siteRows[0][1]}`);
  await shoot('sites');

  // Two requests while the wallet's page is open: each comes over the screen. Escape says no to the
  // first one only, and the second one is then on the page.
  const helper = await browser.newPage();
  await helper.goto(`${origin}/gallery.html`);
  for (const kind of ['connect', 'sign']) await helper.evaluate((kind) => chrome.runtime.sendMessage({ type: 'mock-request-arrived', kind }), kind);
  await helper.close();
  await page.bringToFront();
  await page.waitForSelector(`${sheet} [data-request="connect"]`);
  await page.keyboard.press('Escape');
  await page.waitForSelector(`${sheet} [data-request="sign"]`);
  await shoot('request-sheet');
  await click('Sign', 'button', sheet);
  await page.waitForFunction(() => !document.querySelector('dialog[open]'));
  if ((await page.$$('[data-screen="sites"] .row')).length !== 2) errors.push('the connect request that Escape refused changed the connected sites');
  await click('Disconnect');
  await page.waitForFunction(() => document.querySelectorAll('[data-screen="sites"] .row').length === 1);
  await click('Disconnect');
  await page.waitForFunction(() => document.querySelector('[data-screen="sites"] .empty'));
  await back('settings');
  // A site that is not connected keeps its address. The address is in the list while it has funds.
  await view('Public addresses', 'public');
  const afterDisconnect = await page.$$eval('[data-screen="public"] > .row .row-title:first-child', (titles) => titles.map((el) => el.textContent));
  if (!afterDisconnect.includes('app.uniswap.org') || afterDisconnect.includes('app.example.org')) errors.push(`after the two disconnects, the public addresses are ${afterDisconnect}`);
  if (await page.$('[data-screen="public"] .marks [aria-label="The site is connected"]')) errors.push('a site that is not connected has the mark of a connected site');
  await view('Settings', 'settings');

  // The end of the wallet on this browser: the setup starts again.
  await click('Security');
  await screen('security');
  await click('Delete the wallet from this browser');
  await click('I have my recovery phrase', 'label', sheet);
  await click('Delete the wallet', 'button', sheet);
  await screen('welcome');

  // The gallery draws every component.
  const gallery = await browser.newPage();
  await gallery.setViewport({ width: 820, height: 900 });
  gallery.on('pageerror', (e) => errors.push(`gallery page error: ${e.message}`));
  await gallery.goto(`${origin}/gallery.html`);
  await gallery.waitForSelector('.gallery-theme');
  for (const theme of ['light', 'dark']) {
    await gallery.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }]);
    await gallery.screenshot({ path: join(shots, `gallery-${theme}.png`), fullPage: true });
  }
} catch (e) {
  errors.push(e?.message ?? String(e));
  // Where it stopped: the screen's name, and a picture.
  for (const p of await browser.pages()) {
    const at = await p.$eval('[data-screen]', (el) => el.getAttribute('data-screen')).catch(() => null);
    if (at) errors.push(`stopped at the "${at}" screen: see failure.png`), await p.screenshot({ path: join(shots, 'failure.png') });
  }
} finally {
  await browser.close();
}

if (errors.length) {
  console.error(errors.join('\n'));
  process.exit(1);
}
console.log(`smoke: every screen opened. Pictures: ${shots}`);
