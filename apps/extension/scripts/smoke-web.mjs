// A smoke check of the web build's frame with the mock wallet (`--web --mock`), with the headers of
// `web/_headers`. A wide window: the sidebar and its places, Ctrl+K and the search dialog with its
// keys, a token's sheet as a dialog, a screen from the sidebar, and the settings with no part of the
// extension. A narrow window: the phone's layout. No network, no core. Both themes.
//   CHROME=<a Chromium or Chrome for Testing binary> bun run smoke:web
// `bun run smoke:web` builds first. Pictures go to .cache/smoke-web-shots.
// `bun scripts/smoke-web.mjs dark`, `light`, `passkey` or `back` checks one part of an existing
// build: they can run at the same time.
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

import { serveWeb } from './serve-web.mjs';

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const shots = join(app, '.cache', 'smoke-web-shots');
if (!process.env.CHROME) throw new Error('Set CHROME to a Chromium binary.');
const PARTS = ['dark', 'light', 'passkey', 'back'];
const parts = process.argv[2] ? [process.argv[2]] : PARTS;
if (!PARTS.includes(parts[0])) throw new Error(`The parts are ${PARTS.join(', ')}.`);
if (parts.length > 1) rmSync(shots, { recursive: true, force: true });
mkdirSync(shots, { recursive: true });

