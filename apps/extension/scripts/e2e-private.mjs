// A check of the real build's make private, in Chromium, on a local fork of Sepolia: no real funds,
// and no transaction on a real network.
//   CHROME=<a Chromium or Chrome for Testing binary> bun run e2e:private
//
// It starts `anvil --fork-url <SEPOLIA_RPC>` on port 18546 (anvil must be on the PATH; SEPOLIA_RPC
// from the environment or `.env`), and builds the wallet into `.cache/dist-fork` with Sepolia's RPC
// on the fork, a closed port for the other mainnets (their scans fail at once, so Sepolia's runs
// first and alone), and no proof-of-innocence checks (`ENDER_FORK=1`: no aggregator watches a
// fork). The wallet is a new one, with a new random phrase at each run, and a password. Its first
// address gets ETH and WETH on the fork. Then, in the side panel, as a user does: 0.01 ETH made
// private (one transaction), a check that fails, the toast of make public, 0.02 WETH made private
// (an approve of exactly that amount, then the shield, each with its own review; the page closes
// while the approve waits for a block, and a new page finds the next step), "Max" of ETH, and the
// activity before and after a lock. The amounts are read from the fork and from the core's state.
//
// RAILGUN's Squid still gives the history: a real RAILGUN event on Sepolia after the fork's block can
// make the fork's merkletree wrong. Run it again then.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HDNodeWallet, Interface, JsonRpcProvider, formatUnits, parseEther, parseUnits } from 'ethers';
import puppeteer from 'puppeteer-core';

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(app, '.cache', 'dist-fork');
const profile = join(app, '.cache', 'e2e-private-profile');
const shots = join(app, '.cache', 'e2e-private-shots');
const env = {};
if (existsSync(join(app, '.env'))) {
  for (const line of readFileSync(join(app, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2];
  }
}
// The upstream has a key: it goes to anvil and to nothing else, and no line of this check prints it.
const upstream = process.env.SEPOLIA_RPC ?? env.SEPOLIA_RPC;
if (!process.env.CHROME || !upstream) throw new Error('Set CHROME, and SEPOLIA_RPC in apps/extension/.env.');

const CHAIN_ID = 11155111;
const FORK_PORT = 18546;
const FORK = `http://127.0.0.1:${FORK_PORT}`;
const WETH = '0xfff9976782d46cc05630d1f6ebab18b2324d6b14';
const PASSWORD = 'a long e2e private password 3';
/** The first read of Sepolia's private balance can take minutes. */
const SCAN_MINUTES = 15;
const t0 = Date.now();
const log = (line) => console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s ${line}`);
const errors = [];
const coreLog = [];
const check = (ok, message) => {
  if (!ok) errors.push(message);
};
rmSync(profile, { recursive: true, force: true });
rmSync(shots, { recursive: true, force: true });
mkdirSync(shots, { recursive: true });

const anvil = spawn(process.env.ANVIL ?? 'anvil', ['--fork-url', upstream, '--port', String(FORK_PORT), '--chain-id', String(CHAIN_ID), '--silent'], { stdio: 'ignore' });
const fork = new JsonRpcProvider(FORK, CHAIN_ID, { staticNetwork: true, cacheTimeout: -1 });
const rpc = (method, params = []) => fork.send(method, params);
let browser;
const ERC20 = new Interface(['function balanceOf(address) view returns (uint256)', 'function allowance(address, address) view returns (uint256)']);
const wethOf = async (owner) => BigInt(await fork.call({ to: WETH, data: ERC20.encodeFunctionData('balanceOf', [owner]) }));
const allowanceOf = async (owner, spender) => BigInt(await fork.call({ to: WETH, data: ERC20.encodeFunctionData('allowance', [owner, spender]) }));
const ethOf = (address) => fork.getBalance(address);
/** What the chain took for a transaction: gas used × the price paid. */
const feeOf = async (hash) => {
  for (let i = 0; i < 100; i++) {
    const r = await fork.getTransactionReceipt(hash);
    if (r) return r.gasUsed * r.gasPrice;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`the fork gave no receipt for ${hash}`);
};
/** Whole tokens as base units. */
const units = (text, decimals = 18) => parseUnits(text, decimals);

try {
  for (let i = 0; ; i++) {
    try {
      log(`fork at block ${await fork.getBlockNumber()}`);
      break;
    } catch (e) {
      if (i > 600) throw new Error(`the fork did not start: ${e?.message ?? e}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  const closed = 'http://127.0.0.1:9';
  const built = spawnSync('bun', ['scripts/build.mjs'], {
    cwd: app,
    env: { ...process.env, DIST: dist, SEPOLIA_RPC: FORK, ETHEREUM_RPC: closed, ARBITRUM_RPC: closed, POLYGON_RPC: closed, ENDER_FORK: '1' },
    stdio: 'inherit',
    shell: true,
  });
  if (built.status !== 0) throw new Error('the build failed');

  browser = await puppeteer.launch({
    executablePath: process.env.CHROME,
    headless: true,
    userDataDir: profile,
    protocolTimeout: 900_000,
    args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, '--no-first-run'],
  });
  const worker = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('background.js'), { timeout: 20_000 });
  const origin = `chrome-extension://${new URL(worker.url()).host}`;
  const core = await (await browser.waitForTarget((t) => t.url().endsWith('/offscreen.html'), { timeout: 20_000 })).asPage();
  // As in `e2e.mjs`: RAILGUN's engine starts its proof-of-innocence refresh with no `await`, and a
  // lock that stops it is an unhandled rejection of the engine's own. The check logs that one.
  core.on('pageerror', (e) => (e.message === 'Failed to refresh POIs' ? log(`the engine: ${e.message}`) : errors.push(`core page error: ${e.message}`)));
  core.on('console', (m) => coreLog.push(`${((Date.now() - t0) / 1000).toFixed(1)}s ${m.type()} ${m.text().slice(0, 300)}`));

  /** A side panel's page in a tab. No passkey here: the check uses the password only. */
  const open = async () => {
    const p = await browser.newPage();
    await p.setViewport({ width: 360, height: 720 });
    p.on('pageerror', (e) => errors.push(`page error: ${e.message}`));
    p.on('console', (m) => m.type() === 'error' && errors.push(`console error: ${m.text()}`));
    await p.goto(`${origin}/sidepanel.html`);
    return p;
  };
  let page = await open();

  const screen = (name, timeout = 30_000) => page.waitForSelector(`[data-screen="${name}"]`, { visible: true, timeout });
  const sheet = 'dialog[open]';
  const sheetIs = (name, timeout = 30_000) => page.waitForSelector(`${sheet} [data-sheet="${name}"]`, { visible: true, timeout });
  const sheetGone = () => page.waitForFunction(() => !document.querySelector('dialog[open]'));
  const text = (selector) => page.$eval(selector, (el) => el.textContent.trim()).catch(() => null);
  /** A click on the control that shows `text`, inside `within`, when it can be used and has stopped moving. */
  const click = async (label, tag = 'button', within = 'body') => {
    const found = await page.waitForFunction(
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
  /** Pictures in both themes. `at`: a part of a long view that must be in the picture. */
  const shoot = async (name, at) => {
    if (at) await page.$eval(at, (el) => el.scrollIntoView({ block: 'center' })).catch(() => {});
    for (const theme of ['light', 'dark']) {
      await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }]);
      await new Promise((done) => setTimeout(done, 250));
      await page.screenshot({ path: join(shots, `${name}-${theme}.png`) });
    }
  };
  /** Every state that the core sends to a page, from a port of its own, as a screen has them. */
  const states = () =>
    page.evaluate(
      () =>
        new Promise((done) => {
          const port = chrome.runtime.connect({ name: 'ender-core' });
          const got = {};
          port.onMessage.addListener((msg) => {
            if (msg.type === 'state') got[msg.service] = msg.state;
          });
          setTimeout(() => {
            port.disconnect();
            done(got);
          }, 400);
        }),
    );
  /** Waits until `f` gives a value that is not false, for `ms`. */
  const until = async (f, ms) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 1_000))) {
      const v = await f();
      if (v) return v;
    }
    return false;
  };
  /** The private WETH of Sepolia that can be spent, in base units, as the core gives it to the pages. */
  const privateWeth = async () =>
    ((await states()).balances?.balances ?? []).filter((b) => b.network === 'sepolia' && b.token === WETH && b.bucket === 'Spendable').reduce((sum, b) => sum + BigInt(b.raw), 0n);
  /** Waits until the private WETH is `want`. */
  const privateIs = async (want, what) => {
    const ok = await until(async () => (await privateWeth()) === want, 5 * 60_000);
    check(ok, `${what}: the private balance has ${formatUnits(await privateWeth(), 18)} WETH, not ${formatUnits(want, 18)}`);
  };
  /** Home's activity: the transaction that runs is at its top. */
  const activityTab = () => page.$$eval('label', (labels) => labels.find((l) => l.textContent.trim() === 'Activity')?.click());
  /** The newest record of the core, and its hash. */
  const newest = async () => (await states()).send?.transactions?.[0];

  // A new wallet, with a new phrase. The check reads the phrase from the screen, as a user does.
  await screen('welcome');
  await click('Create a new wallet');
  await screen('phrase');
  const phrase = (await page.$$eval('.words li', (items) => items.map((li) => li.textContent))).join(' ');
  await click('I wrote the words down', 'label');
  await click('Continue');
  await screen('password');
  await page.type('input[autocomplete="new-password"]', PASSWORD);
  await page.keyboard.press('Tab');
  await page.keyboard.type(PASSWORD);
  await click('Create the wallet');
  await screen('quick');
  await click('Not now');
  await screen('home');
  const me = HDNodeWallet.fromPhrase(phrase, undefined, "m/44'/60'/0'/0/0").connect(fork);
  const address = me.address.toLowerCase();
  log(`a new wallet: ${address}`);

  // ETH and WETH on the fork only: 1 ETH, of which the address wraps 0.05.
  await rpc('anvil_setBalance', [me.address, `0x${parseEther('1').toString(16)}`]);
  await (await me.sendTransaction({ to: WETH, value: parseEther('0.05'), data: '0xd0e30db0' })).wait();
  check((await wethOf(me.address)) === parseEther('0.05'), 'the address did not get 0.05 WETH on the fork');

  // The first read of the private balance of Sepolia. The mainnets fail at once (a closed port).
  const scanned = await until(async () => {
    const scan = (await states()).balances?.scans?.find((x) => x.network === 'sepolia');
    return scan?.status === 'done' || scan?.status === 'error' ? scan : false;
  }, SCAN_MINUTES * 60_000);
  if (scanned?.status !== 'done') throw new Error(`the read of Sepolia's private balance did not end: ${JSON.stringify(scanned)}`);
  log('Sepolia is read');
  const book = (await states()).accounts?.accounts ?? [];
  check(book[0]?.address === address, `the first address of the book is ${book[0]?.address}, not the phrase's index 0`);
  /** Waits until the public balances that the pages get have `raw` of a token (null: ETH) at the address, as on the fork. */
  const publicIs = async (token, raw) => {
    const ok = await until(async () => {
      const rows = (await states()).publicBalances?.balances ?? [];
      return rows.some((b) => b.network === 'sepolia' && b.token === token && b.address === address && b.raw === raw.toString());
    }, 3 * 60_000);
    if (!ok) throw new Error(`the public balances do not show ${raw} of ${token ?? 'ETH'} a few minutes after the fork has it`);
  };
  // The funds came after the unlock's read: the read again, as a screen asks for it.
  await page.evaluate(
    () =>
      new Promise((done) => {
        const port = chrome.runtime.connect({ name: 'ender-core' });
        port.onMessage.addListener((msg) => msg.type === 'result' && (port.disconnect(), done()));
        port.postMessage({ type: 'call', id: 1, service: 'publicBalances', action: 'refresh', args: [] });
      }),
  );
  await publicIs(WETH, parseEther('0.05'));

  /** The form of a make private from Account 1, with the asset whose title is `asset` on Sepolia, and `amount` in the token (or "Max"). */
  const moveForm = async (asset, amount) => {
    await page.locator('.dock button[aria-label="Public addresses"]').click();
    await screen('public');
    await click('Make private');
    await screen('move');
    await page.locator('[data-pick="asset"]').click();
    await sheetIs('asset');
    // Only Sepolia has funds on the fork.
    await click(asset, 'button.row', sheet);
    await sheetGone();
    if (amount === 'Max') return page.locator('[data-tool="max"]').click();
    if (!(await page.$('.amt-unit'))) await page.locator('[data-tool="flip"]').click();
    await page.waitForSelector('.amt-unit');
    await page.locator('input[inputmode="decimal"]').fill(amount);
  };
  const review = `${sheet} [data-sheet="review"]`;
  const toReview = async () => {
    await click('Review');
    await page.waitForSelector(`${review}, [data-problem], .toast`, { visible: true, timeout: 120_000 });
    if (!(await page.$(review))) throw new Error(`the review did not open: "${await text('[data-problem]') ?? await text('.toast')}"`);
    return text(review);
  };
  /** The lines of a review, by name. */
  const line = (shown, name) => new RegExp(`${name}([^A-Z]+?)(?=[A-Z]|$)`).exec(shown ?? '')?.[1]?.trim() ?? null;
  const feeIn = (shown) => /Network feeAt most ([\d.]+) ETH · \S*\$/.exec(shown ?? '')?.[1] ?? null;
  /** Confirms a review, and waits for the result screen. Gives the newest record. */
  const confirm = async (label, name) => {
    await click(label, 'button', sheet);
    await screen('move-running');
    await shoot(`${name}-running`);
    await screen('move-done', 120_000).catch(async () => {
      throw new Error(`${name} did not end in a block: the screen says "${await text('.run')}"`);
    });
    await shoot(`${name}-done`);
    return newest();
  };

  // 1. 0.01 ETH: one transaction. The review shows RAILGUN's fee, what arrives, and the most fee in
  // ETH and in dollars before the confirmation. On the fork the address pays the amount and the fee.
  let eth = await ethOf(me.address);
  await moveForm('Sepolia Ether', '0.01');
  const ethShown = await toReview();
  await shoot('shield-eth-review');
  const ethFee = feeIn(ethShown);
  check(ethShown.startsWith('0.01 ETH') && ethShown.includes('RAILGUN fee0.000025 ETH') && ethShown.includes('Arrives private0.009975 ETH') && !!ethFee, `the review of 0.01 ETH shows: ${ethShown}`);
  check(ethShown.includes(`FromAccount 1 · ${address.slice(0, 6)}`), `the review does not name the address that pays: ${ethShown}`);
  check(!ethShown.includes('takes 2 transactions'), 'the review of the native currency says that it takes more than one transaction');
  let record = await confirm('Make private', 'shield-eth');
  check(record?.kind === 'shield' && record.status === 'confirmed', `the record of the ETH shield: ${JSON.stringify(record)}`);
  let paid = await feeOf(record.hash);
  check((await ethOf(me.address)) === eth - units('0.01') - paid, 'the address did not pay exactly 0.01 ETH and the fee');
  check(!!ethFee && paid <= units(ethFee), `the chain took ${paid} wei, more than the review's ${ethFee} ETH`);
  await click('Done');
  await screen('home');
  await privateIs(units('0.009975'), 'after 0.01 ETH');
  log('0.01 ETH is private');

  // 2. A check that fails shows the SDK's message in the form, and nothing is sent; make public is
  // not connected, and says so in a toast.
  const nonce = await fork.getTransactionCount(me.address);
  eth = await ethOf(me.address);
  await publicIs(null, eth);
  await moveForm('Sepolia Ether', formatUnits(eth, 18));
  await click('Review');
  await page.waitForSelector('[data-problem]', { timeout: 120_000 });
  check((await text('[data-problem]'))?.startsWith('There is not enough ETH for the amount and the network fee.'), `the whole balance says: ${await text('[data-problem]')}`);
  await shoot('shield-refused');
  await click('Make public', 'label');
  await page.waitForSelector('[data-pick="source"]');
  await page.locator('input[inputmode="decimal"]').fill('0.001');
  await click('Review');
  await page.waitForSelector('.toast[role="alert"]', { timeout: 30_000 });
  check((await text('.toast')) === 'Making funds public is not available yet.', `the toast of make public says "${await text('.toast')}"`);
  await page.click('.toast');
  await page.locator('button[aria-label="Back"]').click();
  await screen('public');
  check((await fork.getTransactionCount(me.address)) === nonce, 'a refused check sent a transaction');

  // 3. 0.02 WETH: an approve of exactly that amount, then the shield, each confirmed with its own
  // fee. The first review says that there are two transactions, and why.
  const weth = await wethOf(me.address);
  eth = await ethOf(me.address);
  await moveForm('Wrapped Ether', '0.02');
  const approveShown = await toReview();
  await shoot('shield-weth-approve-review');
  const approveFee = feeIn(approveShown);
  check(
    approveShown.includes('Making WETH private takes 2 transactions') && approveShown.includes('RAILGUN may move0.02 WETH') && !!approveFee && (await page.$(`${review} .stages`)) !== null,
    `the review of the approve shows: ${approveShown}`,
  );
  // The page closes while the approve waits for a block. A new page shows it, then its next step.
  await rpc('evm_setAutomine', [false]);
  await click('Approve 0.02 WETH', 'button', sheet);
  await screen('move-running');
  await page.waitForSelector('[data-phase="pending"]', { timeout: 60_000 });
  await page.close();
  page = await open();
  // Home shows the transaction that runs at the top of its activity.
  await screen('home', 60_000);
  await activityTab();
  await page.waitForSelector('[data-screen="home"] [data-progress="pending"]', { visible: true, timeout: 60_000 }).catch(() => check(false, 'a page that opens while the approve waits does not show it'));
  check(((await text('[data-progress="pending"]')) ?? '').includes('Approve'), `home shows "${await text('[data-progress="pending"]')}" for the approve`);
  await shoot('shield-weth-approve-reopened', '[data-progress]');
  await rpc('evm_setAutomine', [true]);
  await rpc('evm_mine');
  await page.waitForSelector('[data-screen="home"] [data-progress="done"]', { visible: true, timeout: 60_000 }).catch(() => check(false, 'home does not show the next step after the approve'));
  check(((await text('[data-progress="done"]')) ?? '').includes('Open it to make the funds private'), `the next step on home says "${await text('[data-progress="done"]')}"`);
  await shoot('shield-weth-next-step', '[data-progress]');
  record = await newest();
  const railgun = record?.to;
  check(record?.kind === 'approve' && record.status === 'confirmed' && record.amount === units('0.02').toString(), `the record of the approve: ${JSON.stringify(record)}`);
  check(!!railgun && (await allowanceOf(me.address, railgun)) === units('0.02'), 'the allowance after the approve is not exactly 0.02 WETH');
  paid = await feeOf(record.hash);
  check((await ethOf(me.address)) === eth - paid && paid <= units(approveFee ?? '0'), 'the approve did not cost exactly its fee, within the review');
  await page.locator('[data-progress="done"] .prog-top').click();
  await screen('move-done');
  await shoot('shield-weth-approve-done');
  await click('Go to the next step');
  // The same move opens at the review of its next transaction: the shield.
  await page.waitForSelector(review, { visible: true, timeout: 120_000 });
  const wethShown = await text(review);
  await shoot('shield-weth-review');
  check(wethShown.startsWith('0.02 WETH') && wethShown.includes('RAILGUN fee0.00005 WETH') && wethShown.includes('Arrives private0.01995 WETH') && !!feeIn(wethShown), `the review of the WETH shield shows: ${wethShown}`);
  eth = await ethOf(me.address);
  record = await confirm('Make private', 'shield-weth');
  check(record?.kind === 'shield' && record.status === 'confirmed', `the record of the WETH shield: ${JSON.stringify(record)}`);
  paid = await feeOf(record.hash);
  check((await ethOf(me.address)) === eth - paid, 'the WETH shield did not cost exactly its fee');
  check((await wethOf(me.address)) === weth - units('0.02'), 'the address did not pay exactly 0.02 WETH');
  check((await allowanceOf(me.address, railgun)) === 0n, 'an allowance stays after the shield');
  await click('Done');
  await screen('home');
  await privateIs(units('0.009975') + units('0.01995'), 'after 0.02 WETH');
  log('0.02 WETH is private');

  // 4. "Max" of ETH: the review's amount and most fee are the whole balance. The address keeps the
  // most fee less the fee that the chain takes.
  eth = await ethOf(me.address);
  await publicIs(null, eth);
  await moveForm('Sepolia Ether', 'Max');
  const maxShown = await toReview();
  await shoot('shield-max-review');
  const maxFee = feeIn(maxShown);
  const maxAmount = /^([\d.]+) ETH/.exec(maxShown ?? '')?.[1];
  const maxRailgun = line(maxShown, 'RAILGUN fee')?.replace(' ETH', '');
  check(!!maxFee && !!maxAmount && units(maxAmount) + units(maxFee) === eth, `"Max" of ${eth} wei shows ${maxAmount} ETH and a fee of ${maxFee} ETH`);
  record = await confirm('Make private', 'shield-max');
  paid = await feeOf(record.hash);
  const left = await ethOf(me.address);
  check(!!maxFee && left === units(maxFee) - paid, `after "Max", the address has ${left} wei, not the most fee less the fee that the chain took`);
  log(`"Max" left ${left} wei at the address`);
  await click('Done');
  await screen('home');
  if (maxAmount && maxRailgun) await privateIs(units('0.009975') + units('0.01995') + units(maxAmount) - units(maxRailgun), 'after "Max"');

  // 5. The activity: three make private and one approve, each in a block, also after a lock.
  const activity = async () => {
    await screen('home');
    await activityTab();
    await page.waitForFunction(() => document.querySelectorAll('[data-list="activity"] .row').length === 4, { timeout: 30_000 }).catch(() => {});
    return page.$$eval('[data-list="activity"] .row', (r) => r.map((x) => x.textContent));
  };
  let rows = await activity();
  check(rows.length === 4 && rows.filter((r) => r.includes('Made private')).length === 3 && rows.filter((r) => r.includes('WETH approve')).length === 1 && !rows.some((r) => /Waiting|Failed/.test(r)), `the activity shows: ${rows.join(' | ')}`);
  await shoot('activity', '[data-list="activity"]');
  await page.locator('[data-list="activity"] .row').click();
  await sheetIs('activity');
  check((await text(`${sheet} [data-sheet="activity"]`))?.includes('StatusConfirmed'), `the details say: ${await text(`${sheet} [data-sheet="activity"]`)}`);
  await shoot('activity-details');
  await page.keyboard.press('Escape');
  await sheetGone();
  await page.locator('button[aria-label="Lock the wallet"]').click();
  await screen('unlock');
  const locked = await states();
  check(locked.transfer?.phase === 'idle' && !locked.send?.transactions.length, 'the core keeps a transaction or a record for the pages after the lock');
  const unlockedAt = Date.now();
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.locator('[data-screen="unlock"] button[type="submit"]:not([disabled])').click();
  await screen('home', 180_000);
  log(`home ${((Date.now() - unlockedAt) / 1000).toFixed(1)} s after the unlock`);
  rows = await activity();
  const records = (await states()).send?.transactions ?? [];
  check(rows.length === 4 && records.length === 4 && records.every((r) => r.status === 'confirmed'), `after the lock: ${rows.join(' | ')}; records ${JSON.stringify(records.map((r) => [r.kind, r.status]))}`);
  log('activity');
} catch (e) {
  errors.push(e?.message ?? String(e));
  for (const p of (await browser?.pages()) ?? []) {
    const at = await p.$eval('[data-screen]', (el) => el.getAttribute('data-screen')).catch(() => null);
    if (at) errors.push(`stopped at the "${at}" screen: see failure.png`), await p.screenshot({ path: join(shots, 'failure.png') });
  }
} finally {
  await browser?.close().catch(() => {});
  anvil.kill();
}

if (errors.length) {
  console.error(`The core's last lines:\n${coreLog.slice(-25).join('\n')}\n`);
  console.error(errors.join('\n'));
  process.exit(1);
}
console.log(`e2e:private: every step passed in ${((Date.now() - t0) / 1000).toFixed(0)} s. Pictures: ${shots}`);
