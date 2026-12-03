// A check of the built mock-up in Chromium, with real key presses and clicks: the search, its
// results, the token's sheet, the network filter, a payment from its form to its result, and the
// two themes. It fails on a page error.
//   bun docs/research/home-mockup/build.mjs
//   CHROME=<a Chromium or Chrome for Testing binary> bun docs/research/home-mockup/check.mjs
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const here = import.meta.dir;
// puppeteer-core is the extension's: its smoke check uses it too.
const require = createRequire(join(here, '..', '..', '..', 'apps', 'extension', 'package.json'));
const puppeteer = (await import(pathToFileURL(require.resolve('puppeteer-core')).href)).default;
if (!process.env.CHROME) throw new Error('Set CHROME to a Chromium binary.');

const browser = await puppeteer.launch({ executablePath: process.env.CHROME, headless: true });
const page = await browser.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
/** What the B screen `id` shows now. */
const state = (id = '#B') =>
  page.evaluate((id) => {
    const b = document.querySelector(id);
    return {
      search: b.classList.contains('search-open'),
      sheet: b.classList.contains('sheet-open') ? b.querySelector('.sheet').getAttribute('aria-label') : null,
      view: b.querySelector('.view.on').dataset.view,
      net: b.querySelector('.netbtn').textContent.trim(),
      focus: document.activeElement.className,
      results: [...b.querySelectorAll('.s-res')].map((r) => (r.getAttribute('aria-selected') === 'true' ? '>' : ' ') + r.querySelector('.rt').textContent),
      total: b.querySelector('.hero').textContent,
      background: getComputedStyle(b).backgroundColor,
    };
  }, id);
const checks = [];
const check = (name, ok, got) => checks.push(`${ok ? 'pass' : 'FAIL'}  ${name}${ok ? '' : `  got: ${JSON.stringify(got)}`}`);

await page.setViewport({ width: 1340, height: 1000, deviceScaleFactor: 1 });
await page.goto(pathToFileURL(join(here, 'dist', 'ender-home.html')).href);
// The first show: the eye opens and the total counts up.
await wait(3400);

let s = await state();
check('the dark screen shows the total', s.total === '$9,648.78' && s.background === 'rgb(5, 6, 5)', s);
s = await state('#BL');
check('the light screen shows the same total on paper', s.total === '$9,648.78' && s.background === 'rgb(236, 233, 224)', s);

await page.keyboard.press('/');
await wait(700);
s = await state();
check('"/" opens the search and puts the cursor in the field', s.search && s.focus.includes('s-input'), s);

await page.keyboard.type('eth');
await wait(200);
s = await state();
check('typing "eth" lists Ether first, chosen', s.results[0] === '>Ether' && s.results.includes(' Ethereum'), s);

await page.keyboard.press('ArrowUp');
await wait(100);
s = await state();
check('ArrowUp moves to the next result', s.results[1].startsWith('>'), s);
await page.keyboard.press('ArrowDown');
await wait(100);
await page.keyboard.press('Enter');
await wait(900);
s = await state();
check('Enter on Ether closes the search and opens its sheet', !s.search && s.sheet === 'Ether', s);
const parts = await page.evaluate(() => [...document.querySelectorAll('#B .ts .kvrow .usd')].map((e) => e.textContent));
check('the sheet\'s two parts add up to the token\'s value', parts.join(' ') === '$6,282.85 $736.66', parts);

await page.keyboard.press('Escape');
await wait(700);
s = await state();
check('Escape closes the sheet', s.sheet === null, s);

await page.keyboard.down('Control');
await page.keyboard.press('k');
await page.keyboard.up('Control');
await wait(700);
await page.keyboard.type('arbi');
await wait(200);
await page.keyboard.press('Enter');
await wait(900);
s = await state();
check('Ctrl+K, "arbi", Enter sets the network filter', !s.search && s.net === 'Arbitrum', s);

await page.keyboard.press('/');
await wait(600);
await page.keyboard.type('payroll');
await wait(200);
await page.keyboard.press('Enter');
await wait(900);
s = await state();
check('"payroll" + Enter goes to the public addresses', s.view === 'public', s);

await page.keyboard.press('/');
await wait(600);
await page.keyboard.type('0x71c7656ec7ab88b098defb751b7401b5f6d89a3f');
await wait(200);
s = await state();
check('a pasted address offers "Send to"', s.results[0]?.startsWith('>Send to 0x71c765'), s);
await page.keyboard.press('Escape');
await wait(500);