const errors = [];
const check = (ok, message) => {
  if (!ok) errors.push(message);
};
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const server = serveWeb(join(app, 'dist-web-mock'), 0);
const browser = await puppeteer.launch({ executablePath: process.env.CHROME, headless: true, args: ['--no-first-run'] });
try {
  for (const theme of parts.filter((p) => p === 'dark' || p === 'light')) {
    // Its own storage: the mock keeps its wallet in the page's storage.
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    await page.setViewport({ width: 1440, height: 900, hasTouch: true });
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }, { name: 'prefers-reduced-motion', value: 'no-preference' }]);
    page.on('pageerror', (e) => errors.push(`${theme}: page error: ${e.message}`));
    page.on('console', (m) => m.type() === 'error' && errors.push(`${theme}: ${m.text().slice(0, 200)}`));
    // Start offline, recover with only one source, then fail a refresh.
    await page.evaluateOnNewDocument((source) => {
      window.catalogRequests = 0;
      const original = window.fetch;
      window.fetch = (input, options) => {
        const url = typeof input === 'string' ? input : input.url;
        if (url !== 'https://chainlist.org/rpcs.json' && url !== 'https://chainid.network/chains.json') return original(input, options);
        const request = ++window.catalogRequests;
        if (request <= 2 || request > 4 || url !== source) return Promise.resolve(new Response(null, { status: 503 }));
        const base = { name: 'Base', chainId: 8453, isTestnet: false, nativeCurrency: { symbol: 'ETH', decimals: 18 },
          rpc: [{ url: 'https://other.example.com' }, 'https://base.example.com'] };
        const bnb = { ...base, name: 'BNB Smart Chain Mainnet', chainId: 56, nativeCurrency: { symbol: 'BNB', decimals: 18 },
          rpc: ['https://bsc-dataseed.bnbchain.org', 'https://live.example.com'] };
        return new Promise((resolve) => {
          window.finishCatalog = () => resolve(Response.json([base, bnb, { ...base, chainId: 1, name: 'Ethereum' },
            { ...base, chainId: 31415, name: 'Trial Testnet', isTestnet: true }]));
        });
      };
    }, theme === 'dark' ? 'https://chainlist.org/rpcs.json' : 'https://chainid.network/chains.json');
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
    const shoot = async (name) => {
      // What still moves, not each animation's `finished`: that promise can stay open for one that another change of style ended.
      await page.waitForFunction(() => !document.getAnimations().some((a) =>
        Number.isFinite(a.effect?.getComputedTiming().endTime) && a.playState === 'running'), { timeout: 10_000 });
      await page.screenshot({ path: join(shots, `${name}-${theme}.png`) });
    };
    const reaction = (name) => page.waitForSelector(`.endy-play [data-trick="${name}"]`, { timeout: 2000 });
    const settled = () => page.waitForSelector('.endy-play [data-trick]', { hidden: true, timeout: 3000 });

    await screen('welcome');
    check(!(await visible('.side')), `${theme}: the welcome has a sidebar`);
    // A successful HTTP response is insufficient: the browser must be able to
    // decode the SVGs under the web build's actual content type and CSP.
    await page.evaluate(async () => {
      for (const file of ['iris', 'endy', 'unlock-day', 'unlock-night']) {
        const image = new Image();
        image.src = `art/${file}.svg`;
        await image.decode();
      }
    });
    await shoot('welcome');
    // Keep square pixels in the valley even when a short window crops the scene.
    for (const [width, height] of [[390, 844], [380, 600], [320, 480]]) {
      await page.setViewport({ width, height, hasTouch: true });
      check(await page.evaluate(async () => {
        await document.fonts.ready;
        const welcome = document.querySelector('.welcome');
        const valley = welcome.querySelector('.valley');
        const artHeight = parseFloat(getComputedStyle(valley).backgroundSize.split(' ')[1]);
        return Math.abs(artHeight - valley.clientWidth * 166 / 180) < 1
          && welcome.scrollHeight <= welcome.clientHeight && welcome.scrollWidth <= welcome.clientWidth
          && !welcome.querySelector('.demo') && welcome.querySelectorAll('.page-actions button').length === 2;
      }), `${theme}: welcome artwork or actions at ${width}×${height}`);
      if (width === 390) await shoot('welcome-phone');
    }
    await page.setViewport({ width: 1440, height: 900, hasTouch: true });
    await page.tap('.valley-endy');
    await reaction('wave');
    await settled();
    await click('Create a wallet');
    await screen('choose');
    await click('Recovery phrase');
    await screen('phrase');
    await click('I wrote the words down', 'label');
    await click('Continue');
    await screen('password');
    check(await visible('.setup-landscape'), 'Password landscape missing');
    await shoot('password');
    await page.type('input[autocomplete="new-password"]', 'a long smoke password');
    await page.keyboard.press('Tab');
    await page.keyboard.type('a long smoke password');
    await click('Create the wallet');
    await screen('quick');
    check(await visible('.setup-landscape'), 'Passkey landscape missing');
    await shoot('quick');
    await click('Not now');
    await screen('ready');
    await click('Look around first');
    await screen('home');
    await wait(2500);

    // The frame: the sidebar, the panel, no dock.
    check(await visible('.side'), `${theme}: a wide window has no sidebar`);
    check(!(await visible('.dock')) && !(await visible('.search-btn')), `${theme}: a wide window shows the dock`);
    const panel = await page.$eval('.base', (el) => el.getBoundingClientRect().toJSON());
    const { width, height } = page.viewport();
    check(panel.left === 272 && panel.right === width && panel.top === 0 && panel.bottom === height, `${theme}: the panel is at ${JSON.stringify(panel)} in a ${width} × ${height} window`);
    check((await page.$eval('.side-nav [aria-current="page"]', (el) => el.textContent.trim()).catch(() => null)) === 'Home', `${theme}: the sidebar does not mark Home`);
    await page.mouse.move(1, 1);
    // The CSS layout switches immediately. React redraws the landscape on the media query's change event.
    const landscape = (width) => page.waitForFunction((width) => {
      const image = getComputedStyle(document.querySelector('.scenery')).backgroundImage;
      return decodeURIComponent(image).includes(`viewBox="0 0 ${width} 132"`);
    }, { timeout: 3000 }, width);
    await landscape(360);
    await shoot('home');
    const primaryColour = (scope) => page.$eval(`${scope} .btn-primary`, (el) => getComputedStyle(el).backgroundColor);
    const automaticColour = await primaryColour('.acts');
    const canvas = () => page.$eval('.layer:not([hidden])', (el) => getComputedStyle(el).backgroundColor);
    const homeCanvas = await canvas();
    const sky = (selector) => page.$eval(selector, (el) => getComputedStyle(el).getPropertyValue('--sky'));
    const closeSheet = async () => {
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('dialog[open]'));
    };
    await page.hover('.side-nav button:not([aria-current])');
    check(await page.evaluate(() => {
      const selected = document.querySelector('.side-nav [aria-current="page"]');
      const hovered = document.querySelector('.side-nav button:hover');
      const radius = getComputedStyle(selected).borderRadius;
      return hovered && getComputedStyle(hovered).borderRadius === radius && parseFloat(radius) >= selected.offsetHeight / 2;
    }), `${theme}: hovered and selected navigation should both be pills`);
    // SVG fragments can load with empty bounds even when the whole SVG decodes.
    check(await page.$$eval('.endy-play use', (parts) => parts.length > 0 && parts.every((part) => part.getBBox().width > 0)), `${theme}: Endy lost a layer`);
    await page.click('.endy');
    await reaction('wave');
    await page.focus('.endy');
    await page.keyboard.press('Space');
    await reaction('jump');
    await page.keyboard.press('Enter');
    await reaction('love');
    await page.click('.endy');
    await reaction('roll');
    await settled();
    check(await visible('.balance-toggle[aria-pressed=false]'), `${theme}: playing with Endy changed balance visibility`);
    check(!await page.$('.side-total, .side-acts'), `${theme}: Home has duplicate actions or balances`);
    await page.click('.balance-toggle');
    await page.waitForSelector('.scenery .mdots', { visible: true });
    check(await visible('.endy') && await visible('.balance-toggle[aria-pressed=true]'), `${theme}: hiding the balances hid Endy or left the Home toggle behind`);
    await page.click('.balance-toggle');
    await page.waitForSelector('.scenery .mdots', { hidden: true });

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

    check(!!(await page.$('.scenery .help-btn')), `${theme}: the Home total does not say what it does not count`);

    // The search: Ctrl+K, a field at the top, the list down from it, and the arrow keys in that order.
    await page.keyboard.down('Control');
    await page.keyboard.press('k');
    await page.keyboard.up('Control');
    await page.waitForSelector('.search-open', { timeout: 5_000 });
    await wait(700);
    const bar = await page.$eval('.search-bar', (el) => el.getBoundingClientRect().toJSON());
    const searchBorder = () => page.$eval('.search-bar:focus-within', (el) => getComputedStyle(el).borderColor);
    const originalBorder = await searchBorder();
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
    check(await sky('dialog[open] .sheet-body') === await sky('.side'), `${theme}: token details lost the wallet palette`);
    await closeSheet();

    // The list and generic dialogs use Home colours. A specific address keeps its own.
    const openAddress = async () => {
      await click('Public addresses', '.side-nav button');
      await screen('public');
      await page.locator('[data-screen="public"] > .row-btn').click();
      await page.waitForSelector('dialog[open] [data-sheet="address"]', { visible: true });
      check(await page.$eval('.address-cover', (el) => el.clientHeight <= 84), 'Address cover takes too much space');
      const colour = await sky('[data-sheet="address"]');
      await closeSheet();
      return colour;
    };
    const addressColour = await openAddress();
    check(await canvas() === homeCanvas, `${theme}: Public addresses lost the Home background`);

    check(await visible('.side-total .help-btn'), `${theme}: compact total lost its unpriced asset explanation`);
    await page.click('.side-total .icon-btn');
    await page.waitForSelector('.side-total .mdots', { visible: true });
    await page.click('.side-total .icon-btn');
    await page.waitForSelector('.side-total .mdots', { hidden: true });
    const homeAction = async (action) => {
      await click('Home', '.side-nav button');
      await screen('home');
      await click(action, '.acts button');
    };
    await page.evaluate(() => {
      window.panelAnimations = 0;
      document.addEventListener('animationend', (event) => {
        if (event.animationName === 'open-panel') window.panelAnimations++;
      });
    });
    await homeAction('Send');
    await screen('send');
    check(await canvas() === homeCanvas, `${theme}: Send lost the Home background`);
    check(await page.$eval('.layer:not([hidden])', (el) => getComputedStyle(el).animationName === 'open-panel'), `${theme}: Send has no desktop transition`);
    await page.waitForFunction(() => window.panelAnimations > 0, { timeout: 3000 });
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
    await wait(350);
    check(await canvas() === homeCanvas && await page.$eval('.base', (el) => el.offsetWidth) === panel.width,
      `${theme}: Settings does not fill the panel with the Home background`);
    // The place in the sidebar fades to its colour: the check waits for the end of the fade.
    check(await page.waitForFunction(() => {
      const selected = getComputedStyle(document.querySelector('.side-nav [aria-current="page"]')).backgroundColor;
      return [...document.querySelectorAll('.setting .thumb')].every((pill) => getComputedStyle(pill).backgroundColor === selected);
    }, { timeout: 5_000 }).then(() => true, () => false), `${theme}: Settings selections differ from the sidebar`);
    await shoot('settings');
    const ensSwitch = '[role="switch"][aria-label="Automatic ENS lookup"]';
    const ensEnabled = () => page.$eval(ensSwitch, (el) => el.getAttribute('aria-checked') === 'true');
    check(!await ensEnabled(), `${theme}: automatic ENS lookup should default to off`);
    const recipient = '0x' + '1'.repeat(40);
    for (const on of [true, false]) {
      await page.locator(ensSwitch).click();
      await page.waitForSelector(`${ensSwitch}[aria-checked="${on}"]`);
      await homeAction('Send');
      await screen('send');
      await page.locator('.to-input').fill(recipient);
      await page.locator('input[inputmode="decimal"]').fill('10');
      await click('Review', '.actions button');
      await page.waitForSelector('.recipient-review');
      const lookup = '.recipient-review button[aria-disabled]';
      const ensStatus = (text) => page.waitForFunction((expected) => document.querySelector('.recipient-review [role="status"]')?.textContent.includes(expected), {}, text);
      if (!on) {
        check(await page.$eval(lookup, (el) => el.textContent.includes('Look up ENS')), 'Automatic lookup ran when disabled');
        await page.setOfflineMode(true);
        await page.focus(lookup);
        await page.keyboard.press('Enter');
        await ensStatus('ENS unavailable');
        check(await page.$eval(lookup, (el) => el === document.activeElement && el.textContent.includes('Retry')), 'ENS failure lost focus or retry');
        await page.setOfflineMode(false);
        await page.keyboard.press('Enter');
      }
      await ensStatus('No matching ENS');
      if (!on) check(await page.$eval(lookup, (el) => el === document.activeElement), 'ENS retry lost focus');
      check(await page.$eval('.recipient-review .mono', (el) => el.textContent) === recipient, 'Lookup changed recipient');
      await page.keyboard.press('Escape');
      await page.waitForSelector('dialog[open]', { hidden: true });
      await click('Settings', '.side-nav button');
      await screen('settings');
      check(await ensEnabled() === on, 'ENS lookup choice lost after navigating');
    }
    check(!await page.$('#background-darkness'), 'Unexpected darkness slider');
    if (theme === 'dark') {
      check(homeCanvas === 'rgb(8, 9, 10)', 'Dark mode should use #08090A');
      await click('Light', '.setting label');
      check(await canvas() !== homeCanvas, 'Light mode retained the dark background');
      await click('System', '.setting label');
      check(await canvas() === homeCanvas, 'System mode lost the dark background');
    }
    const mark = () => page.$eval('.side-who .sigil', (el) => el.innerHTML);
    const original = await mark();
    await click('Home palette');
    // Every preset should reach the surrounding page, the dialog, and its
    // portrait artwork. Resetting to mint must also remove the previous tint.
    const presets = await page.$$eval('.palette-grid input', (inputs) => inputs.map((el) => el.value).slice(2));
    const checkContrast = async (name) => {
      const ratios = await page.evaluate(async () => {
        const selected = document.querySelector('.side-nav [aria-current="page"]');
        const normal = document.querySelector('.side-nav button:not([aria-current])');
        const primary = document.querySelector('.palette-picker .btn-primary');
        await Promise.all([selected, normal, primary].flatMap((el) => el.getAnimations().map((a) => a.finished.catch(() => {}))));
        // Let Chromium convert color-mix() results to sRGB for the contrast calculation.
        const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
        const luminance = (colour) => {
          ctx.fillStyle = colour;
          ctx.fillRect(0, 0, 1, 1);
          const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, (v) => {
            const x = v / 255;
            return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        const contrast = (el, surface = el) => {
          const a = luminance(getComputedStyle(el).color);
          const b = luminance(getComputedStyle(surface).backgroundColor);
          return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        };
        return { selected: contrast(selected), sidebar: contrast(normal, normal.closest('.side')), primary: contrast(primary) };
      });
      for (const [part, ratio] of Object.entries(ratios)) check(ratio >= 4.5, `${theme} ${name} ${part} contrast was ${ratio.toFixed(2)}`);
    };
    const colours = new Set();
    for (const preset of presets) {
      await click(preset, '.palette-grid label');
      const colour = await sky('.side');
      check(colour && colour === await sky('.base') && colour === await sky('dialog[open] .sheet-body'),
        `${theme}: inconsistent ${preset} palette`);
      colours.add(colour);
      await checkContrast(preset);
      if (theme === 'dark') check(await canvas() === 'rgb(8, 9, 10)', `${preset} changed the dark background`);
      await page.evaluate(async (name) => {
        const image = new Image();
        image.src = `art/unlock-${name}.svg`;
        await image.decode();
      }, `${theme === 'dark' ? 'night' : 'day'}-${preset}`);
    }
    check(colours.size === presets.length, `${theme}: two presets used the same colour`);
    await click('Original mint', '.palette-grid label');
    await checkContrast('Original mint');
    if (theme === 'dark') check(await canvas() === 'rgb(8, 9, 10)', 'Original mint changed the dark background');
    check(!await sky('.side') && !await sky('dialog[open] .sheet-body'), `${theme}: mint retained the previous tint`);
    await click('Iris', '.palette-grid label');
    await wait(350);
    const irisCanvas = await canvas();
    check(theme === 'dark' ? irisCanvas === 'rgb(8, 9, 10)' : irisCanvas !== homeCanvas, `${theme}: unexpected Iris background`);
    await shoot('palette');
    await click('Done', 'dialog button');
    await page.waitForFunction(() => !document.querySelector('dialog[open]'));
    await click('Home', '.side-nav button');
    await screen('home');
    await wait(400);
    const chosen = await mark();
    check(chosen !== original && chosen === await page.$eval('.bar-top .sigil', (el) => el.innerHTML), `${theme}: the sidebar and the phone have different wallet colours`);
    check(await page.evaluate(() => {
      const sky = (selector) => getComputedStyle(document.querySelector(selector)).getPropertyValue('--sky');
      return sky('.side') && sky('.side') === sky('.base') && localStorage.getItem('ender.homePalette') === 'Iris';
    }), `${theme}: the Home palette is not saved or does not reach the sidebar`);
    await page.mouse.move(1, 1);
    await shoot('iris');
    const chosenColour = await primaryColour('.acts');
    check(await canvas() === irisCanvas, `${theme}: Home and Settings disagree on the new palette`);
    await page.click('.side-find');
    await page.waitForSelector('.search-bar:focus-within');
    await wait(500);
    check(await searchBorder() !== originalBorder, `${theme}: the focused search border did not follow the Home palette`);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.search-open', { hidden: true, timeout: 5_000 });
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }, { name: 'prefers-reduced-motion', value: 'reduce' }]);
    check(addressColour && await openAddress() === addressColour, `${theme}: changing Home recoloured a public address`);
    check(await canvas() === irisCanvas && await primaryColour('.view-head') === chosenColour, `${theme}: Public addresses did not follow Iris`);
    await shoot('public');
    await click('New', '.view-head button');
    await page.waitForSelector('dialog[open] [data-sheet="new"]');
    check(await primaryColour('[data-sheet="new"]') === chosenColour, `${theme}: New address lost the wallet palette`);
    await shoot('new-address');
    await closeSheet();
    for (const [label, route] of [['Receive', 'receive'], ['Swap', 'swap'], ['Make private', 'move'], ['Security', 'security']]) {
      if (label === 'Receive') await page.locator('.side-who').click();
      else if (label === 'Swap') await homeAction(label);
      else await click(label, '.side-nav button');
      await screen(route);
      if (route === 'swap') {
        check(await page.$eval('.layer:not([hidden])', (el) => getComputedStyle(el).animationName === 'none'), 'Reduced motion still animates the swap screen');
        const input = page.locator('[data-screen="swap"] input[inputmode="decimal"]');
        if (!await page.$('[data-screen="swap"] .amt-unit')) await page.locator('[data-screen="swap"] [data-tool="flip"]').click();
        await page.waitForSelector('[data-screen="swap"] .amt-unit');
        await input.fill('0.5');
        await click('Get estimate', '.swap-estimate button');
        await page.waitForSelector('.swap-estimate strong');
        check(!await page.$('dialog[open]'), 'An estimate opened a review');
        await click('Refresh', '.swap-estimate button');
        await page.waitForSelector('.swap-estimate button:disabled');
        await input.fill('0.1');
        await page.waitForSelector('.swap-estimate strong', { hidden: true });
        check(await page.$eval('[data-screen="swap"] + .actions button', (el) => !el.disabled), 'Old estimate still blocks the new draft');
        await click('Review', '[data-screen="swap"] + .actions button');
        await page.waitForSelector('dialog[open] [data-sheet="review"]');
        await wait(850);
        check(await page.$eval('[data-sheet="review"]', (el) => el.textContent.includes('0.1 ETH')), 'Old quote replaced the new swap review');
        await closeSheet();
      }
      check(await canvas() === irisCanvas, `${theme}: ${label} lost the Home background`);
    }
    await click('Settings', '.side-nav button');
    await screen('settings');
    await click('Tokens', '[data-screen="settings"] button');
    await screen('tokens');
    await click('Edit built-in token decimals', '[data-screen="tokens"] summary');
    const editUsdc = async (value) => {
      await click('USDC · Ethereum', '.unit-option');
      if (value === '6') await click('Use default', 'dialog[open] button');
      else await page.locator('dialog[open] input[inputmode=numeric]').fill(value);
      await click('Review change', 'dialog[open] button');
      await page.waitForSelector('[data-sheet="confirm-change"]');
      if (value === '8') {
        check(await page.$eval('[data-sheet="confirm-change"]', (el) => el.textContent.includes('will send 100 USDC')), `${theme}: missing contract decimal example`);
        await shoot('token-decimals');
      } else check(await page.$eval('[data-sheet="confirm-change"]', (el) => el.textContent.includes('default of 6') && !el.textContent.includes('will send')), 'Reset warning used the custom units');
      await click('Save change', '[data-sheet="confirm-change"] button');
      await page.waitForSelector('dialog[open]', { hidden: true });
      check(await page.$$eval('.unit-option', (rows, next) => rows.some((el) => el.textContent.includes('USDC · Ethereum') && el.textContent.includes(next + ' decimals')), value), `${theme}: contract decimal change did not save`);
    };
    await editUsdc('8');
    await editUsdc('6');
    await click('Networks', '.side-nav button');
    await screen('networks');
    check(await canvas() === irisCanvas, `${theme}: Networks lost the Settings background`);
    check(await visible('.layer:not([hidden]):not(.base)') && await page.$eval('.side-nav [aria-current="page"]', (el) => el.textContent.includes('Networks')), `${theme}: Networks is not selected`);
    check(await page.$eval('.layer:not([hidden])', (el) => getComputedStyle(el).animationName === 'none'), `${theme}: reduced motion still slides the page`);
    check(await page.evaluate(() => window.catalogRequests === 0), `${theme}: network catalog requested before browsing`);
    await page.$$eval('.net-group img', (icons) => Promise.all(icons.map((icon) => icon.decode())));
    check(!await page.$('.net-page > p[role="status"]'), 'Untouched testnets should be quiet');
    await shoot('networks');
    // A new testnet will be hidden, but it has never been a mainnet.
    await click('Add a network', '.net-page button');
    await screen('add-network');
    for (const [name, value] of Object.entries({ name: 'Local', chainId: '31337', rpcUrl: 'http://127.0.0.1:8545', symbol: 'ETH' })) {
      await page.locator(`[data-screen="add-network"] input[name="${name}"]`).fill(value);
    }
    await click('More settings', '[data-screen="add-network"] summary');
    await page.locator('[role="switch"][aria-label="Test network"]').click();
    await click('Add the network');
    await page.waitForSelector('[data-sheet="confirm-change"]');
    check(await page.$eval('[data-sheet="confirm-change"]', (el) =>
      el.textContent.includes('will be hidden') && !el.textContent.includes('Mainnet → Testnet')), 'New testnet reported as a network type change');
    await click('Cancel', '[data-sheet="confirm-change"] button');
    await page.waitForSelector('dialog[open]', { hidden: true });
    await click('Networks', '.side-nav button');
    await screen('networks');
    const toggleTestnets = () => page.locator('[role="switch"][aria-label="Show testnets"]').click();
    await toggleTestnets();
    for (const [name, direction] of [['Sepolia', 'Testnet → Mainnet'], ['Ethereum Mainnet', 'Mainnet → Testnet']]) {
      await click(name, '.net-configured button');
      await click('Edit network', 'dialog button');
      await screen('add-network');
      await click('More settings', '[data-screen="add-network"] summary');
      await page.locator('[role="switch"][aria-label="Test network"]').click();
      await click('Save changes');
      await page.waitForSelector('[data-sheet="confirm-change"]');
      check(await page.$eval('[data-sheet="confirm-change"]', (el, value) => el.textContent.includes(value), direction), 'Incorrect network type warning');
      if (name === 'Sepolia') await shoot('network-type');
      await click('Cancel', '[data-sheet="confirm-change"] button');
      await page.waitForSelector('dialog[open]', { hidden: true });
      await click('Networks', '.side-nav button');
      await screen('networks');
    }
    await toggleTestnets();
    await click('Ethereum Mainnet', '.net-configured button');
    await click('Edit network', 'dialog button');
    await screen('add-network');
    await page.locator('[data-screen="add-network"] input[name="name"]').fill('Main account chain');
    await click('Custom RPC', '.seg label');
    await page.locator('[data-screen="add-network"] input[name="rpcUrl"]').fill('https://no-logs.example/v1/mock-test-key');
    await click('Save changes');
    await page.waitForSelector('[data-sheet="confirm-change"]');
    check(await page.$eval('[data-sheet="confirm-change"]', (el) => el.textContent.includes('no-logs.example') && !el.textContent.includes('mock-test-key')), 'Scan warning should show only the host');
    await shoot('network-scan-failed');
    await click('Save changes', '[data-sheet="confirm-change"] button');
    await screen('networks');
    await click('Main account chain', '.net-configured button');
    await click('Edit network', 'dialog button');
    await screen('add-network');
    await click('Custom RPC', '.seg label');
    await page.locator('[data-screen="add-network"] input[name="rpcUrl"]').fill('https://mine.example.com/v1/mock-test-key');
    await click('Save changes');
    await screen('networks');
    await click('Main account chain', '.net-configured button');
    check(await page.$eval('[data-sheet="network"]', (el) => el.textContent.includes('mine.example.com')), `${theme}: default RPC not changed`);
    await click('Edit network', 'dialog button');
    await screen('add-network');
    check(!(await page.content()).includes('mock-test-key'), `${theme}: private RPC visible when editing`);
    await shoot('network-edit');
    await page.locator('[data-screen="add-network"] input[name="decimals"]').fill('19');
    await click('Save changes');
    await page.waitForSelector('[data-sheet="confirm-change"]');
    check(await page.$eval('[data-sheet="confirm-change"]', (el) => el.textContent.includes('will send 10 ETH')), `${theme}: missing native decimal example`);
    await shoot('network-decimals');
    await click('Save changes', '[data-sheet="confirm-change"] button');
    await screen('networks');
    await click('Main account chain', '.net-configured button');
    check(await page.$eval('[data-sheet="network"]', (el) => el.textContent.includes('Decimals19')), `${theme}: decimals did not persist`);
    await click('Reset to defaults', 'dialog button');
    await click('Reset', '[data-sheet="confirm-change"] button');
    await page.waitForSelector('dialog[open]', { hidden: true });
    await click('Ethereum Mainnet', '.net-configured button');
    check(await page.$eval('[data-sheet="network"]', (el) => el.textContent.includes('Decimals18')), `${theme}: reset did not restore decimals`);
    await click('Remove the network', 'dialog button');
    await click('Cancel', '[data-sheet="confirm-change"] button');
    await click('Remove the network', 'dialog button');
    await click('Remove', '[data-sheet="confirm-change"] button');
    await page.waitForSelector('.net-restore button');
    await page.waitForSelector('dialog[open]', { hidden: true });
    check(await page.$$eval('.net-configured button', (items) => items.length === 3), `${theme}: default was not removed`);
    await click('Ethereum Mainnet', '.net-restore button');
    await page.waitForFunction(() => !document.querySelector('.net-restore'));
    check(await page.$eval('.net-configured', (el) => el.textContent.includes('Ethereum Mainnet') && !el.textContent.includes('mine.example.com')), `${theme}: default not restored`);
    // The built-in network whose directory entry has several providers: the directory offers it once it is removed.
    await click('BNB Smart Chain', '.net-configured button');
    await click('Remove the network', 'dialog button');
    await click('Remove', '[data-sheet="confirm-change"] button');
    await page.waitForSelector('.net-restore button');
    await page.waitForSelector('dialog[open]', { hidden: true });
    await click('Browse Chainlist', '.net-action');
    await page.waitForSelector('.net-results[data-status="failed"] .row');
    check(await page.$eval('.net-results', (el) => el.textContent.includes('Base') && !el.textContent.includes('Sepolia')), `${theme}: missing built-in results or disabled testnets visible`);
    await shoot('networks-offline');
    await click('Retry', '.net-results button');
    // A quick pick should receive the pending result without losing a selection.
    await click('BNB Smart Chain', '.net-results .row');
    await screen('add-network');
    const rpc = '.net-provider select';
    check(await page.$$eval(rpc + ' option', (items) => items.length > 2), `${theme}: only one bundled BNB provider`);
    await page.select(rpc, 'https://bsc-dataseed.bnbchain.org/');
    await page.evaluate(() => window.finishCatalog());
    await page.waitForSelector('option[value="https://live.example.com/"]');
    check(await page.$eval(rpc, (el) => el.value === 'https://bsc-dataseed.bnbchain.org/'), `${theme}: update changed provider`);
    await page.click('[aria-label="Refresh RPC providers"]');
    await page.waitForFunction(() => document.querySelector('.net-provider [role="status"]')?.textContent.includes('failed'));
    check(!!await page.$('option[value="https://live.example.com/"]'), `${theme}: failed refresh dropped providers`);
    await click('Custom RPC', '.seg label');
    const custom = '[data-screen="add-network"] input[name="rpcUrl"]';
    check(await page.$eval('[data-screen="add-network"] button[type=submit]', (el) => el.disabled), `${theme}: custom mode kept public RPC`);
    await page.type(custom, 'https://private.example.com/v1/mock-test-key');
    await click('Public RPC', '.seg label');
    check(!await page.$(custom) && !(await page.content()).includes('mock-test-key'), `${theme}: custom URL visible in public list`);
    await click('Custom RPC', '.seg label');
    await click('Add the network');
    await screen('networks');
    check(await page.$eval('.net-configured', (el) => el.textContent.includes('private.example.com')), `${theme}: custom RPC not used`);
    check(!JSON.stringify(await page.evaluate(() => ({ ...localStorage }))).includes('mock-test-key'), `${theme}: key in local storage`);
    await click('BNB Smart Chain', '.net-group .row-btn');
    await click('Remove the network', 'dialog button');
    await click('Remove', '[data-sheet="confirm-change"] button');
    await page.waitForFunction(() => document.querySelectorAll('.net-configured .row-btn').length === 3);
    await click('Browse Chainlist', '.net-action');
    await page.waitForSelector('.net-results[data-status="ready"] .row');
    check(await page.$$eval('.net-results .row', (rows) => rows.length === 2), `${theme}: duplicate or hidden testnet in directory`);
    await page.type('.net-search input', '8453');
    await page.click('[aria-label="Refresh Chainlist"]');
    await page.waitForSelector('.net-results[data-status="failed"] .row');
    check(await page.$eval('.net-search input', (el) => el.value === '8453'), `${theme}: refresh lost search`);
    await click('Base', '.net-results .row');
    await screen('add-network');
    check(await page.$eval('[data-screen="add-network"] button[type=submit]', (el) => el.disabled), `${theme}: directory chose an RPC without confirmation`);
    await page.select('.net-provider select', 'https://other.example.com/');
    await click('Add the network');
    await page.waitForSelector('[data-screen="add-network"] [data-problem]');
    await page.select('.net-provider select', 'https://base.example.com/');
    await click('Add the network');
    await screen('networks');
    await click('Base', '.net-group .row-btn');
    await click('Edit network', 'dialog button');
    await screen('add-network');
    await click('More settings', '[data-screen="add-network"] summary');
    await page.click('[role="switch"][aria-label="Test network"]');
    await click('Save changes');
    await click('Save changes', '[data-sheet="confirm-change"] button');
    await screen('networks');
    check(!await page.$eval('.net-configured', (el) => el.textContent.includes('Base')), `${theme}: hidden testnet still shown`);
    await click('Show testnets', '.net-page .link');
    await click('Base', '.net-group .row-btn');
    await click('Remove the network', 'dialog button');
    await click('Remove', '[data-sheet="confirm-change"] button');
    await page.waitForSelector('dialog[open]', { hidden: true });
    await page.click('[role="switch"][aria-label="Show testnets"]');
    await page.waitForFunction(() => document.querySelectorAll('.net-configured .row-btn').length === 3);
    check(await page.evaluate(() => window.catalogRequests === 8), `${theme}: search should be local`);
    await click('Home', '.side-nav button');
    await screen('home');
    await page.mouse.move(1, 1);
    await page.setViewport({ width: 768, height: 900, hasTouch: true });
    await page.waitForSelector('.dock', { visible: true });
    await landscape(180);
    check(await visible('.endy'), `${theme}: tablet lost Endy`);
    await shoot('tablet');

    // A narrow window: the phone's layout.
    await page.setViewport({ width: 440, height: 956, hasTouch: true });
    await landscape(180);
    await shoot('home-440');
    await page.setViewport({ width: 390, height: 844, hasTouch: true });
    await wait(400);
    check(!(await visible('.side')) && (await visible('.dock')), `${theme}: a narrow window has the sidebar, or no dock`);
    check(await page.$eval('.bar-top .sigil', (el) => el.innerHTML) === chosen, `${theme}: narrow Home lost the chosen palette`);
    await shoot('narrow-home');
    await page.click('.endy');
    await reaction('wave');
    const moves = await page.$eval('.endy', (el) => el.getAnimations({ subtree: true }).some((a) =>
      a.effect.getKeyframes().some((frame) => 'transform' in frame || 'translate' in frame || 'rotate' in frame)));
    check(!moves, `${theme}: Endy moves with reduced motion`);
    await settled();
    await page.click('.dock [aria-label="Settings"]');
    await screen('settings');
    check(await canvas() === irisCanvas, `${theme}: narrow Settings lost the palette`);
    await shoot('narrow');
    await page.setViewport({ width: 1440, height: 900, hasTouch: true });
    await landscape(360);
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }, { name: 'prefers-reduced-motion', value: 'no-preference' }]);
    await page.click('.bar-top [aria-label="Lock the wallet"]');
    await screen('unlock');
    await wait(300);
    check(await primaryColour('.unlock') === chosenColour, `${theme}: Unlock lost the chosen Home palette`);
    check(await page.evaluate(() => {
      const art = document.querySelector('.lock-landscape');
      const card = document.querySelector('.unlock-card').getBoundingClientRect();
      return art.offsetWidth === innerWidth && art.offsetHeight === innerHeight && getComputedStyle(art).backgroundImage !== 'none'
        && Math.abs(card.left + card.width / 2 - innerWidth / 2) < 1 && card.top > 0 && card.bottom < innerHeight;
    }), `${theme}: the unlock card or its full-window landscape is misplaced`);
    await shoot('unlock');
    await page.click('.valley-endy');
    await reaction('peek');
    await settled();
    check(await visible('.unlock') && await page.$eval('.endy-lid', (el) => getComputedStyle(el).opacity === '1'), `${theme}: Endy did not fall asleep again`);
    // Reopen with Automatic and the wallet still locked. Only the palette name is needed.
    await page.evaluate(() => localStorage.removeItem('ender.homePalette'));
    await page.reload();
    await screen('unlock');
    check(await primaryColour('.unlock') === automaticColour, `${theme}: Automatic changed colour after reload`);
    if (theme === 'dark') check(await page.$eval('body', (el) => getComputedStyle(el).backgroundColor) === 'rgb(8, 9, 10)', 'Darkness was lost after reload');
    await page.setViewport({ width: 320, height: 480, hasTouch: true });
    await wait(350);
    check(await page.$eval('.unlock-card', (card) => card.scrollWidth <= card.clientWidth), `${theme}: a control overflows the narrow unlock card`);
    await shoot('unlock-narrow');
    await context.close();
  }

  // A wallet with a passkey only (the mock asks for none): home reminds the user of the phrase until it is saved.
  if (parts.includes('passkey')) {
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    page.on('pageerror', (e) => errors.push(`passkey page error: ${e.message}`));
    await page.setViewport({ width: 390, height: 844 });
    await page.goto(`http://localhost:${server.port}/`);
    const screen = (name) => page.waitForSelector(`[data-screen="${name}"]`, { visible: true, timeout: 20_000 });
    const click = async (label, within = 'body') => {
      const found = await page.waitForFunction((label, within) => [...document.querySelectorAll(`${within} button`)].find((el) =>
        el.textContent.trim().includes(label) && !el.disabled && !el.closest('[inert]') && el.checkVisibility()
        && !document.getAnimations().some((a) => a.playState === 'running' && Number.isFinite(a.effect?.getComputedTiming().endTime))) ?? false, { timeout: 20_000 }, label, within);
      await found.asElement().click();
    };
    const reminder = () => page.$('[data-next-card="phrase"]').then(Boolean);
    const relock = async () => {
      await page.click('.bar-top [aria-label="Lock the wallet"]');
      await screen('unlock');
      await click('Unlock with your passkey');
      await screen('home');
    };
    await screen('welcome');
    await click('Create a wallet');
    await screen('choose');
    await click('Passkey');
    await screen('ready');
    await click('Look around first');
    await screen('home');
    check(await reminder(), 'a passkey wallet with funds has no reminder of its phrase');
    await wait(1200);
    await page.screenshot({ path: join(shots, 'save-phrase.png') });
    await click('Later', '[data-next-card="phrase"]');
    check(!(await reminder()), '"Later" does not hide the reminder');
    await relock();
    check(await reminder(), 'the reminder does not come back after an unlock');
    await click('Show the words', '[data-next-card="phrase"]');
    await screen('security');
    await click('Show the phrase', 'dialog[open]');
    await page.waitForSelector('dialog[open] [data-phrase="shown"]', { timeout: 20_000 });
    await click('I wrote them down', 'dialog[open]');
    await page.waitForFunction(() => !document.querySelector('dialog[open]'), { timeout: 20_000 });
    await page.click('[aria-label="Back"]');
    await screen('home');
    check(!(await reminder()), 'the reminder stays after the phrase is saved');
    await relock();
    check(!(await reminder()), 'the reminder comes back after the phrase is saved');

    // The sample wallet emptied, as a new one: what to do first, and an address that an exchange can pay.
    const cards = () => page.$$eval('[data-next-card], .get-started', (els) => els.map((el) => el.dataset.nextCard ?? 'start'));
    const change = async (patch) => {
      await page.evaluate((patch) => {
        const key = Object.keys(localStorage).find((k) => k.startsWith('ender.mock.'));
        localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key)), ...patch, status: 'locked' }));
      }, patch);
      await page.reload();
      await screen('unlock');
      await click('Unlock with your passkey');
      await screen('home');
      await wait(1200);
    };
    await change({ holdings: [], activity: [], pending: [], blocked: [], nfts: [] });
    check((await cards()).join() === 'start', `an empty wallet shows ${await cards()}, not what to do first`);
    await page.screenshot({ path: join(shots, 'get-started.png') });
    // With a network that did not answer, the wallet cannot say that it is empty.
    await change({ unread: [{ network: 'ethereum', error: 'No answer.', mixnet: false }] });
    check((await cards()).length === 0, `with a network that did not answer, home shows ${await cards()}`);
    await change({ unread: [] });
    await click('Add funds', '.acts');
    await screen('add-funds');
    await wait(400);
    await page.screenshot({ path: join(shots, 'add-funds.png') });
    await click('An exchange or another wallet');
    await page.waitForSelector('code[data-address="public"]', { visible: true, timeout: 20_000 });
    check(await page.$eval('[data-screen="receive"]', (el) => /Ethereum.+ or .+: the address is the same/.test(el.textContent)), 'Receive does not name the networks for an exchange');
    await wait(400);
    await page.screenshot({ path: join(shots, 'receive-public.png') });
    // The first deposit: public, and the wallet offers to make it private until the user says no.
    const owner = await page.$eval('code[data-address="public"]', (el) => el.textContent.trim());
    await change({ holdings: [{ network: 'ethereum', token: null, owner, amount: '0.05' }] });
    check((await cards()).join() === 'private', `the first deposit shows ${await cards()}`);
    await page.screenshot({ path: join(shots, 'first-deposit.png') });
    await click('Make it private', '[data-next-card]');
    await screen('move');
    check(await page.$eval('[data-screen="move"]', (el) => el.textContent.includes('0.05') && el.textContent.includes('Private balance')), 'the move does not start with the deposit');
    // The deposit goes while the form is open, and another token and the same one on another network are left: nothing takes its place.
    const live = (holdings) => page.evaluate((holdings) => {
      const key = Object.keys(localStorage).find((k) => k.startsWith('ender.mock.'));
      localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key)), holdings }));
      dispatchEvent(new StorageEvent('storage', { key }));
    }, holdings);
    const deposit = { network: 'ethereum', token: null, owner, amount: '0.05' };
    await live([{ ...deposit, network: 'arbitrum', amount: '7' }]);
    await page.waitForSelector('[data-screen="move"] [data-gone]', { visible: true, timeout: 5_000 }).catch(() => errors.push('the move does not say that the deposit is gone'));
    check(await page.$eval('[data-screen="move"]', (el) => !el.querySelector('[data-pick="asset"], .actions button[type="submit"]')), 'another token took the place of the deposit');
    await wait(400);
    await page.screenshot({ path: join(shots, 'deposit-gone.png') });
    await live([]);
    await wait(200);
    check(await page.$('[data-screen="move"] [data-gone]').then(Boolean), 'the move from an address with nothing goes to another address');
    await live([deposit]);
    await page.waitForFunction(() => !document.querySelector('[data-gone]'), { timeout: 5_000 }).catch(() => errors.push('the deposit does not come back to the move'));
    await page.click('[aria-label="Back"]');
    await screen('home');
    // The answer of another page (the extension's panel and its tab): home follows it at once.
    const answer = (value) => page.evaluate((value) => {
      if (value) localStorage.setItem('ender.keepPublic', value);
      else localStorage.removeItem('ender.keepPublic');
      dispatchEvent(new StorageEvent('storage', { key: 'ender.keepPublic' }));
    }, value);
    await answer('1');
    await wait(100);
    check((await cards()).length === 0, '"Keep it public" of another page does not reach home');
    await answer(null);
    await wait(100);
    check((await cards()).join() === 'private', 'the offer does not come back for a new answer');
    await click('Keep it public', '[data-next-card]');
    await relock();
    check((await cards()).length === 0, 'home asks again about a deposit that the user keeps public');
    await context.close();
  }

  // The browser's Back (Android's button): one step back in the wallet, and out of the page only from the first screen.
  if (parts.includes('back')) {
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    page.on('pageerror', (e) => errors.push(`back: page error: ${e.message}`));
    await page.setViewport({ width: 390, height: 844, hasTouch: true });
    await page.goto(`http://localhost:${server.port}/`);
    const now = () => page.evaluate(() => [...document.querySelectorAll('[data-screen]')].find((el) => el.checkVisibility() && !el.closest('[inert]'))?.dataset.screen ?? null).catch(() => null);
    const at = async (name, what) => {
      await page.waitForFunction((name) => [...document.querySelectorAll('[data-screen]')].find((el) => el.checkVisibility())?.dataset.screen === name, { timeout: 8_000 }, name).catch(() => {});
      await wait(150);
      const [shown, step] = [await now(), await page.evaluate(() => history.state?.step ?? 0)];
      check(shown === name, `back: ${what}: ${shown}, not ${name}`);
      return step;
    };
    const press = () => page.evaluate(() => history.back());
    const click = async (label, within = 'body') => {
      const found = await page.waitForFunction((label, within) => [...document.querySelectorAll(`${within} button`)].find((el) =>
        (el.textContent.trim().includes(label) || el.ariaLabel === label) && !el.disabled && !el.closest('[inert]') && el.checkVisibility()
        && !document.getAnimations().some((a) => a.playState === 'running' && Number.isFinite(a.effect?.getComputedTiming().endTime))) ?? false, { timeout: 20_000 }, label, within);
      await found.asElement().click();
    };
    await at('welcome', 'the start');
    await click('Create a wallet');
    await at('choose', 'the ways to make a wallet');
    await press();
    await at('welcome', 'Back from the ways to make a wallet');
    await click('Create a wallet');
    await click('Recovery phrase');
    check((await at('phrase', 'the phrase')) === 2, 'back: the phrase is not 2 steps from the first page');
    await press();
    await at('choose', 'Back from the phrase');
    // The page's own button takes its step out of the history too.
    await click('Back');
    check((await at('welcome', "the page's own Back")) === 0, "back: the page's own Back leaves a step in the history");
    await click('Create a wallet');
    await click('Passkey');
    await at('ready', 'a new wallet');
    await press();
    check((await at('home', 'Back from the last page of the setup')) === 0, 'back: a step of the setup stays in the history of the wallet');
    await click('Receive', '.acts');
    await at('receive', 'Receive');
    await press();
    await at('home', 'Back from Receive');
    await click('Settings', '.dock');
    await at('settings', 'the settings');
    await click('Networks');
    check((await at('networks', 'the networks')) === 2, 'back: the networks are not 2 steps from home');
    await press();
    await at('settings', 'Back from the networks');
    await press();
    await at('home', 'Back from the settings');
    // An open sheet is the top step, and the screen below it stays.
    await click('Swap', '.acts');
    await at('swap', 'Swap');
    await wait(400);
    await page.click('[data-screen="swap"] [data-pick="source"]');
    if (await page.waitForSelector('dialog[open]', { timeout: 3_000 }).catch(() => null)) {
      await press();
      await wait(500);
      check(!(await page.$('dialog[open]')), 'back: a sheet stays open');
      check((await at('swap', 'Back from a sheet')) === 1, 'back: the sheet took the step of its screen');
    } else errors.push('back: no sheet to check');
    await press();
    await at('home', 'Back from Swap');
    // A sheet above the first screen: Back closes it and stays on the page. Its own button takes its step out too.
    const sheet = async (label) => {
      await click(label);
      await page.waitForSelector('dialog[open]', { timeout: 3_000 }).catch(() => errors.push('back: no sheet above home'));
      await wait(150);
      check((await page.evaluate(() => history.state?.step)) === 1, 'back: a sheet above home is not a step');
    };
    await sheet('Ether');
    await press();
    await wait(500);
    check(!(await page.$('dialog[open]')), 'back: a sheet above home stays open');
    check((await at('home', 'Back from a sheet above home')) === 0, 'back: a sheet above home leaves a step');
    await sheet('Ether');
    await click('Close', 'dialog[open]');
    await wait(500);
    check((await at('home', "a sheet's own way out")) === 0, "back: a sheet's own way out leaves a step");
    // A close by the browser alone, with no question to the page: the sheet is over, and opens again later.
    await sheet('Ether');
    await page.evaluate(() => document.querySelector('dialog[open]').close());
    await wait(300);
    check((await at('home', "the browser's own close")) === 0, "back: the browser's own close of a sheet leaves a step");
    check(!(await page.$('dialog .sheet-body')), "back: the browser's own close keeps the content of a sheet");
    // From a sheet to a screen: one step in all.
    // The row is a group of tokens. Its sheet stays below the token's, and both go.
    await sheet('Ether');
    await click('Wrapped Ether', 'dialog[open]');
    await page.waitForSelector('dialog[open] [data-sheet="token"]', { visible: true });
    await wait(400);
    check((await page.evaluate(() => history.state?.step)) === 2, "back: a token's sheet above a group's is not a step");
    await press();
    await wait(500);
    check(!!(await page.$('dialog[open] [data-sheet="group"]')) && !(await page.$('dialog[open] [data-sheet="token"]')), "back: a token's sheet does not go back to its group");
    await click('Wrapped Ether', 'dialog[open]');
    await wait(500);
    await click('Send', 'dialog[open]');
    check((await at('send', 'Send from a sheet')) === 1, 'back: a sheet that opened a screen leaves its step');
    await press();
    await at('home', 'Back from Send');
    // The search closes, and it does not keep its text.
    await click('Search');
    await page.waitForSelector('.search-open input[role="combobox"]', { visible: true });
    await wait(400);
    await page.keyboard.type('usdc');
    await press();
    await page.waitForFunction(() => !document.querySelector('.search-open'), { timeout: 3_000 }).catch(() => errors.push('back: the search stays open'));
    await click('Search');
    await wait(400);
    check((await page.$eval('.search-open input[role="combobox"]', (el) => el.value)) === '', 'back: the search keeps its text');
    await press();
    await wait(400);
    // Back two times at once, from two steps: both count.
    await click('Settings', '.dock');
    await click('Networks');
    await at('networks', 'the networks again');
    await page.evaluate(() => { history.back(); history.back(); });
    check((await at('home', 'Back two times')) === 0, 'back: two Backs at once do not agree with the history');
    // The browser closes a confirmation that saves: it refuses, so it shows again until the save is done.
    await click('Settings', '.dock');
    await click('Tokens', '[data-screen="settings"]');
    await at('tokens', 'the tokens');
    await page.click('[data-screen="tokens"] summary');
    await click('USDC · Ethereum');
    await page.locator('dialog[open] input[inputmode=numeric]').fill('8');
    await click('Review change', 'dialog[open]');
    await page.waitForSelector('dialog[open] [data-sheet="confirm-change"]');
    await wait(400);
    const again = await page.evaluate(async () => {
      const dialog = document.querySelector('dialog[open]');
      [...dialog.querySelectorAll('button')].find((el) => el.textContent.includes('Save change')).click();
      await new Promise((done) => setTimeout(done, 50));
      dialog.close();
      await new Promise((done) => setTimeout(done, 100));
      return dialog.isConnected && dialog.open;
    });
    check(again, 'back: a confirmation that saves is gone from view');
    await page.waitForSelector('dialog[open]', { hidden: true, timeout: 5_000 }).catch(() => errors.push('back: the confirmation stays after the save'));
    check((await at('tokens', 'after the save')) === 2, 'back: the confirmation leaves a step');
    await press();
    await press();
    await at('home', 'Back from the tokens');
    await click('Swap', '.acts');
    await at('swap', 'Swap again');
    // A lock starts at the first step again, and so does a reload.
    await page.reload();
    check((await at('home', 'a reload')) === 0, 'back: a reload keeps the steps');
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
