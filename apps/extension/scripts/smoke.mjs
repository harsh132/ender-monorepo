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

  const page = await browser.newPage();
  await page.setViewport({ width: 360, height: 720 });
  page.on('pageerror', (e) => errors.push(`page error: ${e.message}`));
  page.on('console', (m) => m.type() === 'error' && errors.push(`console error: ${m.text()}`));

  const screen = (name) => page.waitForSelector(`[data-screen="${name}"]`, { timeout: 10_000 });
  /** A real mouse click on the control that shows `text`, inside `within`. It waits until the control is on. */
  const click = async (text, tag = 'button', within = 'body') => {
    const found = await page.waitForFunction(
      (text, tag, within) => [...document.querySelectorAll(`${within} ${tag}`)].find((el) => el.textContent.trim().includes(text) && !el.disabled) ?? false,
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

  /** From the welcome page to the passkey offer: the phrase, the check of it, the password. */
  const toPasskeyOffer = async (pictures) => {
    const shot = (name) => (pictures ? shoot(name) : null);
    await screen('welcome');
    await shot('welcome');
    await click('Create a new wallet');
    await screen('phrase');
    const words = await page.$$eval('.words li', (items) => items.map((li) => li.textContent));
    if (words.length !== 12) errors.push(`the phrase has ${words.length} words`);
    await shot('phrase');
    await click('I wrote the words down', 'label');
    await click('Continue');
    await screen('confirm');
    const asked = await page.$$eval('.choices legend', (items) => items.map((l) => Number(l.textContent.replace('Word ', ''))));
    for (const [i, position] of asked.entries()) await click(words[position - 1], 'label', `.choices:nth-of-type(${i + 1})`);
    await shot('confirm');
    await click('Continue');
    await screen('password');
    await page.type('input[autocomplete="new-password"]', 'a long test password');
    await page.type('.field-wrap:nth-of-type(2) input', 'a long test password');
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
  await other.evaluate(() => localStorage.removeItem('ender.mock.v3'));
  await other.close();
  await toPasskeyOffer(false);
  await click('Not now');
  await screen('home');
  const balance = await page.$eval('.balance', (el) => el.textContent);
  if (!/^\$[\d,]+\.\d\d$/.test(balance)) errors.push(`the balance reads "${balance}"`);
  if ((await page.$$('.row')).length < 5) errors.push('home shows fewer than five rows');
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
  const dollars = async (side) => Number((await text(`[data-balance="${side}"]`)).replace(/[$,]/g, ''));
  const back = async () => {
    await page.locator('button[aria-label="Back"]').click();
    await screen('home');
  };
  await click('Receive');
  await screen('receive');
  if (!(await text('[data-address="private"]')).startsWith('0zk1')) errors.push('receive does not show the private address');
  await shoot('receive');
  await click('Public', 'label');
  if (!/^0x[0-9a-f]{40}$/.test(await text('[data-address="public"]'))) errors.push('receive does not show the public address');
  if (!(await page.$('.qr path'))) errors.push('receive shows no code');
  await back();

  // A payment from the private balance to a public address: the form refuses too much, then the
  // review, the proof, the result, and details that name the balance that paid.
  const privateBefore = await dollars('private');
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
  const privateAfter = await dollars('private');
  if (!(privateAfter < privateBefore)) errors.push(`the private balance did not go down after a payment: ${privateBefore} to ${privateAfter}`);

  // A payment that the network refuses: the error, and nothing leaves.
  const publicBefore = await dollars('public');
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
  if ((await dollars('public')) !== publicBefore) errors.push('a refused payment changed the public balance');

  // Make the public funds private.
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
  if (!((await dollars('public')) < publicBefore)) errors.push('the public balance did not go down after "make private"');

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

  // A token, and the activity list.
  await click('Ether');
  await screen('token');
  await shoot('token');
  await back();
  await click('See all');
  await screen('activity');
  const rows = (await page.$$('.row')).length;
  if (rows !== 8) errors.push(`the activity list has ${rows} rows, not the 5 samples and 3 new ones`);
  await shoot('activity');
  await back();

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