// Text that a user types goes into the page as text, never as elements.
await page.keyboard.press('/');
await wait(600);
await page.keyboard.type('<img src=x onerror=alert(1)>zzz');
await wait(200);
s = await state();
check('text with HTML in it adds no element to the page', !(await page.$('#B .s-results img')) && s.results.length === 0, s);
await page.keyboard.press('Escape');
await wait(500);
s = await state();
check('Escape closes the search', !s.search, s);

// A payment. The receiver comes first. Then the source, and one list for the network and the token.
const form = () =>
  page.evaluate(() => {
    const b = document.querySelector('#B');
    const text = (selector) => b.querySelector(selector)?.textContent.trim() ?? '';
    return {
      open: b.classList.contains('send-open'),
      rest: !b.querySelector('.f-rest').hidden,
      focus: document.activeElement.className,
      off: b.querySelector('[data-review]').disabled,
      source: text('[data-pick="source"] .rt'),
      asset: `${text('[data-pick="asset"] .rt')} · ${text('[data-pick="asset"] .rm')} · ${text('.bal')}`,
      amount: b.querySelector('.f-input').value,
      other: text('[data-switch]'),
      note: text('.f-note'),
      to: text('[data-to-part="chosen"] .rm'),
      fact: text('.f-facts .fact p'),
      fee: text('.f-fee'),
    };
  });
const running = () =>
  page.evaluate(() => ({
    title: document.querySelector('#B .r-title').textContent,
    lead: document.querySelector('#B .r-lead').textContent,
    steps: [...document.querySelectorAll('#B .r-steps li')].map((li) => li.textContent).join('|'),
    colours: [...new Set([...document.querySelectorAll('#B .eye3 rect')].map((r) => r.getAttribute('fill')))].sort().join(' '),
  }));
