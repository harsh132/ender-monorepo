// A check of the mock build (dist-mock/) in Chromium: it walks the screens as a user does, and fails on a
// page error or a missing screen. It also saves a picture of each screen, in both themes.
//   CHROME=<a Chromium or Chrome for Testing binary> bun scripts/smoke.mjs
// Branded Chrome does not load an unpacked extension from the command line.
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(app, 'dist-mock');
const shots = join(app, '.cache', 'shots');
if (!process.env.CHROME) throw new Error('Set CHROME to a Chromium binary.');
for (const folder of [shots, join(app, '.cache', 'profile')]) rmSync(folder, { recursive: true, force: true });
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
   * search keeps its tiles in the page. A row at the end of a list can be behind the dock: such a
   * control comes to the middle of the screen first, as a user scrolls to it.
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
    await found.asElement().evaluate((el) => {
      const box = el.getBoundingClientRect();
      const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      if (!top || !el.contains(top)) el.scrollIntoView({ block: 'center' });
    });
    await found.asElement().click();
  };
  /** A picture of the page in each theme. The blink can be in any frame: these are for people, not for a comparison. */
  const settle = (target) => target.evaluate(async () => {
    // In Chrome's toolbar popup the font set can stay "loading" even after
    // every font in use is loaded. Wait for the individual faces instead.
    await Promise.all([...document.fonts].filter((face) => face.status === 'loading').map((face) => face.loaded));
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    await Promise.allSettled(document.getAnimations().filter((a) =>
      a.playState === 'running' && a.effect?.getComputedTiming().endTime <= 650).map((a) => a.finished));
  });
  const shoot = async (name, target = page) => {
    // The display rule of numbers: no screen has "≈", and a row of a list or a form's picker has no "~" (the exact value is on hover).
    const marks = await target.evaluate(() => {
      const sky = (el) => getComputedStyle(el).getPropertyValue('--sky');
      const wallet = sky(document.body);
      const surfaces = document.querySelectorAll('[data-screen], dialog[open] .sheet-body, .menu, .help-pop');
      return {
        approx: document.body.textContent.includes('≈'),
        rows: [...document.querySelectorAll('.row, [data-pick], .search-results [role="option"]')].map((r) => r.textContent).filter((t) => t.includes('~')),
        themed: !!wallet && [...surfaces].every((el) =>
          !el.checkVisibility() || (el.closest('dialog:has([data-sheet=address])') ? !!sky(el) : sky(el) === wallet)),
      };
    });
    if (!marks.themed) errors.push(`a surface on "${name}" lost its palette`);
    if (marks.approx) errors.push(`the "${name}" screen has "≈"`);
    for (const row of marks.rows) errors.push(`a row of a list on the "${name}" screen has "~": ${row}`);
    for (const theme of ['light', 'dark']) {
      await target.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }]);
      await settle(target);
      await target.screenshot({ path: join(shots, `${name}-${theme}.png`) });
    }
  };
  const text = (selector) => page.$eval(selector, (el) => el.textContent.trim());
  const dollars = async (selector) => Number((await text(selector)).replace(/[$,]/g, ''));
  /** A view of the dock. */
  const view = async (label, name) => {
    await page.locator(`.dock button[aria-label="${label}"]`).click();
    await screen(name);
  };
  /** The eye's change goes down the screen, in 260 ms at the most: the check reads the balances after it. */
  const swept = () => new Promise((done) => setTimeout(done, 400));
  /** Home's total: all the networks, the private balance and the public addresses. */
  const total = async () => {
    // The total counts to a new value: the check reads it at its end.
    await page.waitForFunction(() => !document.querySelector('.total-line[data-counts]'), { timeout: 10_000 });
    return dollars('.total');
  };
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
  /** A sheet, by the name of what it shows. One sheet is open at a time. */
  const sheet = 'dialog[open]';
  const sheetIs = (name) => page.waitForSelector(`${sheet} [data-sheet="${name}"]`, { visible: true });
  const sheetGone = () => page.waitForFunction(() => !document.querySelector('dialog[open]'));
  // The forms that pay: the receiver of a payment, and the amount.
  const receiverField = 'input[placeholder^="0zk"]';
  const amountField = 'input[inputmode="decimal"]';
  /** Chooses what pays, in its sheet. */
  const payFrom = async (label) => {
    await page.locator('[data-pick="source"]').click();
    await sheetIs('source');
    await click(label, 'button', sheet);
    await sheetGone();
  };
  /**
   * The next transaction stays on its way to the network until `release`: the page keeps each wait
   * of a second or more, and the mock's last wait is one. A step can then do its work while the
   * transaction runs, on a computer of any speed.
   */
  const hold = () =>
    page.evaluate(() => {
      const real = window.setTimeout;
      const kept = [];
      window.setTimeout = (run, ms, ...rest) => (ms >= 1000 ? (kept.push(() => run(...rest)), 0) : real(run, ms, ...rest));
      window.release = () => {
        window.setTimeout = real;
        for (const run of kept) run();
      };
    });
  const release = async () => {
    if (!(await page.$('[data-screen="home"] .seg .live'))) errors.push('the transaction that the walk holds was over before its step was ready');
    await page.evaluate(() => window.release());
  };
  /** The amount is in dollars at the start: this types it in the token. */
  const typeTokens = async (count) => {
    if (!(await page.$('.amt-unit'))) await page.locator('[data-tool="flip"]').click();
    await page.waitForSelector('.amt-unit');
    await page.locator(amountField).fill(count);
  };
  const password = 'a long test password';

  /** From the welcome page to the passkey offer: the phrase, the password. */
  const toPasskeyOffer = async (pictures) => {
    const shot = (name) => (pictures ? shoot(name) : null);
    await screen('welcome');
    await shot('welcome');
    await click('Create a wallet');
    await screen('choose');
    await click('Recovery phrase');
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
    await page.type('input[autocomplete="new-password"]', password);
    // Tab goes to "Password again", not to the button that shows the password.
    await page.keyboard.press('Tab');
    await page.keyboard.type(password);
    if ((await page.$eval('.field-wrap:nth-of-type(2) input', (el) => el.value)) !== password) errors.push('Tab after the password does not go to "Password again"');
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
  await other.evaluate(() => localStorage.removeItem('ender.mock.v13'));
  await other.close();
  await toPasskeyOffer(false);
  await click('Not now');
  await screen('ready');
  await click('Look around first');
  await screen('home');
  // The first show of home: the eye opens, the total counts up, then the rest comes.
  await page.waitForSelector('.home.settled');
  const balance = await page.$eval('.total', (el) => el.textContent);
  if (!/^\$[\d,]+\.\d\d$/.test(balance)) errors.push(`the total reads "${balance}"`);
  // Ether with its wrapped form in one row, USDC, Dai, and the "USDC" that is not built in: a row of its own.
  if ((await page.$$('[data-list="tokens"] .row')).length !== 4) errors.push('home does not show the four rows of the sample wallet');
  // That "USDC" has no price: the "?" after the total says that it does not count it. It is information: behind the click.
  if ((await text('.total-note .help-pop')) !== 'Not in the total: 1 token with no price.') errors.push(`the total's note reads "${await text('.total-note .help-pop').catch(() => null)}"`);
  if (await page.$('.total-note .help-pop:popover-open')) errors.push("the total's note is open before a click");
  await shoot('home');

  // Lock, a refused password, then the right one.
  await page.locator('button[aria-label="Lock the wallet"]').click();
  await screen('unlock');
  await page.type('input[type="password"]', 'wrong');
  await click('Unlock');
  await page.waitForSelector('[role="alert"]', { timeout: 10_000 });
  await shoot('unlock-refused');
  await page.locator('input[type="password"]').fill(password);
  await click('Unlock');
  await screen('home');

  // The wallet is the same after the page opens again.
  await page.reload();
  await screen('home');

  // The sums of the sample wallet. The first show is over: the total does not count up now.
  await page.waitForSelector('.home.settled');
  if ((await total()) !== 9648.77) errors.push(`the total of the sample wallet is ${await total()}`);
  if ((await publicTotal()) !== 1236.17) errors.push(`the public addresses of the sample wallet have ${await publicTotal()}`);

  // One animation for the whole destination, even when the page wraps a form.
  const pageMotion = async (name) => {
    const animation = await page.$eval('.layer:not([hidden])', (el) => getComputedStyle(el).animationName);
    if (animation !== name) errors.push('page motion: expected ' + name + ', got ' + animation);
  };

  // Receive: the private address first, then one public address from the list, each as a code and as text.
  await click('Receive');
  await screen('receive');
  await pageMotion('push-page');
  if (!(await text('[data-address="private"]')).startsWith('0zk1')) errors.push('receive does not show the private address');
  await shoot('receive');
  await page.locator('[data-pick="address"]').click();
  await sheetIs('receive-into');
  if ((await page.$$('dialog[open] .row')).length !== 5) errors.push('receive does not offer the private balance and the four public addresses');
  await click('Account 1', 'button', 'dialog[open]');
  await sheetGone();
  if (!/^0x[0-9a-f]{40}$/.test(await text('[data-address="public"]'))) errors.push('receive does not show the public address');
  if (!(await text('[data-pick="address"]')).includes('Account 1')) errors.push('receive does not name the public address that it shows');
  if (!(await page.$('.qr path'))) errors.push('receive shows no code');
  // The browser refuses the clipboard: the page says so, and has no error.
  await page.evaluate(() => (navigator.clipboard.writeText = () => Promise.reject(new DOMException('refused', 'NotAllowedError'))));
  await click('Copy the address');
  await page.waitForSelector('.actions [role="alert"]', { timeout: 5_000 });
  await page.evaluate(() => delete navigator.clipboard.writeText);
  await back();
  await pageMotion('return-page');

  // A payment from the private balance to a public address. The form asks for the receiver first:
  // the last receivers and the wallet's own addresses are there. The rest comes with a receiver, and
  // the amount gets the focus. The form refuses too much. Then the review in a sheet, the proof,
  // the result, and details that name the balance that paid.
  const totalBefore = await total();
  await click('Send');
  await screen('send');
  if ((await page.$$('[aria-label="Recent"] .row')).length !== 2 || (await page.$$('[aria-label="Your addresses"] .row')).length !== 4) errors.push('the form of a payment does not offer the two last receivers and the four addresses of the wallet');
  await shoot('send-to');
  await page.type(receiverField, '0x1111111111111111111111111111');
  if (await page.$('.send-rest')) errors.push('the form of a payment shows the amount before it has a receiver');
  if (await page.$('#send-hint.bad')) errors.push('the form complains about an address that the user still types');
  await page.type(receiverField, '111111111111');
  await page.waitForSelector('.send-rest');
  if ((await text('[data-to="chosen"] .tag').catch(() => '')) !== 'New') errors.push('the form does not mark the receiver that the wallet never paid as new');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Amount in dollars');
  await page.keyboard.type('100');
  if ((await text('[data-tool="flip"]')) !== '~0.0293 ETH') errors.push(`100 dollars are ${await text('[data-tool="flip"]')}`);
  await shoot('send');
  await typeTokens('25');
  await page.waitForSelector('.amt.bad');
  if (!(await text('#amount-note')).includes('The private balance has')) errors.push('the form does not say what the source has, for an amount that is too large');
  if (!(await page.$eval('.actions .btn', (el) => el.disabled))) errors.push('the form lets an amount that is too large go to the review');
  await typeTokens('0.1');
  await click('Review');
  await sheetIs('review');
  const review = await text('dialog[open] [data-sheet="review"]');
  for (const part of ['0.1 ETH', 'New', '0x' + '1'.repeat(40), 'Private balance · Ethereum', 'Sponsored', 'Receiver · Token · Amount', 'Sender']) if (!review.includes(part)) errors.push(`the review of a payment does not show "${part}"`);
  if (review.includes('Paid before')) errors.push('the review of a payment has a row "Paid before"');
  if ((await text('dialog[open] [data-sheet="review"] .sheet-pad .btn')) !== 'Send') errors.push('the button of the review is not the verb alone');
  await shoot('send-review');
  await click('Look up ENS via Ethereum RPC', 'button', 'dialog[open]');
  await page.waitForFunction(() => document.querySelector('.recipient-review')?.textContent.includes('No matching ENS'));
  if ((await text('.recipient-review .mono')) !== '0x' + '1'.repeat(40)) errors.push('ENS lookup changed the reviewed address');
  // What the chain shows and hides has its two words: it needs no click to be understood.
  for (const part of ['Public', 'Hidden']) if (!review.includes(part)) errors.push(`the review of a payment does not have the word "${part}" for what the chain shows`);
  await click('Send', 'button', sheet);
  await screen('send-running');
  await shoot('send-running');
  await page.waitForSelector('[data-screen="send-done"]', { timeout: 20_000 });
  await shoot('send-done');
  await click('See the details');
  await screen('home');
  await sheetIs('activity');
  const details = await text('dialog[open]');
  if (!details.includes('BalancePrivate')) errors.push('the details of a payment from the private balance do not name that balance');
  if (!details.includes('Receiver · Token · Amount')) errors.push('the details of a payment do not say what the chain shows');
  await page.keyboard.press('Escape');
  await sheetGone();

  // The user leaves the screen of a payment that runs. Home shows it: a dot on the tab of the
  // activity, and the steps at the top of the list. No second transaction starts.
  await click('Send', 'button', '.acts');
  await screen('send');
  await click('mira.eth', 'button', '[aria-label="Recent"]');
  await page.waitForSelector('.send-rest');
  if (await page.$('[data-to="chosen"] .tag')) errors.push('the form marks a receiver that the wallet paid before as new');
  await page.keyboard.type('1');
  await click('Review');
  await sheetIs('review');
  if (!(await text('.recipient-review')).includes('mira.eth') || !/^0x[0-9a-f]{40}$/i.test(await text('.recipient-review .mono'))) errors.push('ENS review needs the name and whole address');
  await click('Send', 'button', 'dialog[open]');
  await screen('send-running');
  await click('Back to the wallet');
  await screen('home');
  await page.waitForSelector('.seg .live:not(.bad)');
  await click('Activity', 'label');
  await page.waitForSelector('.prog');
  if (!(await text('.prog')).includes('to mira.eth') || !(await text('.prog .stages')).includes('Proof')) errors.push(`home shows this of the payment that runs: ${await text('.prog')}`);
  await settle(page);
  await page.screenshot({ path: join(shots, 'home-progress-dark.png') });
  await click('Send', 'button', '.acts');
  await screen('send');
  await click('mira.eth', 'button', '[aria-label="Recent"]');
  await page.waitForSelector('.send-rest');
  await page.keyboard.type('1');
  await click('Review');
  await sheetIs('review');
  if (!(await page.$('dialog[open] .sheet-pad .btn:disabled')) || !(await page.$('dialog[open] .caution'))) errors.push('a second payment can start while one runs');
  await page.keyboard.press('Escape');
  await sheetGone();
  await back();
  // At its end, it is in the activity, and the dot goes.
  await page.waitForFunction(() => !document.querySelector('.prog') && !document.querySelector('.seg .live'), { timeout: 20_000 });
  if (!(await text('[data-list="activity"] .row')).includes('mira.eth')) errors.push('the payment that the user left is not the first activity at its end');
  // A payment fails after the user left its screen: home says so, and the screen of the payment is one click away.
  await click('Send', 'button', '.acts');
  await screen('send');
  await page.type(receiverField, '0x000000000000000000000000000000000000dead');
  await page.waitForSelector('.send-rest');
  await page.keyboard.type('1');
  await click('Review');
  await sheetIs('review');
  await click('Send', 'button', 'dialog[open]');
  await screen('send-running');
  await click('Back to the wallet');
  await screen('home');
  await page.waitForSelector('.seg .live.bad', { timeout: 20_000 });
  await page.waitForSelector('.prog.bad');
  await shoot('home-failed');
  await page.locator('.prog-top').click();
  await screen('send-failed');
  await click('Close');
  await screen('home');
  if (await page.$('.prog')) errors.push('home still shows the payment that failed, after the user closed it');
  await click('Tokens', 'label');
  const totalAfter = await total();
  if (!(totalAfter < totalBefore)) errors.push(`the total did not go down after a payment: ${totalBefore} to ${totalAfter}`);

  // A payment that the network refuses: the error, and nothing leaves.
  const publicBefore = await publicTotal();
  await click('Send');
  await screen('send');
  await page.type(receiverField, '0x000000000000000000000000000000000000dead');
  await page.waitForSelector('.send-rest');
  await payFrom('Account 1');
  await typeTokens('0.01');
  await click('Review');
  await sheetIs('review');
  if (!(await text('dialog[open] [data-sheet="review"]')).includes('Your address · Receiver · Amount')) errors.push('the review of a public payment does not say what the chain shows');
  await click('Send', 'button', sheet);
  // A public payment has no proof: it has two steps, not three.
  await screen('send-running');
  if (await page.$('.run .stages li:nth-child(3)')) errors.push('a public payment has the step of a proof');
  await page.waitForSelector('[data-screen="send-failed"]', { timeout: 20_000 });
  await shoot('send-failed');
  // The way to try again is the review of the same payment.
  await click('Try again');
  await screen('send');
  await sheetIs('review');
  const again = await text('dialog[open] [data-sheet="review"]');
  for (const part of ['0.01 ETH', '0x000000000000000000000000000000000000dead', 'Account 1 · Ethereum']) if (!again.includes(part)) errors.push(`the review of the payment to try again does not show "${part}"`);
  await page.keyboard.press('Escape');
  await sheetGone();
  await back();
  if ((await publicTotal()) !== publicBefore || (await total()) !== totalAfter) errors.push('a refused payment changed a balance');

  // The public addresses: one address in its sheet, a new address, the archive.
  await view('Public addresses', 'public');
  await shoot('public');
  const addressRows = () => page.$$eval('[data-screen="public"] > .row .row-title:first-child', (titles) => titles.map((el) => el.textContent));
  if ((await addressRows()).join() !== 'Account 1,NFT drops,Payroll,app.uniswap.org') errors.push(`the public addresses are ${await addressRows()}`);
  if ((await page.$$('[data-screen="public"] .marks [role="img"]')).length !== 2) errors.push('the list does not mark the address of the connected site and the address that makes incoming funds private');
  await click('Account 1');
  await sheetIs('address');
  if (!/^0x[0-9a-f]{40}$/.test(await text('dialog[open] .address'))) errors.push('the sheet of an address does not show the address');
  // An address with funds does not go to the archive.
  if (!(await page.$$eval('dialog[open] .btn:disabled', (buttons) => buttons.some((el) => el.textContent.includes('Archive'))))) errors.push('an address with funds can go to the archive');
  // The name of the address, changed and changed back.
  const sheetTitle = () => text('dialog[open] .sheet-top .row-title');
  await page.locator('dialog[open] [data-part="name"] input').fill('Main');
  await click('Save', 'button', 'dialog[open]');
  await page.waitForFunction(() => document.querySelector('dialog[open] .sheet-top .row-title').textContent === 'Main');
  await page.locator('dialog[open] [data-part="name"] input').fill('Account 1');
  await click('Save', 'button', 'dialog[open]');
  await page.waitForFunction(() => document.querySelector('dialog[open] .sheet-top .row-title').textContent === 'Account 1');
  if ((await sheetTitle()) !== 'Account 1') errors.push('the name of an address does not change in its sheet');
  await page.locator('dialog[open] button[role="switch"]').click();
  await page.waitForSelector('dialog[open] button[role="switch"][aria-checked="true"]');
  await shoot('address-sheet');
  await page.locator('dialog[open] button[role="switch"]').click();
  // The address pays, from its sheet. One of the wallet's own addresses is the receiver, with its name.
  await click('Send from this address', 'button', 'dialog[open]');
  await screen('send');
  if (await page.$('dialog[open]')) errors.push('the sheet of the address stays open over the Send screen');
  await click('Payroll', 'button', '[aria-label="Your addresses"]');
  await page.waitForSelector('.send-rest');
  if (!(await text('[data-pick="source"]')).includes('Account 1')) errors.push('Send from the sheet of an address does not pay from that address');
  if (!(await text('[data-to="chosen"]')).includes('Payroll')) errors.push('the form does not name the address of the wallet that receives');
  // An address cannot pay itself.
  await page.locator('[aria-label="Change the receiver"]').click();
  await click('Account 1', 'button', '[aria-label="Your addresses"]');
  await page.waitForSelector('#send-hint.bad');
  await page.keyboard.type('1');
  if (!(await page.$eval('.actions .btn', (el) => el.disabled))) errors.push('an address can pay itself');
  await back('public');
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

  // Make the public funds of one address private, from the same view. The form is the form of a
  // payment, with the private balance as the receiver. A public address pays: no proof.
  await click('Make private');
  await screen('move');
  if (!(await text('[data-pick="source"]')).includes('Account 1') || !(await text('[data-pick="receiver"]')).includes('Private balance')) errors.push('"make private" does not start from the first address that has funds, to the private balance');
  // An address without the chosen token pays with what it has. The amount is for that token: back
  // at the first address, the token stays, and does not go back to the choice before it.
  await page.locator('[data-pick="asset"]').click();
  await sheetIs('asset');
  await click('Dai', 'button', sheet);
  await sheetGone();
  await payFrom('NFT drops');
  if (!(await text('[data-pick="asset"]')).includes('EtherArbitrum')) errors.push(`an address without the chosen token pays with ${await text('[data-pick="asset"]')}`);
  await typeTokens('0.01');
  await payFrom('Account 1');
  if (!(await text('[data-pick="asset"]')).includes('EtherEthereum') || (await page.$eval(amountField, (el) => el.value)) !== '0.01') errors.push(`after a change of the address that pays, the form has ${await page.$eval(amountField, (el) => el.value)} of ${await text('[data-pick="asset"]')}`);
  await page.locator('[data-tool="max"]').click();
  // What the chain shows and the fee are on the review only.
  if ((await page.$('[data-screen="move"] [data-chain]')) || (await text('[data-screen="move"]')).includes('Network fee')) errors.push('the form of "make private" says what the chain shows, or the fee');
  await shoot('move');
  await click('Review');
  await sheetIs('review');
  const moved = await text('dialog[open] [data-sheet="review"]');
  // "Max" of the native currency leaves the mock's most fee (0.000123 ETH), as a payment's does; RAILGUN keeps 0.25%.
  // RAILGUN's fee rounds up and what arrives rounds down; the exact values are on hover.
  for (const part of ['0.149877 ETH', 'FromAccount 1 · Ethereum', 'RAILGUN fee~0.0003747 ETH', 'Arrives private~0.1495 ETH', 'Network fee≤ $0.42', 'ThenPrivate'])
    if (!moved.includes(part)) errors.push('the review of "make private" does not show "' + part + '"');
  const exactOf = (label) => page.$eval('dialog[open] [data-sheet="review"]', (el, label) => [...el.querySelectorAll('.kvrow')].find((r) => r.querySelector('.k')?.textContent === label)?.querySelector('.num')?.title, label);
  if ((await exactOf('RAILGUN fee')) !== '0.0003746925' || (await exactOf('Arrives private')) !== '0.1495023075') errors.push('the review of "make private" does not have the exact fee and the exact amount that arrives on hover');
  // The title names the private balance; the network is on the line "From".
  for (const part of ['ToPrivate balance', 'NetworkEthereum']) if (moved.includes(part)) errors.push(`the review of "make private" repeats "${part}"`);
  await shoot('move-review');
  await click('Make private', 'button', 'dialog[open]');
  await page.waitForSelector('[data-screen="move-done"]', { timeout: 20_000 });
  if (!(await text('.run')).includes('from Account 1') || !(await text('.run')).includes('Now private')) errors.push('the result of "make private" does not name the address that paid');
  await click('Done');
  await screen('home');
  const publicLess = await publicTotal();
  if (!(publicLess < publicBefore)) errors.push('the public addresses did not go down after "make private"');
  // A move between the two balances changes the total by RAILGUN's fee only: 0.0003746925 ETH, $1.28.
  const totalPrivate = await total();
  if (Math.abs(totalAfter - totalPrivate - 1.28) > 0.011) errors.push(`"make private" changed the total by ${totalAfter - totalPrivate}, not by RAILGUN's fee`);

  // Make public: the private balance pays an address of the wallet, here from the sheet of that
  // address. The other direction is one choice away on the same form.
  await view('Public addresses', 'public');
  await click('Cold');
  await sheetIs('address');
  await click('Top up from the private balance', 'button', 'dialog[open]');
  await screen('move');
  if ((await text('.bar h1')) !== 'Make public' || !(await text('[data-pick="receiver"]')).includes('Cold') || !(await text('[data-pick="source"]')).includes('Private balance')) errors.push('the top-up of an address is not "make public" to that address');
  await click('Make private', 'label');
  await page.waitForFunction(() => document.querySelector('.bar h1').textContent === 'Make private' && document.querySelector('[data-pick="receiver"]').textContent.includes('Private balance'));
  await click('Make public', 'label');
  await page.waitForFunction(() => document.querySelector('[data-pick="receiver"]').textContent.includes('Cold'));
  await page.locator(amountField).fill('10');
  await shoot('move-public');
  await click('Review');
  await sheetIs('review');
  const toCold = await text('dialog[open] [data-sheet="review"]');
  if (!toCold.includes('ToCold')) errors.push('the review of "make public" does not name the address that receives');
  if (toCold.includes('FromPrivate balance')) errors.push('the review of "make public" repeats its title in a line "From"');
  await click('Make public', 'button', 'dialog[open]');
  // The private balance pays: the eye shuts for the proof.
  await screen('move-running');
  await page.waitForSelector('.run .stages li:nth-child(3)');
  await page.waitForSelector('[data-screen="move-done"]', { timeout: 20_000 });
  await click('Done');
  await screen('home');
  // Each holding's dollars round down to the cent: the $10 of ETH (a hair less, in whole wei) can
  // show as $9.99 more, and the two holdings that it moves between can change the total by one cent.
  const publicMore = await publicTotal();
  if (Math.abs(publicMore - publicLess - 10) > 0.011) errors.push(`the public addresses have ${publicMore - publicLess} dollars more after "make public", not 10`);
  if (Math.abs((await total()) - totalPrivate) > 0.011) errors.push(`"make public" changed the total by ${(await total()) - totalPrivate}`);

  // A swap, and from its result to its details.
  await click('Swap');
  await screen('swap');
  await typeTokens('0.5');
  // The user can request an estimate before Review. Typing alone never requests one.
  if (await page.$('.swap-estimate strong')) errors.push('swap fetched an estimate while typing');
  await click('Get estimate', '.swap-estimate button');
  await page.waitForSelector('.swap-estimate strong');
  if (!(await text('.swap-estimate')).includes('1,701.13 USDC') || await page.$('dialog[open]')) errors.push('estimate did not stay on the swap form');
  if (!(await text('[data-pick="get"]')).includes('USD Coin')) errors.push('the swap does not show what it gives');
  if ((await page.$('[data-screen="swap"] [data-chain]')) || (await text('[data-screen="swap"]')).includes('Network fee')) errors.push('the form of a swap says what the chain shows, or the fee');
  await shoot('swap');
  // The token to get, from its list. Then the first one again.
  await page.locator('[data-pick="get"]').click();
  await sheetIs('get');
  await click('Dai', 'button', 'dialog[open]');
  await sheetGone();
  await page.waitForFunction(() => document.querySelector('[data-pick="get"]')?.textContent.includes('Dai'));
  if (await page.$('.swap-estimate strong')) errors.push('USDC estimate persisted after changing to Dai');
  await page.locator('[data-pick="get"]').click();
  await sheetIs('get');
  await click('USD Coin', 'button', 'dialog[open]');
  await sheetGone();
  await page.waitForFunction(() => document.querySelector('[data-pick="get"]')?.textContent.includes('USD Coin'));
  await click('Review');
  await sheetIs('review');
  const swapped = await text('dialog[open] [data-sheet="review"]');
  // What the user gets rounds down, with "~" where it lost digits; the rate rounds to the nearest.
  for (const part of ['0.5 ETH', 'You get~1,701.13 USDC', 'At least~1,692.62 USDC', 'InPrivate balance · Ethereum', 'RAILGUN swap']) if (!swapped.includes(part)) errors.push('the review of a swap does not show "' + part + '"');
  if (!/Rate1 ETH = ~?[\d,]+(\.\d+)? USDC/.test(swapped)) errors.push(`the rate of a swap is not "1 ETH = … USDC": ${swapped}`);
  if ((await text('dialog[open] [data-sheet="review"] .sheet-pad .btn')) !== 'Swap') errors.push('the button of the review of a swap is not the verb alone');
  await shoot('swap-review');
  await click('Swap', 'button', 'dialog[open] .sheet-pad');
  await page.waitForSelector('[data-screen="swap-done"]', { timeout: 20_000 });
  if (!/^to ~?[\d,.]+ USDC$/.test(await text('.run-where'))) errors.push('the result of a swap says "' + (await text('.run-where')) + '", not what it gave');
  await click('See the details');
  await sheetIs('activity');
  if (!(await text('dialog[open]')).includes('Got') || !(await text('dialog[open]')).includes('RAILGUN swap')) errors.push('the details of a swap do not show what it gave, and what the chain shows');
  await shoot('activity-sheet');
  await page.keyboard.press('Escape');
  await sheetGone();

  // A token opens in a sheet: its two parts, each network, and the public addresses that have it.
  await click('USD Coin');
  await sheetIs('token');
  const usdc = await text('dialog[open]');
  for (const part of ['Private', 'Public', 'Ethereum', 'Arbitrum', 'app.uniswap.org', '316.29 USDC', 'Make private']) if (!usdc.includes(part)) errors.push(`the sheet of USDC does not show "${part}"`);
  await shoot('token-sheet');
  await page.keyboard.press('Escape');
  await sheetGone();
  // A token with no public part has no way to make it private. Its Send goes to the Send screen with the token.
  // Its row is the group's. The group's sheet names each token, and has no payment of its own. Back from a token is the group again.
  await click('Ether', 'button.row', '[data-list="tokens"]');
  await sheetIs('group');
  const ether = await text(sheet);
  for (const part of ['Your balance', 'What you hold', 'Wrapped Ether', 'Ethereum, Arbitrum', 'About Ether', 'WETH is ether in the form of a token']) if (!ether.includes(part)) errors.push(`the sheet of a group does not show "${part}": ${ether}`);
  if (await page.$(`${sheet} .sheet-acts`)) errors.push('the sheet of a group offers a payment');
  await shoot('group-sheet');
  await click('Wrapped Ether', 'button.row', sheet);
  await sheetIs('token');
  await shoot('group-token-sheet');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('dialog[open] [data-sheet="token"]'));
  await sheetIs('group');
  await click('Wrapped Ether', 'button.row', sheet);
  await sheetIs('token');
  if ((await text('dialog[open] .sheet-acts')).includes('Make private')) errors.push('the sheet of a token with no public part offers "Make private"');
  await click('Send', 'button', 'dialog[open]');
  await screen('send');
  if (await page.$('dialog[open]')) errors.push('the sheet of the token stays open over the Send screen');
  // The wallet has its WETH in the private balance, on Arbitrum only.
  await click('mira.eth', 'button', '[aria-label="Recent"]');
  await page.waitForSelector('.send-rest');
  if (!(await text('[data-pick="asset"]')).includes('Wrapped EtherArbitrum') || !(await text('[data-pick="source"]')).includes('Private balance')) errors.push(`Send from the sheet of a token has ${await text('[data-pick="asset"]')}`);
  // The token list has the network of each token, and a choice of one network.
  await page.locator('[data-pick="asset"]').click();
  await sheetIs('asset');
  await shoot('send-asset');
  await click('Ethereum', 'button', 'dialog[open] .chips');
  await page.waitForFunction(() => [...document.querySelectorAll('dialog[open] .row .row-main .row-meta')].every((el) => el.textContent === 'Ethereum'));
  await click('USD Coin', 'button', 'dialog[open]');
  await sheetGone();
  if (!(await text('[data-pick="asset"]')).includes('USD CoinEthereum')) errors.push('the token list does not change the token of the payment');
  await back();
  // The lists of home: the hidden balances, the activity in days, one network.
  const list = (name) => page.waitForSelector(`[data-list="${name}"]`, { visible: true });
  const tab = () => page.$eval('[data-screen="home"] .seg label:has(input:checked)', (el) => el.textContent);
  const totalText = () => text('.total');
  const afterSwap = await total();
  await page.locator('.endy').click();
  if ((await total()) !== afterSwap) errors.push('interacting with Endy hid the balances');
  await page.locator('.balance-toggle').click();
  await page.waitForFunction(() => !/\d/.test(document.querySelector('.total').textContent));
  await swept();
  const dots = (await page.$$('[data-screen="home"] [aria-label="Hidden"]')).length;
  // Ether and its wrapped form are one row. The token that is not built in has no price: one amount, and no dollar value.
  if (dots !== 9) errors.push(`the balance control hides ${dots} amounts of home, expected the total, private subtotal, the two amounts of each of the three listed rows and the amount of the other one`);
  await shoot('home-hidden');
  // The choice stays when the page opens again.
  await page.reload();
  await screen('home');
  if (!(await page.$('.balance-toggle[aria-pressed="true"]')) || /\d/.test(await totalText())) errors.push('the balances show again after the page opens again');
  await page.locator('.balance-toggle').click();
  await page.waitForSelector('.home.settled');
  await page.waitForFunction(() => /\d/.test(document.querySelector('.total').textContent));
  if ((await total()) !== afterSwap) errors.push('the total is not the same after the eye opens again');
  // The motion. A closed sheet goes down: for that time it is on the page with its content, and then the content is gone.
  const hiddenAmounts = () => page.$$eval('[data-screen="home"] .mdots', (all) => all.length);
  const pause = (ms) => new Promise((done) => setTimeout(done, ms));
  await page.locator('[data-list="tokens"] .row').click();
  await page.waitForSelector(`${sheet} .sheet-body`, { visible: true });
  await page.$eval(sheet, (d) => (d.dataset.check = 'motion'));
  await page.keyboard.press('Escape');
  await sheetGone();
  if (!(await page.$('dialog[data-check="motion"] .sheet-body'))) errors.push('a closed sheet has no content while it goes down');
  await page.waitForFunction(() => !document.querySelector('dialog[data-check="motion"] .sheet-body'), { timeout: 2_000 }).catch(() => errors.push('the content of a closed sheet stays on the page'));
  // The eye hides the balances from the top of the screen to the bottom: at the end, each one is hidden.
  await page.locator('.balance-toggle').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-screen="home"] .mdots').length === 9, { timeout: 2_000 }).catch(() => errors.push('the eye did not hide each balance of home'));
  await page.locator('.balance-toggle').click();
  await page.waitForFunction(() => !document.querySelector('[data-screen="home"] .mdots'), { timeout: 2_000 }).catch(() => errors.push('the eye did not show each balance of home again'));
  // A thumb goes to its place and not past it: the stretch of its landing does not move its middle. `to` is the choice that gets the click.
  const past = (thumb, to) =>
    page.evaluate(
      async (thumb, to) => {
        const middle = (el) => el.getBoundingClientRect().left + el.getBoundingClientRect().width / 2;
        const [moves, goal] = [document.querySelector(thumb), document.querySelector(to)];
        let most = -Infinity;
        goal.click();
        const end = performance.now() + 700;
        await new Promise((done) => {
          const tick = (now) => {
            most = Math.max(most, middle(moves) - middle(goal));
            if (now < end) requestAnimationFrame(tick);
            else done();
          };
          requestAnimationFrame(tick);
        });
        return most;
      },
      thumb,
      to,
    );
  const tabPast = await past('[data-screen="home"] .seg .thumb', '[data-screen="home"] .seg label:last-of-type');
  if (tabPast > 0.5) errors.push(`the thumb of home's tabs goes ${tabPast.toFixed(1)} px past the last tab`);
  await page.locator('[data-screen="home"] .seg label:nth-of-type(1)').click();
  await list('tokens');
  const lensPast = await past('.capsule .lens', '.dock button[aria-label="Settings"]');
  if (lensPast > 0.5) errors.push(`the lens of the dock goes ${lensPast.toFixed(1)} px past the last view`);
  await screen('settings');
  await view('Home', 'home');
  await page.waitForSelector('.home.settled');
  await total();
  // Less motion: nothing moves. The eye hides each balance at once (the last one of the usual motion comes after 150 ms).
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }, { name: 'prefers-reduced-motion', value: 'reduce' }]);
  await page.locator('.balance-toggle').click();
  await pause(100);
  if ((await hiddenAmounts()) !== 9) errors.push('with less motion, the eye does not hide each balance at once');
  await page.locator('.balance-toggle').click();
  await page.waitForFunction(() => !document.querySelector('[data-screen="home"] .mdots'), { timeout: 2_000 });
  await click('Receive');
  await screen('receive');
  await pageMotion('none');
  await back();
  await pageMotion('none');
  // A sheet is in its place at once: it only fades. Closed, it is gone at once, with its content.
  await page.locator('[data-list="tokens"] .row').click();
  await page.waitForSelector(`${sheet} .sheet-body`, { visible: true });
  if ((await page.$eval(sheet, (d) => getComputedStyle(d).transform)) !== 'none') errors.push('with less motion, a sheet moves as it opens');
  await page.$$eval('dialog[data-check]', (all) => all.forEach((d) => delete d.dataset.check));
  await page.$eval(sheet, (d) => (d.dataset.check = 'motion'));
  await page.keyboard.press('Escape');
  await sheetGone();
  await pause(100);
  if (await page.$('dialog[data-check="motion"] .sheet-body')) errors.push('with less motion, a closed sheet keeps its content on the page');
  if ((await page.$eval('dialog[data-check="motion"]', (d) => getComputedStyle(d).display)) !== 'none') errors.push('with less motion, a closed sheet stays on the page');
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }, { name: 'prefers-reduced-motion', value: 'no-preference' }]);
  await click('Activity', 'label');
  await list('activity');
  const rows = (await page.$$('[data-list="activity"] .row')).length;
  if (rows !== 13) errors.push(`the activity list has ${rows} rows, not the 8 samples and 5 new ones`);
  if ((await text('[data-list="activity"] .sec h2')) !== 'Today') errors.push('the activity is not in days, with today first');
  // A row of an unknown time is not new: its group is the last one, and it says that it moved NFTs too.
  const heads = await page.$$eval('[data-list="activity"] .sec h2', (h) => h.map((x) => x.textContent));
  const lastGroup = await page.$$eval('[data-list="activity"] section', (s) => s.at(-1)?.textContent ?? '');
  if (heads.at(-1) !== 'Time unknown' || heads.indexOf('Time unknown') !== heads.length - 1 || !lastGroup.includes('NFTs too')) errors.push(`the row of an unknown time is not last, under "Time unknown", with its NFTs: ${heads.join(', ')}`);
  await shoot('activity');
  await page.$eval('[data-list="activity"] section:last-of-type', (el) => el.scrollIntoView({ block: 'center' }));
  await shoot('activity-unknown-time');
  // The network selector is a filter on the lists, not on the total.
  await page.locator('.menu-btn').click();
  await shoot('networks-menu');
  await click('Arbitrum', '.menu label');
  await page.waitForFunction(() => document.querySelectorAll('[data-list="activity"] .row').length === 1 && !document.querySelector(':popover-open'));
  if ((await total()) !== afterSwap) errors.push('the network selector changed the total');
  await page.locator('.menu-btn').click();
  await click('All networks', '.menu label');
  await page.waitForFunction(() => document.querySelectorAll('[data-list="activity"] .row').length === 13 && !document.querySelector(':popover-open'));
  // A row of the activity opens its details in a sheet. The public address of the wallet that paid has its name.
  await click('mira.eth');
  await sheetIs('activity');
  if (!(await text('dialog[open]')).includes('AddressAccount 1') || !(await text('dialog[open]')).includes('Tomira.eth')) errors.push('the details of a payment from a public address do not name the address and the receiver');
  await page.keyboard.press('Escape');
  await sheetGone();
  // A private receive: the sender's address and text are the sender's claim, and the text is plain text.
  await click('USDC payment');
  await sheetIs('activity');
  const claim = await page.$eval('dialog[open] [data-claim]', (el) => ({ text: el.textContent, markup: el.querySelectorAll('b, a').length })).catch(() => null);
  if (!claim || !claim.text.includes('The sender says that it is0zk1') || !claim.text.includes('Rent for June <b>thanks</b> example.com') || !claim.text.includes('the wallet cannot check it') || claim.markup !== 0) errors.push(`the details of a private receive do not show the sender's claim as plain text: ${JSON.stringify(claim)}`);
  if (!(await text('dialog[open]')).includes('Sender · Receiver · Amount')) errors.push('the details of a private receive do not say what the chain shows');
  await shoot('activity-receive');
  await page.keyboard.press('Escape');
  await sheetGone();
  // A transaction that the wallet sent for a site: the site, its address, and the contract, which is
  // not shown as a receiver. The chain shows nothing that the wallet must explain: it is the site's address.
  await click('app.uniswap.org');
  await sheetIs('activity');
  const siteSheet = await text('dialog[open]');
  for (const part of ['Sent for a site', 'Siteapp.uniswap.org', 'Addressapp.uniswap.org', 'To0x', 'Amount0.02 ETH', 'NetworkEthereum Mainnet'])
    if (!siteSheet.includes(part)) errors.push(`the details of a site's transaction do not show "${part}": ${siteSheet}`);
  // A confirmed transaction is the usual case: only another state has a line.
  if (siteSheet.includes('Status')) errors.push("the details of a confirmed transaction have a line \"Status\"");
  if (siteSheet.includes('The chain shows')) errors.push("the details of a site's transaction say what the chain shows");
  await shoot('activity-site');
  await page.keyboard.press('Escape');
  await sheetGone();
  // The row of an unknown time: its time is not known, and it moved NFTs too.
  await click('DAI payment');
  await sheetIs('activity');
  if (!(await text('dialog[open]')).includes('TimeNot known') || !(await text('dialog[open]')).includes('NFTsMoved too') || (await page.$('dialog[open] [data-claim]'))) errors.push('the details of a receive of an unknown time do not say so, or its NFTs, or show a sender that it does not have');
  await shoot('activity-unknown-time-sheet');
  await page.keyboard.press('Escape');
  await sheetGone();
  // "Back" shows the view below as the user left it: the tab stays.
  await click('Receive', 'button', '.acts');
  await screen('receive');
  await back();
  if ((await tab()) !== 'Activity') errors.push('after "Back" from a screen, the tab of home is "' + (await tab()) + '", not "Activity"');
  await click('NFTs', 'label');
  await list('nfts');
  await click('Tokens', 'label');
  await list('tokens');
  // A screen that a button opens is new: it has nothing of its last time.
  await click('Send');
  await screen('send');
  await page.type(receiverField, 'typed and left');
  await back();
  await click('Send');
  await screen('send');
  if ((await page.$eval(receiverField, (el) => el.value)) !== '') errors.push('the Send screen, opened again, has the text of its last time');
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
  if (recent.length !== 5 || !['0zk1…t7e2', 'mira.eth', 'USDC'].every((name) => recent.includes(name))) errors.push(`the search shows these recent ones: ${recent}`);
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
  await sheetIs('token');
  if (!(await text('dialog[open] .sheet-top')).includes('USD Coin')) errors.push('the search does not open the sheet of the token that it found');
  await page.keyboard.press('Escape');
  await sheetGone();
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
  if (!(await text('[data-to="chosen"]')).includes('0x2222…2222')) errors.push('Send from the search does not have the receiver');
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

  // Settings: the theme, the wallet's name, the networks.
  await view('Settings', 'settings');
  if (!(await text('[data-opens]')).includes('Extension display')) errors.push('Extension display has no visible label');
  await shoot('settings');
  const forced = () => page.evaluate(() => document.documentElement.dataset.theme ?? null);
  await click('Dark', 'label');
  if ((await forced()) !== 'dark') errors.push('the dark theme is not set on the page');
  // The Home override changes the wallet's art only. Automatic restores the address palette.
  const artwork = () => page.$$eval('.bar-top .wname .sigil, [data-screen="public"] > .row .sigil', (marks) => marks.map((el) => el.innerHTML));
  const [originalAvatar, ...addresses] = await artwork();
  await click('System', 'label');
  await click('Home palette');
  await click('Iris', 'label', sheet);
  await shoot('home-palette');
  await click('Done', 'button', sheet);
  await sheetGone();
  const [chosenAvatar, ...after] = await artwork();
  if (originalAvatar === chosenAvatar || addresses.join() !== after.join()) errors.push('choosing a Home palette did not recolour just the wallet');
  if ((await forced()) !== null) errors.push('the Home palette changed system mode');
  await click('Home palette');
  await click('Automatic', 'label', sheet);
  await click('Done', 'button', sheet);
  await sheetGone();
  if ((await artwork())[0] !== originalAvatar) errors.push('Automatic did not restore the wallet avatar');
  await click('System', 'label');
  if ((await forced()) !== null) errors.push('the system theme leaves a theme on the page');
  // The RPC's way: each choice with what it means. A mixnet starts first, with a dot until it has; direct RPC has none.
  const rpc = (mode, worker) => page.waitForSelector(`[data-rpc="${mode}"]${worker ? `[data-worker="${worker}"]` : ''}`, { timeout: 5_000 });
  await click('Nym', 'label');
  await rpc('nym', 'booting');
  if (!(await page.$('[data-rpc] .seg .live:not(.bad)'))) errors.push('no dot shows that Nym starts');
  if (!(await text('[data-rpc] .caption')).startsWith('Requests go through Nym')) errors.push(`Nym says "${await text('[data-rpc] .caption')}"`);
  await rpc('nym', 'ready');
  if (await page.$('[data-rpc] .seg .live')) errors.push('the dot stays after Nym started');
  await click('Direct', 'label');
  await rpc('direct');
  if ((await text('[data-rpc] .caution')) !== 'The RPC provider sees your IP address and the public addresses you query.') errors.push(`direct RPC says "${await text('[data-rpc] .caution')}"`);
  if (await page.$('[data-rpc] .seg .live')) errors.push('a dot shows with direct RPC');
  await shoot('settings-direct');
  await click('Nox', 'label');
  await rpc('nox', 'ready');
  if ((await text('[data-rpc] .caption')) !== 'Requests go through Nox to protect your IP address. The RPC provider sees the public addresses you query.') errors.push(`Nox says "${await text('[data-rpc] .caption')}"`);
  // Where the toolbar icon opens the wallet: the choice is kept, and the service worker tells Chrome a moment later.
  const iconOpens = async (wanted) => {
    const read = () =>
      page.evaluate(async () =>
        [
          (await chrome.storage.local.get('ender.opens'))['ender.opens'] ?? 'nothing',
          (await chrome.action.getPopup({})).replace(location.origin, '') || 'no pop-up',
          (await chrome.sidePanel.getPanelBehavior()).openPanelOnActionClick ? 'the panel at a click' : 'no panel at a click',
        ].join(', '),
      );
    for (let i = 0; i < 50 && (await read()) !== wanted; i++) await new Promise((done) => setTimeout(done, 100));
    if ((await read()) !== wanted) errors.push(`the toolbar icon has "${await read()}", not "${wanted}"`);
  };
  await iconOpens('nothing, no pop-up, the panel at a click');
  await click('Pop-up', 'label');
  await page.waitForSelector('[data-opens="popup"]', { timeout: 5_000 });
  await iconOpens('popup, /sidepanel.html?popup, no panel at a click');
  // The pop-up itself, which Chrome opens as at a click on the icon: the wallet fills it, at the width of the request's window.
  const popupOpens = browser.waitForTarget((t) => t.url().endsWith('/sidepanel.html?popup'), { timeout: 10_000 });
  await page.evaluate(() => chrome.action.openPopup());
  const iconPopup = await (await popupOpens).asPage();
  iconPopup.on('pageerror', (e) => errors.push(`page error in the pop-up: ${e.message}`));
  await iconPopup.waitForSelector('[data-screen="home"]', { visible: true, timeout: 10_000 });
  const fills = await iconPopup.evaluate(() => {
    const box = document.querySelector('.app').getBoundingClientRect();
    return `${box.width} wide, from ${box.top} to ${box.bottom} of ${innerHeight}`;
  });
  if (!/^380 wide, from 0 to (\d+) of \1$/.test(fills)) errors.push(`the wallet in the pop-up is ${fills}`);
  await shoot('popup', iconPopup);
  // Escape in the search closes the search only. Chrome closes the pop-up on an Escape that the page did not use, so the
  // search must mark it as used. (Headless Chrome does not close a pop-up on Escape: the mark is what can be checked.)
  await iconPopup.keyboard.press('/');
  await iconPopup.waitForSelector('.search-open', { timeout: 5_000 });
  await iconPopup.keyboard.type('usdc');
  await iconPopup.evaluate(() => addEventListener('keydown', (e) => e.key === 'Escape' && (window.escapeUsed = e.defaultPrevented)));
  await iconPopup.keyboard.press('Escape');
  await iconPopup.waitForFunction(() => !document.querySelector('.search-open'), { timeout: 5_000 }).catch(() => errors.push('Escape does not close the search in the pop-up'));
  if ((await iconPopup.evaluate(() => window.escapeUsed)) !== true) errors.push('the search does not mark its Escape as used: Chrome would close the pop-up too');
  await iconPopup.close();
  await click('Side panel', 'label');
  await page.waitForSelector('[data-opens="panel"]', { timeout: 5_000 });
  await iconOpens('panel, no pop-up, the panel at a click');
  // The wallet's name: the bar of the views has it. A name with nothing in it takes the name away.
  await click('Wallet name');
  await sheetIs('wallet-name');
  await page.keyboard.type('Cold storage');
  await shoot('wallet-name');
  await page.keyboard.press('Enter');
  await sheetGone();
  if ((await text('.wname')) !== 'Cold storage') errors.push('the bar does not show the new name of the wallet');
  await click('Wallet name');
  await sheetIs('wallet-name');
  await page.keyboard.down('Control');
  await page.keyboard.press('A');
  await page.keyboard.up('Control');
  await page.keyboard.press('Backspace');
  await click('Save', 'button', 'dialog[open]');
  await sheetGone();
  if ((await text('.wname')) !== 'My wallet') errors.push('a wallet without a name is not "My wallet"');
  // "Show testnets": off in a new wallet, with the four mainnets only. On, Sepolia shows; the rest of the walk has it on.
  const testnets = '[role="switch"][aria-label="Show testnets"]';
  await click('Networks');
  await screen('networks');
  if ((await page.$eval(testnets, (el) => el.getAttribute('aria-checked'))) !== 'false') errors.push('a new wallet has the test networks on');
  const mainnets = await page.$$eval('[data-screen="networks"] .row .row-title', (titles) => titles.map((el) => el.textContent));
  if (mainnets.join() !== 'Ethereum Mainnet,Arbitrum One,Polygon,BNB Smart Chain') errors.push(`with the test networks off, the networks are ${mainnets}`);
  await page.locator(testnets).click();
  await page.waitForSelector(`${testnets}[aria-checked="true"]`);
  const nets = await page.$$eval('[data-screen="networks"] .row', (rows) => rows.map((row) => row.textContent));
  if (nets.length !== 5 || !/^Ethereum MainnetChain 1 · eth\.drpc\.org\$[\d,]+\.\d\d$/.test(nets[0]) || !nets[4].endsWith('$0.00')) errors.push('the networks are ' + nets.join(' | '));
  if ((await page.$$('.net-configured button.row')).length !== 5) errors.push('a pre-added network cannot be opened');
  await shoot('networks');
  await back('settings');

  // Security: the passkey needs the password; the phrase shows after it.
  await click('Security');
  await screen('security');
  await page.locator('button[role="switch"][aria-label="Unlock with a passkey"]').click();
  await page.type(`${sheet} input[type="password"]`, 'wrong');
  await click('Turn on the passkey', 'button', sheet);
  await page.waitForSelector(`${sheet} [role="alert"]`);
  await page.locator(`${sheet} input[type="password"]`).fill(password);
  await click('Turn on the passkey', 'button', sheet);
  await page.keyboard.press('Escape');
  await sheetGone();
  // The answer comes after its sheet was closed and another one was opened: that one stays.
  await click('Delete the wallet from this browser');
  await click('I have my recovery phrase', 'label', sheet);
  await page.waitForSelector('button[role="switch"][aria-label="Unlock with a passkey"][aria-checked="true"]');
  await new Promise((done) => setTimeout(done, 300));
  if (!(await page.$(`${sheet} input[type="checkbox"]:checked`))) errors.push('a late answer of the passkey closed the sheet that was opened after it');
  await page.keyboard.press('Escape');
  await sheetGone();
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
  await sheetGone();
  await click('Change the password');
  await fill(['typed in the new opening']);
  await page.waitForSelector('button[role="switch"][aria-label="Unlock with a passkey"][aria-checked="false"]');
  await new Promise((done) => setTimeout(done, 300));
  if ((await page.$eval(fields, (el) => el.value).catch(() => null)) !== 'typed in the new opening') errors.push('a late answer of the password change closed or cleared the sheet that was opened again');
  await page.keyboard.press('Escape');
  await sheetGone();
  await page.locator('button[role="switch"][aria-label="Unlock with a passkey"]').click();
  await page.type(fields, password);
  await click('Turn on the passkey', 'button', sheet);
  await page.waitForSelector('button[role="switch"][aria-label="Unlock with a passkey"][aria-checked="true"]');

  // A sheet that closes while the phrase is looked up shows no phrase when it opens again.
  await click('Show the recovery phrase');
  await page.type(`${sheet} input[type="password"]`, password);
  await click('Show the phrase', 'button', sheet);
  await page.keyboard.press('Escape');
  await sheetGone();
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
  // A site's batch in its own window: the same question as in the sheet.
  const checkApprovalLayout = async (on) => {
    const problem = await on.$eval('.request', (box) => {
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        return rect.height > 0 && rect.top >= 0 && rect.bottom <= innerHeight;
      };
      const network = box.querySelector('.request-site .request-network');
      if (!network?.textContent.includes('Ethereum Mainnet · Chain ID 1') || !network.querySelector('.network-icon') || !visible(network))
        return 'the approval does not show the requested network under the origin';
      const actions = box.querySelector('.request-actions');
      if (!visible(actions) || Math.abs(actions.getBoundingClientRect().bottom - innerHeight) > 1)
        return 'the approval controls are not at the bottom of the viewport';
      const details = box.querySelector('.request-details');
      details.scrollTop = details.scrollHeight;
      const pinned = visible(actions);
      details.scrollTop = 0;
      if (!pinned) return 'scrolling the approval hides the controls';
    });
    if (problem) errors.push(problem);
  };
  await page.bringToFront();
  await click('A site asks to send calls');
  const callsWindow = await (await browser.waitForTarget((t) => t.url().includes('/request.html?kind=calls'), { timeout: 20_000 })).asPage();
  callsWindow.on('pageerror', (e) => errors.push(`request window error: ${e.message}`));
  await callsWindow.waitForSelector('[data-request="calls"] [data-preview="pending"]', { timeout: 10_000 });
  await shoot('site-calls-pending-window', callsWindow);
  await checkApprovalLayout(callsWindow);
  await callsWindow.waitForSelector('[data-preview="done"] ', { timeout: 10_000 });
  if (!(await callsWindow.$('[data-warning="danger"]')) || !(await callsWindow.$('[data-part="delegates"]'))) errors.push("the batch in the request window has no danger warning, or does not say that the address gets the account's code");
  await shoot('site-calls-window', callsWindow);
  await checkApprovalLayout(callsWindow);
  const callsClosed = new Promise((done) => callsWindow.once('close', done));
  await callsWindow.locator('.request .check input').click();
  await callsWindow.locator('.request .btn-primary').click();
  await Promise.race([callsClosed, new Promise((_, fail) => setTimeout(() => fail(new Error('the request window did not close after the network took the batch')), 10_000))]);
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
  await sheetGone();
  if ((await page.$$('[data-screen="sites"] .row')).length !== 2) errors.push('the connect request that Escape refused changed the connected sites');

  // A site's transaction in the sheet: who pays, what it sends, the preview that runs, then ends, the
  // most fee and the data. While the check runs, the yes needs the box.
  const arrive = async (kind) => {
    const h = await browser.newPage();
    await h.goto(`${origin}/gallery.html`);
    await h.evaluate((kind) => chrome.runtime.sendMessage({ type: 'mock-request-arrived', kind }), kind);
    await h.close();
    await page.bringToFront();
  };
  /** What a question of a site's transaction shows, with its checks. `on` is the page, `within` the question's box. */
  const checkSend = async (on, within, kind) => {
    await on.waitForSelector(`${within} [data-request="${kind}"] [data-preview="pending"]`, { visible: true, timeout: 10_000 });
    const shown = await on.$eval(within, (el) => el.textContent);
    for (const part of ['app.example.org', 'Your accounts and your private balance do not pay', 'Checking on the network', 'Network fee≤ $0.42'])
      if (!shown.includes(part)) errors.push(`the ${kind} question does not show "${part}"`);
    if (!(await on.$(`${within} .request .btn-primary[disabled]`))) errors.push(`the ${kind} question takes a yes in one click while its check runs`);
    if (!(await on.$(`${within} .request .check`))) errors.push(`the ${kind} question while its check runs has no box to send it before the check ends`);
    await shoot(`site-${kind}-pending${on === page ? '' : '-window'}`, on);
    await on.waitForSelector(`${within} [data-preview="done"]`, { visible: true, timeout: 10_000 });
    await checkApprovalLayout(on);
    // The lines of the calls show with no click: a call can give a right and change no balance, and its line is then the one sign of it.
    if (await on.$(`${within} details [data-preview="done"]`)) errors.push(`the ${kind} question has the lines of its calls behind a click`);
    const done = await on.$eval(within, (el) => el.textContent);
    // A preview is advice: no screen says that a transaction is safe.
    if (/\bsafe\b/i.test(done)) errors.push(`the ${kind} question says that it is safe`);
    if (!done.includes('An estimate, not a promise')) errors.push(`the ${kind} question does not say that its preview is advice`);
    return done;
  };
  await arrive('transaction');
  const tx = await checkSend(page, sheet, 'transaction');
  for (const part of ['Amount0.05 ETH · $17', 'Lose 0.05 ETH', 'Get 170.4 USDC', 'Data (68 bytes)'])
    if (!tx.includes(part)) errors.push(`the transaction question does not show "${part}"`);
  if (await page.$(`${sheet} [data-warning="danger"]`)) errors.push('the transaction question with no danger shows a danger warning');
  if (await page.$(`${sheet} .request .btn-primary[disabled]`)) errors.push('the transaction question with no warning does not take a yes in one click');
  if (await page.$(`${sheet} .request .check`)) errors.push('the transaction question with no warning still has the box');
  await shoot('site-transaction-top');
  // The data, whole, behind one click: the rest stays.
  await click('Details', 'summary', sheet);
  await click('Data (68 bytes)', 'summary', sheet);
  if ((await page.$eval(`${sheet} [data-part="data"]`, (el) => el.textContent)).length !== 2 + 68 * 2) errors.push('the data of the transaction does not show whole');
  await shoot('site-transaction');
  await click('Send', 'button', sheet);
  await sheetGone();

  // A batch in the sheet: each call, the account's code, and a warning with danger that needs the box.
  await arrive('calls');
  const calls = await checkSend(page, sheet, 'calls');
  for (const part of ['2 calls in one transaction', 'Call 1', 'Call 2', 'Allow 0x', 'to spend unlimited USDC', 'Simple7702Account', 'The address keeps this code'])
    if (!calls.includes(part)) errors.push(`the batch question does not show "${part}"`);
  if (!(await page.$eval(`${sheet} [data-warning="danger"]`, (el) => el.closest('.notice-negative') !== null).catch(() => false))) errors.push('the danger warning of the batch is not in red');
  if (!(await page.$(`${sheet} .request .btn-primary[disabled]`))) errors.push('the batch with a danger warning takes a yes in one click');
  await shoot('site-calls');
  await click('I read the warnings', 'label', sheet);
  await hold();
  await click('Send', 'button', sheet);
  // On its way: the user can close the question, and a lock then asks first.
  await click('Close', 'button', `${sheet} .trio`);
  await sheetGone();
  await back('settings');
  await page.locator('.bar-top button[aria-label="Lock the wallet"]').click();
  await sheetIs('lock');
  await page.waitForSelector(`${sheet} [data-running="sending"]`, { timeout: 10_000 });
  await page.keyboard.press('Escape');
  await sheetGone();
  await page.evaluate(() => window.release());
  await view('Home', 'home');
  await click('Activity', 'label');
  await page.waitForSelector('[data-list="activity"]', { visible: true });
  await page.waitForFunction(() => document.querySelector('[data-list="activity"] .row')?.textContent.includes('Calls for a site'), { timeout: 10_000 }).catch(() => {});
  const sentRows = await page.$$eval('[data-list="activity"] .row', (rows) => rows.slice(0, 2).map((r) => r.textContent));
  if (!sentRows[0]?.includes('app.example.org') || !sentRows[0]?.includes('Calls for a site') || !sentRows[1]?.includes('For a site')) errors.push(`the activity does not show the two transactions of the site first: ${sentRows.join(' | ')}`);
  await view('Settings', 'settings');
  await click('Connected sites');
  await screen('sites');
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

  // A balance that is too small for the amount field: an address gets a very small amount, and
  // "Max" moves all of it. In dollars the field shows nothing of it, and in the token all its digits:
  // eight decimals would cut the last one.
  const dust = '0.000000123';
  await click('Account 1');
  await sheetIs('address');
  await click('Send from this address', 'button', sheet);
  await screen('send');
  await click('Payroll', 'button', '[aria-label="Your addresses"]');
  await page.waitForSelector('.send-rest');
  await typeTokens(dust);
  await click('Review');
  await sheetIs('review');
  await click('Send', 'button', sheet);
  await page.waitForSelector('[data-screen="send-done"]', { timeout: 20_000 });
  await click('Done');
  await screen('home');
  await view('Public addresses', 'public');
  await click('Make private');
  await screen('move');
  await payFrom('Payroll');
  const reviewOff = () => page.$eval('.actions .btn', (el) => el.disabled);
  await page.locator('[data-tool="max"]').click();
  if ((await page.$eval(amountField, (el) => el.value)) !== '0.00' || (await page.$('.amt.bad')) || (await reviewOff())) errors.push('"Max" of a balance that is worth less than a cent does not go to the review');
  await page.locator('[data-tool="flip"]').click();
  await page.waitForSelector('.amt-unit');
  if ((await page.$eval(amountField, (el) => el.value)) !== dust || (await page.$('.amt.bad')) || (await reviewOff())) errors.push(`"Max" of a very small balance shows ${await page.$eval(amountField, (el) => el.value)} in the token`);
  await click('Review');
  await sheetIs('review');
  if (!(await text(`${sheet} [data-sheet="review"]`)).includes(`${dust} DAI`)) errors.push('the review of "Max" of a very small balance does not show all its digits');
  await click('Make private', 'button', sheet);
  await page.waitForSelector('[data-screen="move-done"]', { timeout: 20_000 });
  await click('Done');
  await screen('home');

  // "Max" sends a balance to its last unit. An address gets an amount of 18 decimals, which a
  // JavaScript number cannot hold, and "Max" makes all of it private. Each review and each result
  // shows all its digits, and the address has nothing left: no dust.
  const long = '0.123456789012345678';
  const note = '[aria-label="Not a built-in token"]';
  await click('Send', 'button', '.acts');
  await screen('send');
  await click('Payroll', 'button', '[aria-label="Your addresses"]');
  await page.waitForSelector('.send-rest');
  await page.locator('[data-pick="asset"]').click();
  await sheetIs('asset');
  await click('Ethereum', 'button', 'dialog[open] .chips');
  await page.waitForFunction(() => [...document.querySelectorAll('dialog[open] .row .row-main .row-meta')].every((el) => el.textContent === 'Ethereum'));
  // The row whose title is "Ether": "Ethereum", the network of each row, has the same letters.
  await (await page.evaluateHandle((sheet) => [...document.querySelectorAll(`${sheet} button.row`)].find((row) => row.querySelector('.row-title').textContent === 'Ether'), sheet)).asElement().click();
  await sheetGone();
  if (!(await text('[data-pick="asset"]')).includes('EtherEthereum')) errors.push(`the payment of 18 decimals pays with ${await text('[data-pick="asset"]')}`);
  await typeTokens(long);
  await click('Review');
  await sheetIs('review');
  if (!(await text(`${sheet} [data-sheet="review"]`)).includes(`${long} ETH`)) errors.push('the review of an amount of 18 decimals does not show all its digits');
  if (await page.$(`${sheet} [data-sheet="review"] ${note}`)) errors.push('the review of a built-in token has the mark of a token that is not built in');
  await click('Send', 'button', sheet);
  await page.waitForSelector('[data-screen="send-done"]', { timeout: 20_000 });
  await click('Done');
  await screen('home');
  await view('Public addresses', 'public');
  await click('Make private');
  await screen('move');
  await payFrom('Payroll');
  await page.locator('[data-tool="max"]').click();
  await click('Review');
  await sheetIs('review');
  // The native currency: the address keeps the most fee, exact.
  const maxLong = '0.123333789012345678';
  if (!(await text(`${sheet} [data-sheet="review"]`)).includes(`${maxLong} ETH`)) errors.push(`"Max" of ${long} ETH shows ${await text(`${sheet} .review-amt`)} in its review`);
  await click('Make private', 'button', sheet);
  await page.waitForSelector('[data-screen="move-done"]', { timeout: 20_000 });
  if ((await text('.run-amt')) !== `${maxLong} ETH`) errors.push(`the result of "Max" of ${long} ETH shows ${await text('.run-amt')}`);
  await click('Done');
  await screen('home');
  // What stays is the most fee and no more: "Max" of it cannot pay the fee.
  await view('Public addresses', 'public');
  await click('Make private');
  await screen('move');
  await payFrom('Payroll');
  await page.locator('[data-tool="max"]').click();
  await click('Review');
  await page.waitForSelector('[data-problem]', { timeout: 10_000 });
  if ((await text('[data-problem]')) !== 'There is not enough ETH to pay the network fee.') errors.push(`after "Max", the address has more than the most fee: ${await text('[data-problem]')}`);
  await back('public');
  await view('Home', 'home');

  // A token that is not built in: NFT drops has a "USDC" that is not the real one. Where the user
  // chooses or confirms it, it has a mark and its contract cut short. A built-in token has neither.
  // It has no price, so it has no dollar value.
  const copy = '0x7a3b…7a9b';
  // A dollar value. The mark of USDC is a "$" with no digits.
  const dollarValue = /\$\d/;
  await click('Tokens', 'label');
  await list('tokens');
  const unlisted = await page.$$eval('[data-list="tokens"] .row', (rows, note) => rows.filter((row) => row.querySelector(note)).map((row) => row.textContent), note);
  if (unlisted.length !== 1 || !unlisted[0].includes('USD Coin') || !unlisted[0].includes(copy) || dollarValue.test(unlisted[0])) errors.push(`home marks these tokens as not built in: ${unlisted}`);
  // Only a token of the registry has its icon: the other "USDC" has a letter, so that the two rows do not look the same.
  const drawn = await page.$$eval('[data-list="tokens"] .row', (rows, note) => rows.map((row) => [!!row.querySelector(note), !!row.querySelector('.token-mark img')]), note);
  if (drawn.some(([marked, drawing]) => marked === drawing)) errors.push(`a token that is not listed has an icon, or a listed token has none: ${JSON.stringify(drawn)}`);
  // The row is at the end of the list, behind the dock: the picture shows it in the middle.
  await page.$eval(`[data-list="tokens"] .row:has(${note})`, (row) => row.scrollIntoView({ block: 'center' }));
  await shoot('home-unlisted');
  await click(copy, 'button.row', '[data-list="tokens"]');
  await sheetIs('token');
  const copySheet = await text(`${sheet} .sheet-top`);
  if (!copySheet.includes(copy) || !(await page.$(`${sheet} .sheet-top ${note}`)) || dollarValue.test(await text(sheet))) errors.push(`the sheet of the token that is not built in shows ${copySheet}`);
  await shoot('token-sheet-unlisted');
  await click('Send', 'button', sheet);
  await screen('send');
  await click('Payroll', 'button', '[aria-label="Your addresses"]');
  await page.waitForSelector('.send-rest');
  if (!(await text('[data-pick="source"]')).includes('NFT drops') || !(await text('[data-pick="asset"]')).includes(copy) || !(await page.$(`[data-pick="asset"] ${note}`))) errors.push(`Send from the sheet of the token that is not built in has ${await text('[data-pick="asset"]')}`);
  // The form's token list: the mark on that token only.
  await page.locator('[data-pick="asset"]').click();
  await sheetIs('asset');
  const assetRows = await page.$$eval(`${sheet} .row`, (rows, note) => rows.map((row) => [row.textContent, !!row.querySelector(note)]), note);
  if (assetRows.length !== 2 || assetRows.filter(([, marked]) => marked).length !== 1 || !assetRows.find(([, marked]) => marked)[0].includes(copy) || assetRows.find(([, marked]) => !marked)[0].includes('0x')) errors.push(`the token list of NFT drops is ${JSON.stringify(assetRows)}`);
  await shoot('send-asset-unlisted');
  await page.keyboard.press('Escape');
  await sheetGone();
  // No price: the amount is in the token only. A seventh decimal is not an amount of a token of six.
  if (!(await page.$('.amt-unit')) || (await page.$('[data-tool="flip"]'))) errors.push('the form of a token without a price offers an amount in dollars');
  await page.locator(amountField).fill('1.1234567');
  await page.waitForSelector('.amt.bad');
  if (!(await text('#amount-note')).includes('6 decimals at most')) errors.push(`an amount with too many decimals says "${await text('#amount-note')}"`);
  if (!(await page.$eval('.actions .btn', (el) => el.disabled))) errors.push('the form lets an amount with too many decimals go to the review');
  await page.locator(amountField).fill('1');
  await click('Review');
  await sheetIs('review');
  const copyReview = await text(`${sheet} [data-sheet="review"]`);
  if (!copyReview.includes('1 USDC') || !copyReview.includes(copy) || !(await page.$(`${sheet} .review-amt ${note}`)) || dollarValue.test(await text(`${sheet} .review-amt`))) errors.push(`the review of the token that is not built in shows ${copyReview}`);
  await shoot('send-review-unlisted');
  await click('Show full address', 'button', sheet);
  if (!/^0x[0-9a-f]{40}$/i.test(await text('.recipient-review .mono'))) errors.push('a known address cannot be expanded');
  await click('Shorten address', 'button', sheet);
  await click('Send', 'button', sheet);
  await page.waitForSelector('[data-screen="send-done"]', { timeout: 20_000 });
  if (!(await text('.run')).includes(copy) || !(await page.$(`.run ${note}`))) errors.push('the screen of a payment of the token that is not built in does not show its mark and its contract');
  await shoot('send-done-unlisted');
  await click('See the details');
  await sheetIs('activity');
  const copyDetails = await text(sheet);
  if (!copyDetails.includes(copy) || !(await page.$(`${sheet} ${note}`)) || !(await text(`${sheet} .sheet-top`)).includes('1 USDC') || dollarValue.test(copyDetails)) errors.push(`the details of a payment of the token that is not built in show ${copyDetails}`);
  await page.keyboard.press('Escape');
  await sheetGone();

  // The token of a form goes while the form is open: a payment that runs takes all of it. The form
  // then shows another token, and the amount that the user typed was not for that one.
  // The private balance has Dai on one network only: without it, the form has no Dai to show.
  const payPayroll = async () => {
    await click('Send', 'button', '.acts');
    await screen('send');
    await click('Payroll', 'button', '[aria-label="Your addresses"]');
    await page.waitForSelector('.send-rest');
    await page.locator('[data-pick="asset"]').click();
    await sheetIs('asset');
    await click('Dai', 'button', sheet);
    await sheetGone();
  };
  await payPayroll();
  await page.locator('[data-tool="max"]').click();
  await click('Review');
  await sheetIs('review');
  await hold();
  await click('Send', 'button', sheet);
  await screen('send-running');
  await click('Back to the wallet');
  await screen('home');
  await payPayroll();
  await typeTokens('1');
  const pays = await text('[data-pick="asset"] .row-title');
  await release();
  await page.waitForFunction((pays) => document.querySelector('[data-pick="asset"] .row-title')?.textContent.trim() !== pays, { timeout: 20_000 }, pays);
  const left = await page.$eval(amountField, (el) => el.value);
  if (left !== '') errors.push(`the token of a form went, and the form gives the amount ${left} to ${await text('[data-pick="asset"] .row-title')}`);
  await back();

  // What pays goes out of the list while its review is open. The address of a site that is not
  // connected is in the list only while it has funds, and a payment that runs takes all of them.
  // The second payment must not go on from another source: its "Max" would be all of that one.
  const allOfSite = async () => {
    await click('Send', 'button', '.acts');
    await screen('send');
    await click('Payroll', 'button', '[aria-label="Your addresses"]');
    await page.waitForSelector('.send-rest');
    await payFrom('app.uniswap.org');
    await page.locator('[data-tool="max"]').click();
    await click('Review');
    await sheetIs('review');
  };
  await allOfSite();
  await hold();
  await click('Send', 'button', sheet);
  await screen('send-running');
  await click('Back to the wallet');
  await screen('home');
  await allOfSite();
  await release();
  await page.waitForFunction(() => !document.querySelector('[data-screen="home"] .seg .live'), { timeout: 20_000 });
  await page.waitForFunction(() => !document.querySelector('dialog[open]'), { timeout: 5_000 }).catch(() => errors.push('the review of a payment stays open after its source went out of the list'));
  const stays = await page.$eval(amountField, (el) => el.value);
  if (stays !== '') errors.push(`the source of a form went, and the form gives the amount ${stays} to ${await text('[data-pick="source"] .row-title')}`);
  await back();

  // A lock while a transaction runs asks first. Escape keeps the wallet open; "Lock when it ends"
  // shows on the lock button, can be taken back, and locks after the send.
  const lockButton = () => page.locator('.bar-top button[aria-label*="lock" i]').click();
  await click('Send', 'button', '.acts');
  await screen('send');
  await click('Payroll', 'button', '[aria-label="Your addresses"]');
  await page.waitForSelector('.send-rest');
  await typeTokens('0.01');
  await click('Review');
  await sheetIs('review');
  await hold();
  await click('Send', 'button', sheet);
  await screen('send-running');
  await click('Back to the wallet');
  await screen('home');
  await lockButton();
  await sheetIs('lock');
  await page.waitForSelector(`${sheet} [data-running="sending"]`, { timeout: 10_000 });
  await shoot('lock-asks');
  await page.keyboard.press('Escape');
  await sheetGone();
  if (await page.$('[data-lock="waits"]')) errors.push('the lock waits after its question was closed');
  await lockButton();
  await sheetIs('lock');
  await click('Lock when it ends', 'button', sheet);
  await sheetGone();
  await page.waitForSelector('[data-lock="waits"]');
  await shoot('lock-waits');
  await lockButton();
  await sheetIs('lock');
  await shoot('lock-waits-sheet');
  await click('Keep it open', 'button', sheet);
  await sheetGone();
  await page.waitForFunction(() => !document.querySelector('[data-lock="waits"]'));
  await lockButton();
  await sheetIs('lock');
  await click('Lock when it ends', 'button', sheet);
  await sheetGone();
  await release();
  await screen('unlock');
  await page.locator('input[type="password"]').fill(password);
  await click('Unlock');
  await screen('home');
  if (await page.$('[data-lock="waits"]')) errors.push('the lock still waits after the unlock');
  await view('Settings', 'settings');

  // Step 8a: a network that the user adds, with its RPC. The form, the SDK's refusals in plain
  // words, with the RPC named by its host only, then the network in the list.
  const KEY_IN_URL = 'made-up-key-0123';
  await click('Networks');
  await screen('networks');
  await click('Add a network');
  await screen('add-network');
  // A caution: one line in view, the rest behind "Why?".
  const caution = await text('[data-screen="add-network"] .caution > span');
  if (!caution.includes('public addresses') || !caution.includes('IP address')) errors.push(`unexpected RPC caution: ${caution}`);
  await shoot('add-network');
  /** Fills the network's form (name, chain ID, RPC URL, symbol), adds it, and gives the refusal, or null when the screen closed. */
  const addNetwork = async (chainId, rpcUrl) => {
    const fields = await page.$$('[data-screen="add-network"] input');
    for (const [i, value] of ['Local', chainId, rpcUrl, 'ETH'].entries()) await fields[i].evaluate((el) => (el.value = '')), await fields[i].type(value);
    await click('Add the network');
    const ended = await Promise.race([page.waitForSelector('[data-screen="add-network"] [data-problem]', { visible: true }).then(() => 'refused'), screen('networks').then(() => 'added')]);
    return ended === 'refused' ? text('[data-screen="add-network"] [data-problem]') : null;
  };
  for (const [chainId, url, said] of [
    ['1', `http://127.0.0.1:8545/${KEY_IN_URL}`, 'Chain ID 1 is already in the list: Ethereum Mainnet.'],
    ['31337', `http://rpc.example.com/${KEY_IN_URL}`, 'Not an HTTPS URL: rpc.example.com'],
    ['31337', `https://dead.example.com/${KEY_IN_URL}`, 'dead.example.com did not answer: no answer in 8 s'],
  ]) {
    const refusal = await addNetwork(chainId, url);
    if (refusal !== said) errors.push(`the network's form says "${refusal}", not "${said}"`);
    if (url.includes('rpc.example.com')) await shoot('add-network-refused');
  }
  if ((await addNetwork('31337', `http://127.0.0.1:8545/${KEY_IN_URL}`)) !== null) errors.push('the network was not added');
  const netRows = await page.$$eval('[data-screen="networks"] .row', (rows) => rows.map((row) => row.textContent));
  if (netRows.length !== 6 || !netRows[5].startsWith('LocalChain 31337 · 127.0.0.1:8545')) errors.push(`the networks after the add: ${netRows.join(' | ')}`);
  // Every network opens, regardless of how it was added.
  if ((await page.$$('.net-configured button.row')).length !== 6) errors.push('a network could not be opened');
  await shoot('networks-added');
  await back('settings');

  // A token by its contract, on that network: a refusal, then what the wallet read, with the way back.
  await click('Tokens', 'button.row');
  await screen('tokens');
  if ((await page.$$('[data-screen="tokens"] .row')).length !== 1) errors.push('the list of the tokens that are not built in does not have the sample "USDC"');
  await shoot('tokens');
  await click('Add a token');
  await screen('add-token');
  await shoot('add-token');
  await page.locator('[data-pick="network"]').click();
  await sheetIs('network-list');
  await click('Local', 'button', sheet);
  await sheetGone();
  const contractField = '[data-screen="add-token"] input';
  await page.type(contractField, '0x000000000000000000000000000000000000dead');
  await click('Read the token');
  await page.waitForSelector('[data-screen="add-token"] [data-problem]', { visible: true });
  if ((await text('[data-screen="add-token"] [data-problem]')) !== 'That address is not an ERC-20 token on Local.') errors.push(`the token's form says "${await text('[data-screen="add-token"] [data-problem]')}"`);
  await shoot('add-token-refused');
  const ADDED = `0x${'12'.repeat(20)}`;
  const addedShort = '0x1212…1212';
  const readToken = async () => {
    await page.locator(contractField).fill(ADDED);
    await click('Read the token');
    await page.waitForSelector('[data-added]', { visible: true });
  };
  await readToken();
  const read = await text('[data-added]');
  // "Why?" opens the full reason, and closes again.
  await page.locator('[data-added] .help-link').click();
  await page.waitForSelector('.help-pop:popover-open');
  await shoot('add-token-why');
  await page.locator('[data-added] .help-link').click();
  await page.waitForFunction(() => !document.querySelector('.help-pop:popover-open'));
  for (const part of ['SymbolUSDC', 'Not the built-in USDC', 'Decimals6', 'NetworkLocal', ADDED, 'A built-in token has the symbol USDC too', 'The wallet does not know this token']) if (!read.includes(part)) errors.push(`what the wallet read does not have "${part}": ${read}`);
  if (!(await page.$(`[data-added] ${note}`))) errors.push('what the wallet read has no mark of a token that is not built in');
  await shoot('add-token-read');
  // The way back: the token leaves the list, and the form is there again.
  await click('Remove it');
  await page.waitForFunction(() => !document.querySelector('[data-added]'));
  await readToken();
  await click('Done');
  await screen('tokens');
  if ((await page.$$('[data-screen="tokens"] .row')).length !== 2) errors.push('the list of the tokens does not have the token that the user added');
  await shoot('tokens-added');
  await back('settings');
  await view('Home', 'home');
  await click('Tokens', 'label');
  await list('tokens');
  // Its own row, apart from the real USDC and the other copy, with its amount and no dollar value.
  const coins = await page.$$eval('[data-list="tokens"] .row', (rows) => rows.map((row) => row.textContent).filter((t) => t.includes('USD Coin')));
  const mine = coins.find((t) => t.includes(addedShort));
  if (coins.length !== 3 || !mine?.includes('125.5 USDC') || dollarValue.test(mine)) errors.push(`home's USD Coin rows: ${coins.join(' | ')}`);
  if ((await text('.total-note .help-pop')) !== 'Not in the total: 2 tokens with no price.') errors.push(`the total's note reads "${await text('.total-note .help-pop')}"`);
  await page.$eval(`[data-list="tokens"] .row:has(${note})`, (row) => row.scrollIntoView({ block: 'center' }));
  await shoot('home-added');
  // A network that the user added has no swap and no private balance: the forms do not offer its token.
  for (const [action, name] of [['Swap', 'swap'], ['Make private', 'move']]) {
    if (action === 'Swap') await click('Swap', 'button', '.acts');
    else await page.locator('.dock button[aria-label="Public addresses"]').click(), await screen('public'), await click('Make private', 'button', '.sum');
    await screen(name);
    await payFrom('Account 1');
    await page.locator('[data-pick="asset"]').click();
    await sheetIs('asset');
    if ((await text(sheet)).includes(addedShort)) errors.push(`${action} offers the token of a network that the user added`);
    await page.keyboard.press('Escape');
    await sheetGone();
    await back(action === 'Swap' ? 'home' : 'public');
  }
  await view('Home', 'home');
  // Its sheet: Send only, and its removal, which asks first.
  await click(addedShort, 'button.row', '[data-list="tokens"]');
  await sheetIs('token');
  const acts = await page.$$eval(`${sheet} .sheet-acts button`, (b) => b.map((x) => x.textContent));
  if (acts.join() !== 'Send') errors.push(`the sheet of a token on a network that the user added offers ${acts.join(', ')}`);
  await shoot('token-sheet-added');
  await click('Edit decimals', 'summary', sheet);
  await click('6 decimals', 'button', sheet);
  await page.locator('dialog[open] input[inputmode=numeric]').fill('8');
  await click('Review change', 'button', sheet);
  await sheetIs('confirm-change');
  if (!(await text('[data-sheet="confirm-change"]')).includes('will send 100 USDC')) errors.push('the decimal warning has no transfer example');
  await click('Cancel', 'button', '[data-sheet="confirm-change"]');
  await page.waitForSelector('dialog[open] input[inputmode=numeric]');
  await page.keyboard.press('Escape');
  await click('Remove it from the list', 'button', sheet);
  if (!(await text(`${sheet} [data-part="remove"]`)).includes('The funds stay on the chain')) errors.push('the removal does not say that the funds stay on the chain');
  await shoot('token-remove');
  await click('Remove it', 'button', sheet);
  await sheetGone();
  await page.waitForFunction((c) => ![...document.querySelectorAll('[data-list="tokens"] .row')].some((r) => r.textContent.includes(c)), {}, addedShort);
  // A token that the private balance holds is not offered for removal: it would come back.
  await click('USD Coin', 'button.row', '[data-list="tokens"]');
  await sheetIs('token');
  if (await page.$(`${sheet} [data-part="remove"]`)) errors.push('a built-in token offers its removal');
  await page.keyboard.press('Escape');
  await sheetGone();

  // The network's removal: it says what goes with it.
  await view('Settings', 'settings');
  await click('Networks');
  await screen('networks');
  await click('Local', 'button.row');
  await sheetIs('network');
  const about = await text(`${sheet} [data-sheet="network"]`);
  if (!(await text('dialog[open]')).includes('Local network') || !about.includes('local node')) errors.push('local network classification or privacy message missing');
  if (!about.includes('Reads from127.0.0.1:8545') || netRows[5].includes('$')) errors.push(`the sheet of the added network: ${about}`);
  await shoot('network-sheet');
  await click('Remove the network', 'button', sheet);
  await sheetIs('confirm-change');
  if (!(await text('[data-sheet="confirm-change"]')).includes('funds stay on the chain')) errors.push('missing network removal explanation');
  await click('Remove', 'button', '[data-sheet="confirm-change"]');
  await sheetGone();
  await page.waitForFunction(() => document.querySelectorAll('[data-screen="networks"] .row').length === 5);
  // No page has the URL, with its key: only its host.
  if ((await page.content()).includes(KEY_IN_URL) || JSON.stringify(await page.evaluate(() => ({ ...localStorage }))).includes(KEY_IN_URL)) errors.push('a page or its storage has the URL of the network that the user added');
  await back('settings');

  // The NFTs (step 8b): one row for each NFT on each address that holds it, with its picture, its
  // name, its collection and its holder, and how many of an ERC-1155. A picture is only a
  // `data:image/…` URL in an <img>, and its SVG's script never runs. No dollar value.
  const dialogs = [];
  page.on('dialog', (d) => (dialogs.push(d.message()), void d.dismiss()));
  /** An NFT's row, in the middle of the screen first: a row at the end of the list can be behind the dock. */
  const nftClick = async (name) => {
    await list('nfts');
    await page.$$eval('[data-list="nfts"] button.row', (rows, name) => rows.find((r) => r.textContent.includes(name))?.scrollIntoView({ block: 'center' }), name);
    await click(name, 'button.row');
  };
  await view('Home', 'home');
  await click('NFTs', 'label');
  await list('nfts');
  await page.waitForFunction(() => document.querySelectorAll('[data-list="nfts"] img').length === 4);
  const nftRows = await page.$$eval('[data-list="nfts"] .row', (rows) => rows.map((r) => ({ text: r.textContent, picture: r.querySelector('[data-picture]')?.getAttribute('data-picture') })));
  const nftRow = (name) => nftRows.find((r) => r.text.includes(name));
  if (nftRows.length !== 5) errors.push(`home's NFTs are ${nftRows.map((r) => r.text).join(' | ')}`);
  if (!nftRow('Harbor Day Ticket')?.text.includes('×5') || !nftRow('Harbor Day Ticket')?.text.includes('Harbor Tickets · NFT drops')) errors.push(`the ERC-1155 row: ${nftRow('Harbor Day Ticket')?.text}`);
  if (nftRow('Field Notes #7')?.picture !== 'none') errors.push('the NFT with no image does not show the placeholder');
  if (nftRows.some((r) => dollarValue.test(r.text))) errors.push('a row of an NFT has a dollar value');
  const unexpectedImages = await page.$$eval('[data-screen="home"] img', (imgs) => imgs.flatMap((img) => {
    const src = img.getAttribute('src') ?? '';
    if (src.startsWith('data:image/')) return [];
    // Only bundled network marks can use a file URL. NFT media must stay inline.
    if (img.matches('.network-icon > img') && !img.closest('[data-list="nfts"]') && /^art\/networks\/[a-z0-9-]+\.svg$/.test(src)) return [];
    return [src.slice(0, 40)];
  }));
  if (unexpectedImages.length) errors.push(`unexpected home image sources: ${unexpectedImages.join(' | ')}`);
  if (await page.$('[data-screen="home"] :is(object, iframe, embed)')) errors.push('home has an object, a frame or an embed');
  const cut = await page.evaluate(() => [...document.querySelectorAll('[data-list="nfts"] .row-title')].find((t) => t.textContent.startsWith('The very long name'))?.matches(':is(*)') && [...document.querySelectorAll('[data-list="nfts"] .row-title')].some((t) => t.textContent.startsWith('The very long name') && t.scrollWidth > t.clientWidth));
  if (!cut) errors.push('the long name of an NFT is not cut at the end of its row');
  await shoot('nfts');
  // The eye hides the pictures and the counts, as it hides an amount.
  await page.locator('.balance-toggle').click();
  await page.waitForFunction(() => !document.querySelector('[data-list="nfts"] img'));
  await swept();
  if ((await text('[data-list="nfts"]')).includes('×5')) errors.push('the shut eye shows how many of the ERC-1155');
  await shoot('nfts-hidden');
  await page.locator('.balance-toggle').click();
  await page.waitForFunction(() => document.querySelectorAll('[data-list="nfts"] img').length === 4);
  // The network selector: the NFTs of one network.
  await page.locator('.menu-btn').click();
  await click('Arbitrum', '.menu label');
  await page.waitForFunction(() => document.querySelectorAll('[data-list="nfts"] .row').length === 2 && !document.querySelector(':popover-open'));
  await page.locator('.menu-btn').click();
  await click('All networks', '.menu label');
  await page.waitForFunction(() => document.querySelectorAll('[data-list="nfts"] .row').length === 5 && !document.querySelector(':popover-open'));
  // One NFT in its sheet: the words as text (its name and collection in the head, not again in rows), its holder, the token ID and the contract whole, and that the wallet does not know it.
  await nftClick('Harbor Day Ticket');
  await sheetIs('nft');
  const nftSheet = await text(sheet);
  for (const part of ['Harbor Day Ticket', 'Harbor Tickets', 'NetworkArbitrum One', 'Held byNFT drops · 0x9e3c…b0d4', 'StandardERC-1155', 'How many5', 'Token ID1', 'Contract0x', 'The wallet does not know this NFT', 'Do not open a site that an NFT names'])
    if (!nftSheet.includes(part)) errors.push(`the sheet of an NFT does not show "${part}": ${nftSheet}`);
  if (nftSheet.includes('NameHarbor') || nftSheet.includes('CollectionHarbor')) errors.push(`the sheet of an NFT repeats its head in rows: ${nftSheet}`);
  if (/\bsafe\b/i.test(nftSheet) || dollarValue.test(nftSheet)) errors.push(`the sheet of an NFT says "safe" or has a dollar value: ${nftSheet}`);
  await page.waitForFunction((sheet) => [...document.querySelectorAll(`${sheet} img`)].filter((i) => i.getAttribute('src').startsWith('data:image/')).length === 2, { timeout: 5_000 }, sheet).catch(() => errors.push('the sheet of an NFT does not show its picture'));
  if (await page.$(`${sheet} [data-sheet="nft"] a`)) errors.push('the sheet of an NFT has a link');
  await shoot('nft-sheet');
  // The send: a private address is refused in the form, before any request; more than the address holds too.
  await click('Send', 'button', sheet);
  await screen('send-nft');
  await page.type('[data-screen="send-nft"] input[aria-label="To"]', '0zk1qy8f3mpl0x7vd2c9h4ks6t5wajr8eun3zgq0y2x7lc5v9d4hm6tk8s3pqqqw0fj2ar7ne5zq4yx9lg6cv3dh8mt2ks5pw7fj0ar4ne9zq6yx3lg8cv5dh2mk4x9');
  await page.waitForFunction(() => document.querySelector('[data-screen="send-nft"] .send-hint.bad')?.textContent.includes('An NFT cannot go to a private address.'));
  if (await page.$('[data-screen="send-nft"] ~ .actions button[type="submit"]:not([disabled])')) errors.push('the send of an NFT to a private address can go to its review');
  await shoot('send-nft-private');
  await page.locator('[data-screen="send-nft"] button[aria-label="Change the receiver"]').click();
  const NFT_TO = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
  await page.type('[data-screen="send-nft"] input[aria-label="To"]', NFT_TO);
  await page.locator('[data-screen="send-nft"] input[name="count"]').fill('6');
  await page.waitForFunction(() => document.querySelector('[data-screen="send-nft"] .field-note-bad')?.textContent === 'NFT drops holds 5.');
  await page.locator('[data-screen="send-nft"] input[name="count"]').fill('2');
  await shoot('send-nft');
  await click('Review');
  await sheetIs('review-nft');
  const nftReview = await text(sheet);
  for (const part of ['Harbor Day Ticket', '2 of 5', `To${NFT_TO}`, 'FromNFT drops · Arbitrum', 'Network fee≤ $0.42', 'Send'])
    if (!nftReview.includes(part)) errors.push(`the review of an NFT's send does not show "${part}": ${nftReview}`);
  await shoot('send-nft-review');
  await click('Send', 'button', sheet);
  await screen('nft-done');
  await shoot('send-nft-done');
  await click('Done');
  await screen('home');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-list="nfts"] .row')].some((r) => r.textContent.includes('Harbor Day Ticket') && r.textContent.includes('×3')));
  // Its row in the activity: the NFT and the receiver, with no dollar value; the forms never offer the receiver or the contract.
  await click('Activity', 'label');
  await list('activity');
  const sentRow = await page.$$eval('[data-list="activity"] .row', (rows) => rows.map((r) => r.textContent).find((t) => t.includes('Harbor Tickets #1')));
  if (!sentRow?.includes('NFT sent to 0x5aAe…eAed') || !sentRow.includes('−2') || dollarValue.test(sentRow)) errors.push(`the activity's row of the sent NFT: ${sentRow}`);
  await click('Harbor Tickets #1', 'button.row');
  await sheetIs('activity');
  const sentSheet = await text(sheet);
  for (const part of ['NFT sent', 'NFTHarbor Tickets #1', 'How many2', 'Token ID1', 'Contract0x', `To0x5aAe…eAed`, 'The chain shows'])
    if (!sentSheet.includes(part)) errors.push(`the details of a sent NFT do not show "${part}": ${sentSheet}`);
  if (dollarValue.test(sentSheet)) errors.push(`the details of a sent NFT have a dollar value: ${sentSheet}`);
  await shoot('activity-nft');
  await page.keyboard.press('Escape');
  await sheetGone();
  await click('Send', 'button', '.acts');
  await screen('send');
  if ((await text('[data-screen="send"]')).includes('0x5aAe')) errors.push("the Send form offers the receiver of an NFT's send");
  await back();
  // An NFT that a site's address holds: its sheet shows it and its holder, and "Send" is not available yet.
  await click('NFTs', 'label');
  await list('nfts');
  await nftClick('Pool position #4021');
  await sheetIs('nft');
  if (!(await text(sheet)).includes('Held byapp.uniswap.org')) errors.push(`the sheet of a site's NFT: ${await text(sheet)}`);
  await click('Send', 'button', sheet);
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent === 'Sends of an NFT from the address of a site are not available yet.', { timeout: 5_000 }).catch(() => errors.push("the send of a site's NFT gives no toast"));
  await page.keyboard.press('Escape');
  await sheetGone();
  // The hide asks first, and says what it does.
  await nftClick('Field Notes #7');
  await sheetIs('nft');
  await click('Hide it from the list', 'button', sheet);
  if (!(await text(`${sheet} [data-part="hide"]`)).includes('The NFT stays on the chain, at the same address.')) errors.push('the hide does not say that the NFT stays on the chain');
  await shoot('nft-hide');
  await click('Hide it', 'button', `${sheet} [data-part="hide"]`);
  await sheetGone();
  await page.waitForFunction(() => ![...document.querySelectorAll('[data-list="nfts"] .row')].some((r) => r.textContent.includes('Field Notes')));
  // The add: by its contract and its token ID, with a refusal, what the wallet read, and the way back.
  await click('Add an NFT');
  await screen('add-nft');
  await shoot('add-nft');
  await page.type('[data-screen="add-nft"] input[name="contract"]', '0x000000000000000000000000000000000000dead');
  await page.type('[data-screen="add-nft"] input[name="tokenId"]', '1');
  await click('Read the NFT');
  await page.waitForSelector('[data-screen="add-nft"] [data-problem]', { visible: true });
  if ((await text('[data-screen="add-nft"] [data-problem]')) !== 'That address is not an ERC-721 or ERC-1155 contract on Ethereum.') errors.push(`the NFT's form says "${await text('[data-screen="add-nft"] [data-problem]')}"`);
  await shoot('add-nft-refused');
  const ART = `0x${'34'.repeat(20)}`;
  await page.locator('[data-screen="add-nft"] input[name="contract"]').fill(ART);
  await page.locator('[data-screen="add-nft"] input[name="tokenId"]').fill('9');
  await click('Read the NFT');
  await page.waitForSelector('[data-added]', { visible: true });
  const readNft = await text('[data-added]');
  for (const part of ['Added Art #9', 'Added Art', 'NetworkEthereum Mainnet', 'Held byAccount 1', 'StandardERC-721', 'Token ID9', ART, 'The wallet does not know this NFT']) if (!readNft.includes(part)) errors.push(`what the wallet read of the NFT does not have "${part}": ${readNft}`);
  await shoot('add-nft-read');
  await click('Hide it');
  await page.waitForFunction(() => !document.querySelector('[data-added]'));
  await back();
  if ((await text('[data-list="nfts"]')).includes('Added Art')) errors.push('the NFT that the form took back is in the list');
  // With no NFT: the empty state. Another page of the extension writes the wallet, as the mock's storage is the wallet.
  const writer = await browser.newPage();
  await writer.goto(`${origin}/gallery.html`);
  const keptNfts = await writer.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('ender.mock.v13'));
    localStorage.setItem('ender.mock.v13', JSON.stringify({ ...saved, nfts: [] }));
    return saved.nfts;
  });
  await page.bringToFront();
  await page.waitForSelector('[data-list="nfts"] .list-note', { visible: true });
  await shoot('nfts-empty');
  await writer.evaluate((nfts) => localStorage.setItem('ender.mock.v13', JSON.stringify({ ...JSON.parse(localStorage.getItem('ender.mock.v13')), nfts })), keptNfts);
  await page.waitForFunction(() => document.querySelectorAll('[data-list="nfts"] .row').length === 4);
  if (dialogs.length) errors.push(`a dialog opened: ${dialogs.join(' | ')}`);
  await click('Tokens', 'label');

  // The notifications. The reads of the private balance are a button in the top bar, with its sheet:
  // home has no bar and no box for them. The mock reads no network, so the walk stores the reads.
  const scanOf = (network, status, more = {}) => ({ network, status, progress: 0, error: null, retry: true, history: null, ...more });
  const reads = async (scans) => {
    await writer.evaluate((scans) => localStorage.setItem('ender.mock.v13', JSON.stringify({ ...JSON.parse(localStorage.getItem('ender.mock.v13')), scans })), scans);
    await page.bringToFront();
  };
  const notes = `${sheet} [data-sheet="notifications"]`;
  const openNotes = async () => {
    await page.locator('[data-notes]').click();
    await sheetIs('notifications');
  };
  const closeNotes = async () => {
    await page.locator(`${sheet} button[aria-label="Close"]`).click();
    await sheetGone();
  };
  if (await page.$('[data-notes]')) errors.push('the notifications button shows with nothing to say');
  // A read that runs is silent: a ring on the button, and no dot.
  await reads([scanOf('ethereum', 'scanning', { progress: 0.58 }), scanOf('arbitrum', 'waiting')]);
  await page.waitForSelector('[data-notes="reading"] .bell-ring', { visible: true });
  if (await page.$('[data-notes] .bell-dot')) errors.push('a read that runs has the dot of a failure');
  if (await page.$('[data-screen="home"] [role="progressbar"], [data-screen="home"] .notice')) errors.push('home shows the read of the private balance');
  await shoot('home-reading');
  await openNotes();
  const running = await text(notes);
  for (const part of ['Ethereum', 'Reading the private balance · 58%', 'Arbitrum', 'Updating private balance…']) {
    if (!running.includes(part)) errors.push(`the notifications do not say "${part}": ${running}`);
  }
  if (running.includes('Try now')) errors.push('a read that runs has "Try now"');
  await shoot('notifications-reading');
  // A read that failed, while the sheet is open: the reason, that the wallet tries again, and a way to try now. It is first.
  await reads([scanOf('arbitrum', 'scanning', { progress: 0.2 }), scanOf('ethereum', 'failed', { error: 'The scan did not finish.' })]);
  await page.waitForSelector(`${notes} [data-note="failed"]`);
  if ((await page.$eval(`${notes} li`, (li) => li.dataset.note)) !== 'failed') errors.push('the read that failed is not first in the notifications');
  const failed = await text(`${notes} [data-note="failed"]`);
  if (!failed.includes('The private balance did not load. The scan did not finish. The wallet tries again.') || !failed.includes('Try now')) errors.push(`the read that failed says: ${failed}`);
  await shoot('notifications-failed');
  await click('Try now', 'button', sheet);
  await closeNotes();
  // On home: the dot on the button, and still no box.
  await page.waitForSelector('[data-notes="failed"] .bell-dot', { visible: true });
  if (await page.$('[data-screen="home"] .notice')) errors.push('home shows the read that failed');
  await shoot('home-read-failed');
  // A failure of the wallet itself: one line for all the networks, and no retry to offer.
  await reads(['ethereum', 'arbitrum'].map((n) => scanOf(n, 'failed', { error: 'The engine did not start.', retry: false })));
  await openNotes();
  await page.waitForFunction((notes) => document.querySelector(notes)?.textContent.includes('The engine did not start.'), {}, notes);
  const own = await text(notes);
  if ((await page.$$(`${notes} li`)).length !== 1 || own.includes('Try now') || own.includes('tries again')) errors.push(`the wallet's own failure says: ${own}`);
  // The last read ends while the sheet is open: the sheet says so, and the button is gone.
  await reads(undefined);
  await page.waitForFunction(() => !document.querySelector('[data-notes]'));
  if (!(await text(notes)).includes('each private balance is read')) errors.push(`with nothing to say, the notifications say: ${await text(notes)}`);
  await closeNotes();

  // Private funds that proof of innocence refused: a section of their own below the tokens, and a
  // line in the token's sheet. No total counts them. The sample has none, so the walk stores one.
  if (await page.$('[data-blocked]')) errors.push('home shows blocked funds, and the wallet has none');
  const unblocked = await totalText();
  await writer.evaluate(() => localStorage.setItem('ender.mock.v13', JSON.stringify({ ...JSON.parse(localStorage.getItem('ender.mock.v13')), blocked: [{ network: 'ethereum', token: null, amount: '0.5' }] })));
  await page.bringToFront();
  await page.waitForSelector('[data-screen="home"] [data-blocked] .row');
  const blockedText = await text('[data-screen="home"] [data-blocked]');
  for (const part of ['Blocked', 'Ether', '0.5', 'Proof of innocence refused it']) if (!blockedText.includes(part)) errors.push(`the blocked funds on home do not say "${part}": ${blockedText}`);
  if ((await totalText()) !== unblocked) errors.push(`the total counts the blocked funds: ${unblocked} became ${await totalText()}`);
  if (await page.$('[data-blocked] button.row')) errors.push('a row of blocked funds opens something');
  await page.$eval('[data-screen="home"] [data-blocked]', (el) => el.scrollIntoView({ block: 'center' }));
  await shoot('home-blocked');
  // The "?" is at the end of a long list. With no room below it (here it is just above the dock), its words open above it.
  await page.$eval('[data-blocked] .help-btn', (button) => {
    const scrolls = (el) => el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY);
    let box = button.parentElement;
    while (box && !scrolls(box)) box = box.parentElement;
    (box ?? document.scrollingElement).scrollBy(0, button.getBoundingClientRect().bottom - document.querySelector('.dock').getBoundingClientRect().top + 12);
  });
  await page.locator('[data-blocked] .help-btn').click();
  await page.waitForSelector('[data-blocked] .help-pop:popover-open');
  if (!(await text('[data-blocked] .help-pop')).includes('They can only go back to the public address that made them private.')) errors.push(`the help of the blocked funds says: ${await text('[data-blocked] .help-pop')}`);
  const pop = await page.$eval('[data-blocked] .help-pop', (el) => ({ top: el.getBoundingClientRect().top, bottom: el.getBoundingClientRect().bottom, screen: innerHeight }));
  if (pop.top < 0 || pop.bottom > pop.screen) errors.push(`the help of the blocked funds opens out of the screen: ${JSON.stringify(pop)}`);
  await shoot('home-blocked-help');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector(':popover-open'));
  await click('Ether', 'button.row', '[data-list="tokens"]');
  await sheetIs('group');
  await click('Ether', 'button.row', sheet);
  await sheetIs('token');
  const blockedLine = await text(`${sheet} [data-blocked]`);
  if (!blockedLine.includes('Blocked') || !blockedLine.includes('0.5')) errors.push(`the sheet of the token says of its blocked funds: ${blockedLine}`);
  await shoot('token-sheet-blocked');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('dialog[open] [data-sheet="token"]'));
  await page.keyboard.press('Escape');
  await sheetGone();
  await writer.evaluate(() => localStorage.setItem('ender.mock.v13', JSON.stringify({ ...JSON.parse(localStorage.getItem('ender.mock.v13')), blocked: undefined })));
  await page.bringToFront();
  await page.waitForFunction(() => !document.querySelector('[data-blocked]'));

  // The icon of a site, in a list of the sites that the user connected: an image that the wallet made,
  // in an <img>. Without one, the sigil of the site's address. The mock reads no site, so the walk stores
  // one. The walk disconnected its sites and moved their funds: it connects the first one again, for its row.
  const siteIcon = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='7' fill='%23e8590c'/%3E%3Ccircle cx='16' cy='16' r='7' fill='%23fff'/%3E%3C/svg%3E";
  /** Stores the first site as connected or not, with or without an icon. Returns its host. */
  const firstSite = async (connected, icon) => {
    const host = await writer.evaluate(
      (connected, icon) => {
        const saved = JSON.parse(localStorage.getItem('ender.mock.v13'));
        const sites = saved.sites.map((s, i) => (i === 0 ? { ...s, connected } : s));
        localStorage.setItem('ender.mock.v13', JSON.stringify({ ...saved, sites, siteIcons: icon ? { [sites[0].origin]: icon } : undefined }));
        return new URL(sites[0].origin).host;
      },
      connected,
      icon,
    );
    await page.bringToFront();
    return host;
  };
  /** What the rows of a site show in the public addresses: `sigil`, or the address of the icon's image. */
  const marksOf = (host) => page.$$eval('[data-screen="public"] .row', (rows, host) => rows.filter((row) => row.textContent.includes(host)).map((row) => (row.querySelector('.sigil') ? 'sigil' : (row.querySelector('[data-site-icon] img')?.getAttribute('src') ?? 'none'))), host);
  const iconHost = await firstSite(true, null);
  await view('Public addresses', 'public');
  await page.waitForFunction((host) => [...document.querySelectorAll('[data-screen="public"] .row')].some((row) => row.textContent.includes(host)), {}, iconHost);
  if (JSON.stringify(await marksOf(iconHost)) !== '["sigil"]' || (await page.$('[data-site-icon]'))) errors.push(`a site with no icon shows: ${JSON.stringify(await marksOf(iconHost))}`);
  // The site's page names an icon at its next connect: the row of the site shows it, and no other row.
  await firstSite(false, siteIcon);
  await page.waitForFunction((host) => ![...document.querySelectorAll('[data-screen="public"] .row')].some((row) => row.textContent.includes(host)), {}, iconHost);
  await firstSite(true, siteIcon);
  await page.waitForSelector('[data-screen="public"] [data-site-icon] img', { visible: true });
  if (JSON.stringify(await marksOf(iconHost)) !== JSON.stringify([siteIcon]) || (await page.$$('[data-site-icon]')).length !== 1) errors.push(`the site with an icon shows: ${JSON.stringify(await marksOf(iconHost))}`);
  if (!(await page.$eval('[data-screen="public"] [data-site-icon] img', (image) => image.naturalWidth > 0))) errors.push("the site's icon did not load as an image");
  await shoot('public-site-icon');
  await writer.close();
  await view('Settings', 'settings');

  // The end of the wallet on this browser: the setup starts again.
  await click('Security');
  await screen('security');
  await click('Delete the wallet from this browser');
  await click('I have my recovery phrase', 'label', sheet);
  await click('Delete the wallet', 'button', sheet);
  await screen('welcome');

  if (await page.evaluate(() => localStorage.getItem('ender.autoPalette'))) errors.push('A deleted wallet retained its generated palette');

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
