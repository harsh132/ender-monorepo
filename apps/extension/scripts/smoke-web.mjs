// A smoke check of the web build's frame with the mock wallet (`--web --mock`), with the headers of
// `web/_headers`. A wide window: the sidebar and its places, Ctrl+K and the search dialog with its
// keys, a token's sheet as a dialog, a screen from the sidebar, and the settings with no part of the
// extension. A narrow window: the phone's layout. No network, no core. Both themes.
//   CHROME=<a Chromium or Chrome for Testing binary> bun run smoke:web
// `bun run smoke:web` builds first. Pictures go to .cache/smoke-web-shots.
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

import { serveWeb } from './serve-web.mjs';

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const shots = join(app, '.cache', 'smoke-web-shots');
if (!process.env.CHROME) throw new Error('Set CHROME to a Chromium binary.');
rmSync(shots, { recursive: true, force: true });
mkdirSync(shots, { recursive: true });

const errors = [];
const check = (ok, message) => {
  if (!ok) errors.push(message);
};
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const server = serveWeb(join(app, 'dist-web-mock'), 4623);
const browser = await puppeteer.launch({ executablePath: process.env.CHROME, headless: true, args: ['--no-first-run'] });
try {
  for (const theme of ['dark', 'light']) {
    // Its own storage: the mock keeps its wallet in the page's storage.
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }]);
    page.on('pageerror', (e) => errors.push(`${theme}: page error: ${e.message}`));
    page.on('console', (m) => m.type() === 'error' && errors.push(`${theme}: ${m.text().slice(0, 200)}`));
    await page.goto(`http://localhost:${server.port}/`);
    const screen = (name) => page.waitForSelector(`[data-screen="${name}"]`, { visible: true, timeout: 30_000 });
    const visible = (selector) => page.$eval(selector, (el) => el.checkVisibility()).catch(() => false);
    const click = async (label, tag = 'button') => {
      const found = await page.waitForFunction(
        (label, tag) => {
          const moves = (el) => el.getAnimations().some((a) => a.playState === 'running' && Number.isFinite(a.effect.getComputedTiming().endTime));
          const inPlace = (el) => !el || (!moves(el) && inPlace(el.parentElement));
          return [...document.querySelectorAll(tag)].find((el) => el.textContent.trim().includes(label) && !el.disabled && !el.closest('[inert]') && el.checkVisibility() && inPlace(el)) ?? false;
        },
        { timeout: 30_000 },
        label,
        tag,
      );
      await found.asElement().click();
    };
    const shoot = (name) => page.screenshot({ path: join(shots, `${name}-${theme}.png`) });

    await screen('welcome');
    check(!(await visible('.side')), `${theme}: the welcome has a sidebar`);
    await click('Create a new wallet');
    await screen('phrase');
    await click('I wrote the words down', 'label');
    await click('Continue');
    await screen('password');
    await page.type('input[autocomplete="new-password"]', 'a long smoke password');
    await page.keyboard.press('Tab');
    await page.keyboard.type('a long smoke password');
    await click('Create the wallet');
    await screen('quick');
    await click('Not now');
    await screen('home');
    await wait(2500);

    // The frame: the sidebar, the panel, no dock.
    check(await visible('.side'), `${theme}: a wide window has no sidebar`);
    check(!(await visible('.dock')) && !(await visible('.search-btn')), `${theme}: a wide window shows the dock`);
    const panel = await page.$eval('#root', (el) => el.getBoundingClientRect().toJSON());
    const height = await page.evaluate(() => innerHeight);
    check(panel.left === 272 && panel.right === 1432 && panel.top === 8 && panel.bottom === height - 8, `${theme}: the panel is at ${JSON.stringify(panel)} in a window ${height} px high`);
    check((await page.$eval('.side-nav [aria-current="page"]', (el) => el.textContent.trim()).catch(() => null)) === 'Home', `${theme}: the sidebar does not mark Home`);
    await shoot('home');

    // The sidebar's width: a drag of its edge, the arrow keys, the browser keeps it, a double-click resets it.
    const left = () => page.$eval('#root', (el) => el.getBoundingClientRect().left);
    await page.mouse.move(272, 450);
    await page.mouse.down();
    await page.mouse.move(300, 450, { steps: 4 });
    await page.mouse.move(340, 450, { steps: 4 });
    await page.mouse.up();
    const sideWidth = await page.$eval('.side', (el) => el.getBoundingClientRect().width);
    check((await left()) === 340 && sideWidth === 340, `${theme}: after a drag to 340 the panel starts at ${await left()} and the sidebar is ${sideWidth} px`);
    check((await page.evaluate(() => localStorage.getItem('ender.side-width'))) === '340', `${theme}: the browser does not keep the sidebar's width`);
    await page.focus('.side-grip');
    await page.keyboard.press('ArrowLeft');
    check((await left()) === 324, `${theme}: ArrowLeft on the edge gives ${await left()}`);
    await page.mouse.click(324, 450, { count: 2 });
    check((await left()) === 272, `${theme}: a double-click on the edge gives ${await left()}`);
    await page.mouse.move(100, 900);

    check(!!(await page.$('.side-total .help-btn')), `${theme}: the sidebar's total does not say what it does not count`);

    // The search: Ctrl+K, a field at the top, the list down from it, and the arrow keys in that order.
    await page.keyboard.down('Control');
    await page.keyboard.press('k');
    await page.keyboard.up('Control');
    await page.waitForSelector('.search-open', { timeout: 5_000 });
    await wait(700);
    const bar = await page.$eval('.search-bar', (el) => el.getBoundingClientRect().toJSON());
    check(bar.top < 160 && Math.abs(bar.x + bar.width / 2 - 720) < 4 && bar.width === 600, `${theme}: the search field is at ${JSON.stringify(bar)}`);
    check(!(await page.$$eval('.search-grid button', (els) => els.some((b) => b.textContent.includes('Connected sites')))), `${theme}: the search offers the connected sites`);
    check(await page.$eval('.side', (el) => el.inert), `${theme}: the sidebar takes the focus under the search`);
    await shoot('search');
    await page.keyboard.type('us');
    await wait(400);
    const rows = await page.$$eval('.search-results [role="option"]', (els) => els.map((el) => el.getBoundingClientRect().top));
    check(rows.length > 1 && rows[0] < rows[1], `${theme}: the first hit is not at the top`);
    await page.keyboard.press('ArrowDown');
    check((await page.$eval('.search-results [aria-selected="true"]', (el) => el.id).catch(() => '')).endsWith('-1'), `${theme}: ArrowDown does not go to the second hit`);
    await shoot('search-typed');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.search-open', { hidden: true, timeout: 5_000 });

    // A token's sheet: a dialog in the middle of the window.
    await wait(500);
    await page.locator('[data-list="tokens"] .row').click();
    await page.waitForSelector('dialog[open]', { visible: true });
    await wait(700);
    const dialog = await page.$eval('dialog[open]', (el) => el.getBoundingClientRect().toJSON());
    check(dialog.top > 40 && dialog.bottom < 860 && Math.abs(dialog.x + dialog.width / 2 - 720) < 4, `${theme}: the sheet is at ${JSON.stringify(dialog)}`);
    await shoot('sheet');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('dialog[open]'));

    // A screen from the sidebar, then a view: the screen goes.
    await click('Send', '.side-acts button');
    await screen('send');
    await shoot('send');
    // Ctrl+K from a screen: the search opens over home. Escape gives the focus back to what had it.
    await page.focus('.side-find');
    await page.keyboard.down('Control');
    await page.keyboard.press('k');
    await page.keyboard.up('Control');
    await page.waitForSelector('.search-open', { timeout: 5_000 });
    check(!(await visible('[data-screen="send"]')), `${theme}: Ctrl+K did not leave the send screen`);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.search-open', { hidden: true, timeout: 5_000 });
    await wait(100);
    check(await page.evaluate(() => document.activeElement?.classList.contains('side-find')), `${theme}: the focus is not back on the sidebar's search`);
    await click('Settings', '.side-nav button');
    await screen('settings');
    const settings = await page.$eval('[data-screen="settings"]', (el) => el.textContent);
    check(!/Connected sites|toolbar icon/.test(settings), `${theme}: the settings have a part of the extension`);
    await shoot('settings');

    // A narrow window: the phone's layout.
    await page.setViewport({ width: 390, height: 844 });
    await wait(400);
    check(!(await visible('.side')) && (await visible('.dock')), `${theme}: a narrow window has the sidebar, or no dock`);
    await shoot('narrow');
    await context.close();
  }
} finally {
  await browser.close();
  server.stop(true);
}

if (errors.length) {
  console.error(`${errors.length} problem(s):\n- ${errors.join('\n- ')}`);
  process.exit(1);
}
console.log('web smoke passed');