const phase = (name) => page.waitForFunction((name) => document.querySelector('#B .f-run').dataset.phase === name, { timeout: 20_000 }, name);
const fact = () => page.evaluate(() => document.querySelector('#B .ts .fact p')?.textContent);
/** The rows of the open sheet: "Ether · Ethereum". */
const rows = () => page.evaluate(() => [...document.querySelectorAll('#B .ts .row')].map((row) => [...row.querySelectorAll('.rmain span')].map((span) => span.textContent).join(' · ')));
const selectAll = async () => { await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control'); };
await page.click('#B [data-go="home"]');
await wait(700);
await page.click('#B .b-acts [data-send]');
await wait(800);
let f = await form();
check('Send asks for the receiver first: the rest of the form is not there', !f.rest && f.focus === 'f-to', f);
await page.keyboard.type('not an address');
await wait(200);
check('text that is not an address or a name is refused, and the form stays away', !(await form()).rest && (await page.evaluate(() => document.querySelector('#B .f-hint').textContent)) === 'This is not an address or a name.', await form());
await selectAll();
await page.keyboard.press('Backspace');
await page.click('#B .f-recent .row');
await wait(600);
f = await form();
check('a receiver brings in the rest, and the amount is next', f.rest && f.focus === 'f-input' && f.to === 'A private address · Paid one time', f);
check('the private balance pays, with its largest token', f.source === 'Private balance' && f.asset === 'Ether · Ethereum · 1.2 ETH', f);
await page.keyboard.type('5000');
await wait(200);
f = await form();
check('an amount above what the source has is refused, with the reason', f.off && f.note === 'The private balance has 1.2 ETH on Ethereum.', f);
await selectAll();
await page.keyboard.type('341.25');
await wait(200);
f = await form();
check('dollars and a private address make the review possible', !f.off && f.other === '0.1 ETH', f);
check('the form says what the chain shows, and the fee', f.fact === 'A RAILGUN transaction. Not the sender, the receiver or the amount.' && f.fee === 'Sponsored', f);
await page.click('#B [data-switch]');
await wait(200);
f = await form();
check('the switch shows the same amount in the token', f.amount === '0.1' && f.other === '$341.25', f);
await page.click('#B [data-pick="asset"]');
await wait(700);
let list = await rows();
check('one list holds the network and the token, for what the source has', list.length === 6 && list[0] === 'Ether · Ethereum' && list[1] === 'Ether · Arbitrum', list);
await page.click('#B [data-asset-net="arb"]');
await wait(300);
list = await rows();
check('the network selector narrows the list', list.join(', ') === 'Ether · Arbitrum, USD Coin · Arbitrum, Wrapped Ether · Arbitrum', list);
await page.click('#B [data-set-asset="USDC|arb"]');
await wait(600);
f = await form();
check('a new token clears the amount', f.asset === 'USD Coin · Arbitrum · 544.21 USDC' && f.amount === '', f);
await page.click('#B [data-pick="asset"]');
await wait(600);
await page.click('#B [data-asset-net=""]');
await wait(300);
await page.click('#B [data-set-asset="ETH|eth"]');
await wait(600);
await page.click('#B .f-input');
await page.keyboard.type('0.1');
await page.keyboard.press('Enter');
await wait(800);
check('Enter opens the review, which says what the chain shows', (await fact()) === 'A RAILGUN transaction. Not the sender, the receiver or the amount.', await fact());
await page.click('#B [data-confirm]');
await phase('sending');
let r = await running();
check('the eye is shut when the proof is complete', r.colours === '#0a261e #113f30' && r.title === 'Sending' && r.steps === 'Proof|Network|Confirmed', r);
await phase('done');
await wait(800);
r = await running();
check('the eye opens when the payment is confirmed', r.colours.split(' ').length > 2 && r.title === 'Sent', r);
await page.click('#B .f-run [data-send-close]');
await wait(700);
// From a public address, with a failure.
await page.click('[data-fail="B"]');
await page.click('#B .b-acts [data-send]');
await wait(800);
await page.click('#B .f-recent .row:nth-of-type(2)');
await wait(600);
await page.keyboard.type('50');
await page.click('#B [data-pick="source"]');
await wait(700);
list = await rows();
check('the source list has the private balance first, then each public address', list[0].startsWith('Private balance') && list[1].startsWith('Account 1') && list.length === 5, list);
await page.click('#B [data-set-source="acc1"]');
await wait(700);
f = await form();
check('a new source keeps the token when it has it', f.source === 'Account 1' && f.asset === 'Ether · Ethereum · 0.15 ETH' && f.amount === '50', f);
check('the chain line and the fee change with the source', f.fact === 'Your address, the receiver and the amount.' && f.fee === 'About $0.42', f);
await page.click('#B [data-review]');
await wait(800);
check('the review of a payment from a public address says the same', (await fact()) === 'Your address, the receiver and the amount.', await fact());
await page.click('#B [data-confirm]');
await wait(600);
r = await running();
check('a public payment needs no proof, and the eye stays open', r.steps === 'Network|Confirmed' && r.colours.split(' ').length > 2, r);
await phase('failed');
r = await running();
check('a failure says that nothing left the wallet', r.title === 'It did not go through' && r.lead === 'Nothing left your wallet.', r);
await page.click('#B [data-again]');
await wait(800);
s = await state();
check('"Try again" goes back to the review', s.sheet === 'Check the payment', s);
await page.keyboard.press('Escape');
await wait(600);
await page.click('#B [data-clear]');
await wait(400);
f = await form();
check('without its receiver, the form goes back to the first question', !f.rest && f.focus === 'f-to', f);
await page.keyboard.press('Escape');
await wait(700);
check('Escape closes the form', !(await form()).open, await form());
await page.click('[data-fail="B"]');
// From a token's sheet, the token is chosen already. The receiver is still the first question.
// (The list of home shows Arbitrum only: an earlier check set the network filter.)
await page.click('#B [data-token="WETH"]');
await wait(800);
await page.click('#B [data-send="WETH"]');
await wait(800);
f = await form();
check('Send from a token asks for the receiver first, and keeps the token for the next part', !f.rest && f.source === 'Private balance' && f.asset === 'Wrapped Ether · Arbitrum · 0.12 WETH', f);
await page.keyboard.press('Escape');
await wait(700);
// From the search, the receiver is known: the form opens at its second part.
await page.keyboard.press('/');
await wait(600);
await page.keyboard.type('0x71c7656ec7ab88b098defb751b7401b5f6d89a3f');
await wait(200);
await page.keyboard.press('Enter');
await wait(800);
f = await form();
check('"Send to" from the search opens the form at its second part', f.open && f.rest && f.to === 'A public address · Never paid' && f.focus === 'f-input', f);
await page.keyboard.press('Escape');
await wait(700);

// The eye hides each amount, and the shut eye is the design package's own frame.
await page.click('#B [data-go="home"]');
await wait(700);
await page.click('#B .eyebtn');
await wait(900);
const hidden = await page.evaluate(() => ({
  shown: [...document.querySelectorAll('#B .money, #B .qty')].filter((e) => /\d/.test(e.textContent)).length,
  colours: [...new Set([...document.querySelectorAll('#B .eye rect')].map((r) => r.getAttribute('fill')))].sort(),
}));
check('the shut eye hides each amount, and uses only the two lid colours', hidden.shown === 0 && hidden.colours.join(' ') === '#0a261e #113f30', hidden);

check('no page error', errors.length === 0, errors);
console.log(checks.join('\n'));
await browser.close();
if (checks.some((line) => line.startsWith('FAIL'))) process.exit(1);
