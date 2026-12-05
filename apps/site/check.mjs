// A check of the built homepage in Chromium: the page at a desktop and a phone width, in a large and
// in a short window, in the dark and the light theme. It fails on a page error, on a page that is
// wider than its window, on a picture or a font that did not load, on text that the first show left
// hidden, and on a first screen (`data-fold`) that does not fill its window. It also saves pictures
// of the page to dist/shots/ (with STRIP=1, the whole page in parts).
//   cd apps/site && CHROME=<a Chromium or Chrome for Testing binary> bun run check
// It reads the built files from this computer's disk. `check-routes.mjs` is the check of the Worker.
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import puppeteer from 'puppeteer-core';

const here = import.meta.dir;
if (!process.env.CHROME) throw new Error('Set CHROME to a Chromium binary.');
// The name of the built files in dist/, and the first word of each check's line.
const name = 'page';
const shots = join(here, 'dist', 'shots');
mkdirSync(shots, { recursive: true });

const browser = await puppeteer.launch({ executablePath: process.env.CHROME, headless: true });
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const checks = [];
const check = (name, ok, got) => checks.push(`${ok ? 'pass' : 'FAIL'}  ${name}${ok ? '' : `  got: ${JSON.stringify(got)}`}`);

const file = join(here, 'dist', `${name}.html`);
if (!existsSync(file)) throw new Error(`No ${file}. Run "bun run build" first.`);
for (const [width, height] of [[1280, 800], [390, 844], [2560, 1300], [1366, 650]]) {
  for (const theme of ['dark', 'light']) {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }]);
    await page.setViewport({ width, height, deviceScaleFactor: 1 });
    await page.goto(pathToFileURL(file).href);
    await wait(2600);
    const tag = `${name} ${width} ${theme}`;
    await page.screenshot({ path: join(shots, `${name}-${width}-${theme}-first.jpg`), type: 'jpeg', quality: 78 });
    // A first screen fills its window at each size, and the eye's 32 pixels are whole ones.
    const fold = await page.evaluate(() => {
      const el = document.querySelector('[data-fold]');
      return el && { height: Math.round(el.getBoundingClientRect().height), window: innerHeight, eye: el.querySelector('svg.eye').getBoundingClientRect().width };
    });
    if (fold) check(`${tag}: the first screen fills the window, and the eye's pixels are whole`, fold.height === fold.window && fold.eye % 32 === 0, fold);
    // A scroll through the page, as a visitor does it: the parts come in, and the scroll moves what it moves.
    const total = await page.evaluate(() => document.documentElement.scrollHeight);
    let part = 0;
    for (let y = 0; y < total; y += Math.round(height * 0.5)) {
      await page.evaluate((y) => scrollTo(0, y), y);
      await wait(260);
      if (process.env.STRIP && (y / Math.round(height * 0.5)) % 2 === 1) await page.screenshot({ path: join(shots, `${name}-${width}-${theme}-${String(part++).padStart(2, '0')}.jpg`), type: 'jpeg', quality: 70 });
    }
    await wait(700);
    const state = await page.evaluate(() => {
      const el = document.querySelector('.page');
      const hidden = [...el.querySelectorAll('h1,h2,h3,p,li,a.btn,figure,img')].filter((e) => e.offsetParent && !e.closest('[aria-hidden="true"],.mq,[data-layers]') && Number(getComputedStyle(e).opacity) < 0.9 && !e.matches('.a-say-text *, .a-say-note, .w, .cv-say *')).map((e) => `${e.tagName} ${e.className} ${e.textContent.trim().slice(0, 40)}`);
      return {
        theme: el.dataset.theme,
        background: getComputedStyle(el).backgroundColor,
        wide: document.documentElement.scrollWidth - innerWidth,
        broken: [...el.querySelectorAll('img')].filter((i) => !i.complete || !i.naturalWidth).length,
        pictures: el.querySelectorAll('img').length,
        // A font that the page does not use is not loaded: that is no fault.
        fonts: [...document.fonts].filter((f) => f.status === 'error').map((f) => f.family).concat(document.fonts.check('600 16px Geist') ? [] : ['Geist']),
        eyes: [...el.querySelectorAll('svg.eye')].filter((s) => !s.querySelector('rect')).length,
        hidden,
      };
    });
    check(`${tag}: the page has the system's theme`, state.theme === theme && state.background === (theme === 'dark' ? 'rgb(5, 6, 5)' : 'rgb(236, 233, 224)'), state);
    check(`${tag}: no wider than its window`, state.wide <= 0, state.wide);
    // A bar that floats (page A) keeps its space above it after a scroll: it does not touch the window's top.
    const bar = await page.evaluate(() => document.querySelector('.nav-in')?.getBoundingClientRect().top);
    if (bar !== undefined) check(`${tag}: the bar stays 14 px below the window's top after a scroll`, bar === 14, bar);
    check(`${tag}: every picture, font and eye is there`, state.broken === 0 && state.fonts.length === 0 && state.eyes === 0, state);
    check(`${tag}: nothing stays hidden after a scroll to the end`, state.hidden.length === 0, state.hidden.slice(0, 6));
    // The eye in the bar is there on every page; a click on the theme button changes the theme.
    await page.evaluate(() => scrollTo(0, 0));
    await page.click('[data-theme-toggle]');
    await wait(400);
    const other = await page.evaluate(() => document.querySelector('.page').dataset.theme);
    check(`${tag}: the theme button changes the theme`, other !== theme, other);
    check(`${tag}: no page error`, errors.length === 0, errors);
    await page.close();
  }
}
// A first screen fills the window at many sizes, not only at the four above: no part of it goes below
// the window, and the headline is not wider than the page. A window under 600 px high is too short
// for that: there the first screen is taller than the window, and the visitor scrolls. A desktop window also
// keeps space around the parts: at least 7 % of its height between the bar and the eye, and between
// the button and the chevron.
{
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
  await page.goto(pathToFileURL(file).href);
  await wait(2200);
  if (await page.$('[data-fold]')) {
    const bad = [];
    for (const width of [360, 430, 700, 820, 1024, 1153, 1280, 1440, 1536, 1920, 2560, 3440]) {
      for (const height of [560, 600, 650, 699, 720, 740, 760, 771, 800, 844, 900, 1080, 1250, 1440]) {
        await page.setViewport({ width, height, deviceScaleFactor: 1 });
        // The page gives its first screen the new height when it gets the news of the new size. A fixed
        // time is too short on a busy computer, so the check waits for that.
        await page.waitForFunction((height) => document.querySelector('.page').style.getPropertyValue('--vh') === `${height}px`, {}, height);
        await wait(40);
        const got = await page.evaluate(() => {
          const el = document.querySelector('[data-fold]');
          const eye = el.querySelector('svg.eye').getBoundingClientRect();
          return { fold: Math.round(el.getBoundingClientRect().height), wide: document.documentElement.scrollWidth - innerWidth, eye: eye.width,
            above: Math.round(eye.top - document.querySelector('.nav-in').getBoundingClientRect().bottom), below: Math.round(el.querySelector('.a-down').getBoundingClientRect().top - el.querySelector('.cta').getBoundingClientRect().bottom) };
        });
        if ((height < 600 ? got.fold < height : got.fold !== height) || got.wide > 0 || got.eye % 32 || (width >= 700 && height >= 650 && Math.min(got.above, got.below) < height * 0.07)) bad.push({ width, height, ...got });
      }
    }
    check(`${name}: the first screen fills the window at each of 168 sizes, with space around its parts`, bad.length === 0, bad.slice(0, 12));
  }
  // A line of screens moves by one set, then it starts again. Its end does not show when the line is
  // wider than the page by one set or more, at a narrow and at a very wide window.
  if (await page.$('.mq')) {
    const short = [];
    for (const width of [390, 1280, 1920, 2560, 3840, 7680]) {
      await page.setViewport({ width, height: 900, deviceScaleFactor: 1 });
      await wait(150);
      const lines = await page.evaluate(() => [...document.querySelectorAll('.mq')].map((line) => ({ place: document.querySelector('.page').clientWidth, line: line.offsetWidth, set: parseFloat(line.style.getPropertyValue('--set')) })));
      if (lines.some((l) => !(l.line - l.set >= l.place))) short.push({ width, lines });
    }
    check(`${name}: a line of screens has no end at each of 6 widths`, short.length === 0, short.slice(0, 3));
  }
  await page.close();
}
// The second form: the page in its frame, with its own scroll.
const page = await browser.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.setViewport({ width: 728, height: 900, deviceScaleFactor: 1 });
await page.goto(pathToFileURL(join(here, 'dist', `${name}-embed.html`)).href);
await wait(2200);
const frame = await page.evaluate(() => {
  const vp = document.querySelector('.vp');
  return { width: vp.offsetWidth, shown: Math.round(vp.getBoundingClientRect().width), scrolls: vp.scrollHeight > vp.clientHeight, wide: document.documentElement.scrollWidth - innerWidth };
});
check(`${name} in its frame: the desktop width, made to fit, with its own scroll`, frame.width === 1200 && frame.shown <= 728 && frame.scrolls && frame.wide <= 0, frame);
await page.screenshot({ path: join(shots, `${name}-embed.jpg`), type: 'jpeg', quality: 78 });
await page.click('button[data-mode="phone"]');
await wait(600);
const phone = await page.evaluate(() => document.querySelector('.vp').offsetWidth);
check(`${name} in its frame: the phone width`, phone === 390 && errors.length === 0, { phone, errors });
await page.close();
console.log(checks.join('\n'));
await browser.close();
if (checks.some((line) => line.startsWith('FAIL'))) process.exit(1);
