// A check of the real build's make private, make public and private payments, in Chromium, on a
// local fork of Sepolia: no real funds, and no transaction on a real network.
//   CHROME=<a Chromium or Chrome for Testing binary> bun run e2e:private   both ways to pay the network fee
//   bun scripts/e2e-private.mjs sponsor   the sponsor pays: a local stand-in for `POST /relay` (port 18547)
//   bun scripts/e2e-private.mjs account   a build with no sponsor: an account pays
//
// It starts `anvil --fork-url <SEPOLIA_RPC>` on port 18546 (anvil must be on the PATH; SEPOLIA_RPC
// from the environment or `.env`), and builds the wallet into `.cache/dist-fork` with Sepolia's RPC
// on the fork, a closed port for the other mainnets (their scans fail at once, so Sepolia's runs
// first and alone), and no proof-of-innocence checks (`ENDER_FORK=1`: no aggregator watches a
// fork). The wallet is a new one, with a new random phrase at each run, and a password. Its first
// address gets ETH, WETH and USDC on the fork. Then, in the side panel, as a user does: 0.01 ETH
// made private (one transaction), a check that fails, 0.02 WETH made private (an approve of exactly
// that amount, then the shield, each with its own review; the page closes while the approve waits for
// a block, and a new page finds the next step), "Max" of ETH, 5 USDC made private, then the spends,
// each with its proof: make public of ETH and of USDC, a private payment to another 0zk address, a
// payment to a 0x address outside the wallet, and "Max" of a payment; the page closes during the
// first proof. Then the activity before and after a lock. The amounts are read from the fork and from
// the core's state. The sponsor's build has the stand-in's URL; the build stops the check at once if
// it has the real sponsor's URL.
//
// RAILGUN's Squid still gives the history: a real RAILGUN event on Sepolia after the fork's block can
// make the fork's merkletree wrong. Run it again then.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AbiCoder, HDNodeWallet, Interface, JsonRpcProvider, Signature, Wallet, formatUnits, keccak256, parseEther, parseUnits, toBeHex } from 'ethers';
import puppeteer from 'puppeteer-core';

import { SPONSOR as REAL_SPONSOR } from './sponsor.mjs';

/** Who pays the network fee of the spends: the sponsor (a local stand-in), or an account (a build with no sponsor). */
const PAY = process.argv[2] ?? 'sponsor';
if (PAY !== 'sponsor' && PAY !== 'account') throw new Error('Say who pays: sponsor or account.');
const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(app, '.cache', `dist-fork-${PAY}`);
const profile = join(app, '.cache', `e2e-private-profile-${PAY}`);
const shots = join(app, '.cache', `e2e-private-shots-${PAY}`);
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
const USDC = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';
/** The local stand-in for Ender's sponsor. */
const SPONSOR_PORT = 18547;
const SPONSOR_URL = `http://127.0.0.1:${SPONSOR_PORT}`;
/** anvil's last test account: the stand-in sends the relayed calls from it, and pays their gas. */
const RELAYER_KEY = '0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6';
/** The 0zk address of the phrase "test test test test test test test test test test test junk": the private payment's receiver. */
const OTHER_ZK = '0zk1qyk9nn28x0u3rwn5pknglda68wrn7gw6anjw8gg94mcj6eq5u48tlrv7j6fe3z53lama02nutwtcqc979wnce0qwly4y7w4rls5cq040g7z8eagshxrw5ajy990';
/** A 0x address outside the wallet, new at each run: it has nothing on the fork before the payments. */
const OUTSIDE = Wallet.createRandom().address;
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
/** The stand-in for the sponsor, in the sponsor's run. */
let sponsor = null;
const ERC20 = new Interface(['function balanceOf(address) view returns (uint256)', 'function allowance(address, address) view returns (uint256)']);
const wethOf = async (owner) => BigInt(await fork.call({ to: WETH, data: ERC20.encodeFunctionData('balanceOf', [owner]) }));
const usdcOf = async (owner) => BigInt(await fork.call({ to: USDC, data: ERC20.encodeFunctionData('balanceOf', [owner]) }));
/** RAILGUN's fee of 0.25%, in base units, as its contract rounds it. */
const railgunFeeOf = (amount) => (amount * 25n) / 10_000n;

/**
 * A small stand-in for Ender's sponsor (`POST /relay`, as the SDK sends it): it simulates the call at
 * the gas price that the proof committed to, then sends it to the fork from anvil's last test account.
 * A call that would revert is refused with a 4xx and its reason, as the real one does. The page's
 * fetch is a cross-origin request: the stand-in answers its preflight.
 */
const startSponsor = async () => {
  const relayer = new Wallet(RELAYER_KEY, fork);
  const sent = [];
  const server = createServer(async (req, res) => {
    const head = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'POST' };
    const answer = (status, body) => {
      res.writeHead(status, { ...head, 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'OPTIONS') return res.writeHead(204, head), res.end();
    if (req.method !== 'POST' || req.url !== '/relay') return answer(404, { error: 'not found' });
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      const r = JSON.parse(body);
      if (r.chainId !== CHAIN_ID) return answer(400, { error: 'this network is not served' });
      const price = BigInt(r.minGasPrice);
      const authorizationList = r.authorizationList?.map((a) => ({ address: a.address, nonce: BigInt(a.nonce), chainId: BigInt(a.chainId), signature: Signature.from({ r: a.r, s: a.s, yParity: Number(a.yParity) }) }));
      // Exactly the committed gas price: a type 4 call with the same most fee and tip pays it.
      const tx = { to: r.to, data: r.data, ...(authorizationList ? { type: 4, authorizationList, maxFeePerGas: price, maxPriorityFeePerGas: price } : { type: 0, gasPrice: price }) };
      try {
        await fork.call({ ...tx, from: relayer.address });
      } catch (e) {
        return answer(400, { error: `would revert: ${(e?.shortMessage ?? e?.message ?? String(e)).slice(0, 100)}` });
      }
      const out = await relayer.sendTransaction(tx);
      sent.push(out.hash);
      answer(200, { hash: out.hash });
    } catch (e) {
      answer(500, { error: String(e?.message ?? e).slice(0, 200) });
    }
  });
  await new Promise((done) => server.listen(SPONSOR_PORT, '127.0.0.1', done));
  return { server, sent, address: relayer.address.toLowerCase() };
};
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
  const built = spawnSync('bun', ['scripts/build.mjs', ...(PAY === 'account' ? ['--no-sponsor'] : [])], {
    cwd: app,
    env: { ...process.env, DIST: dist, SEPOLIA_RPC: FORK, ETHEREUM_RPC: closed, ARBITRUM_RPC: closed, POLYGON_RPC: closed, ENDER_FORK: '1', SPONSOR_URL, SPONSOR_CHAINS: String(CHAIN_ID) },
    stdio: 'inherit',
    shell: true,
  });
  if (built.status !== 0) throw new Error('the build failed');
  // No check sends a spend to the real sponsor: a build with its URL stops here, before any spend.
  const bundle = readFileSync(join(dist, 'offscreen.js'), 'utf8');
  if (bundle.includes(new URL(REAL_SPONSOR.url).host)) throw new Error("the fork build has the real sponsor's URL: the check stops");
  if (bundle.includes(SPONSOR_URL) !== (PAY === 'sponsor')) throw new Error(`the fork build ${PAY === 'sponsor' ? 'does not have' : 'has'} the stand-in's URL`);
  if (PAY === 'sponsor') sponsor = await startSponsor();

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
  // 20 USDC, in the token's balance slot (9: FiatToken's balances), on the fork only.
  const usdcSlot = keccak256(AbiCoder.defaultAbiCoder().encode(['address', 'uint256'], [me.address, 9]));
  await rpc('anvil_setStorageAt', [USDC, usdcSlot, toBeHex(units('20', 6), 32)]);
  check((await usdcOf(me.address)) === units('20', 6), 'the address did not get 20 USDC on the fork');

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

  // 2. A check that fails shows the SDK's message in the form, and nothing is sent.
  const nonce = await fork.getTransactionCount(me.address);
  eth = await ethOf(me.address);
  await publicIs(null, eth);
  await moveForm('Sepolia Ether', formatUnits(eth, 18));
  await click('Review');
  await page.waitForSelector('[data-problem]', { timeout: 120_000 });
  check((await text('[data-problem]'))?.startsWith('There is not enough ETH for the amount and the network fee.'), `the whole balance says: ${await text('[data-problem]')}`);
  await shoot('shield-refused');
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

  // 3b. 5 USDC: an approve, then the shield, for the spends of a token below.
  await moveForm('USD Coin', '5');
  const usdcApprove = await toReview();
  check(usdcApprove.includes('RAILGUN may move5 USDC'), `the review of the USDC approve shows: ${usdcApprove}`);
  record = await confirm('Approve 5 USDC', 'shield-usdc-approve');
  check(record?.kind === 'approve' && record.status === 'confirmed', `the record of the USDC approve: ${JSON.stringify(record)}`);
  await click('Go to the next step');
  await page.waitForSelector(review, { visible: true, timeout: 120_000 });
  check((await text(review)).includes('Arrives private4.9875 USDC'), `the review of the USDC shield shows: ${await text(review)}`);
  record = await confirm('Make private', 'shield-usdc');
  check(record?.kind === 'shield' && record.status === 'confirmed', `the record of the USDC shield: ${JSON.stringify(record)}`);
  await click('Done');
  await screen('home');
  const usdcPrivate = await until(async () => ((await states()).balances?.balances ?? []).some((b) => b.network === 'sepolia' && b.token === USDC && b.bucket === 'Spendable' && b.raw === units('4.9875', 6).toString()), 5 * 60_000);
  check(usdcPrivate, 'the private balance does not have 4.9875 USDC after the shield');
  log('5 USDC is private');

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

  // 5. The spends, each with its proof on this computer. Who pays the network fee: the sponsor (the
  // stand-in), or by the owner's rule an account. Account 1 has no ETH first: with no sponsor, no
  // account can pay, and the form says it.
  /** What the private balance can spend of a token on Sepolia, in base units, as the core gives it to the pages. */
  const privateOf = async (token) =>
    ((await states()).balances?.balances ?? []).filter((b) => b.network === 'sepolia' && b.token === token && b.bucket === 'Spendable').reduce((sum, b) => sum + BigInt(b.raw), 0n);
  const privateTokenIs = async (token, want, what) => {
    const ok = await until(async () => (await privateOf(token)) === want, 5 * 60_000);
    check(ok, `${what}: the private balance has ${await privateOf(token)} base units of ${token}, not ${want}`);
  };
  const sponsored = PAY === 'sponsor';
  /** The asset of the form, by its title, and the amount in the token, or "Max". */
  const fill = async (asset, amount) => {
    if (!(await text('[data-pick="asset"]'))?.includes(asset)) {
      await page.locator('[data-pick="asset"]').click();
      await sheetIs('asset');
      await click(asset, 'button.row', sheet);
      await sheetGone();
    }
    if (amount === 'Max') return page.locator('[data-tool="max"]').click();
    if (!(await page.$('.amt-unit'))) await page.locator('[data-tool="flip"]').click();
    await page.waitForSelector('.amt-unit');
    await page.locator('input[inputmode="decimal"]').fill(amount);
  };
  /** The form of a make public to the address named `to`. */
  const publicForm = async (asset, amount, to) => {
    await page.locator('.dock button[aria-label="Public addresses"]').click();
    await screen('public');
    await click('Make private');
    await screen('move');
    await click('Make public', 'label');
    await page.waitForFunction(() => document.querySelector('[data-pick="source"]')?.textContent.includes('Private balance'));
    if (!(await text('[data-pick="receiver"]'))?.includes(to)) {
      await page.locator('[data-pick="receiver"]').click();
      await sheetIs('address-list');
      await click(to, 'button.row', sheet);
      await sheetGone();
    }
    await fill(asset, amount);
  };
  /** The form of a payment from the private balance to `to`. */
  const payForm = async (to, asset, amount) => {
    await screen('home');
    await click('Send', 'button', '.acts');
    await screen('send');
    // Pasted, as a user gives a long address: the form takes a 0zk address as whole from 104 characters.
    await page.$eval('input[aria-label="To"]', (el, value) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, to);
    await page.waitForSelector('.send-rest');
    if (!(await text('[data-pick="source"]'))?.includes('Private balance')) {
      await page.locator('[data-pick="source"]').click();
      await sheetIs('source');
      await click('Private balance', 'button.row', sheet);
      await sheetGone();
    }
    await fill(asset, amount);
  };
  /** The review of a spend. The SDK refuses a spend until the last one is settled (at most a minute): the check asks again then. */
  const spendReview = async () => {
    for (const end = Date.now() + 150_000; ; ) {
      await click('Review');
      await new Promise((done) => setTimeout(done, 300));
      await page.waitForFunction(() => ![...document.querySelectorAll('.actions button')].some((b) => b.textContent.includes('Checking')), { timeout: 180_000 });
      if (await page.$(review)) return text(review);
      const problem = (await text('[data-problem]')) ?? (await text('.toast'));
      if (!/not settled yet/.test(problem ?? '') || Date.now() > end) throw new Error(`the review did not open: "${problem}"`);
      await new Promise((done) => setTimeout(done, 3_000));
    }
  };
  /** The review shows who pays the network fee: "Sponsored", or the most fee and the account that pays it, and the chain's link to that account. */
  const paysRight = (shown, account, what) => {
    if (sponsored) return check(line(shown, 'Network fee') === null && shown.includes('Network feeSponsored') && !shown.includes('chain links that address'), `the review of ${what} does not say "Sponsored": ${shown}`);
    check(!!feeIn(shown) && shown.includes(`paid by ${account}`) && shown.includes(`${account} paid the network fee: the chain links that address to this transaction.`), `the review of ${what} does not name ${account} as the payer of the fee: ${shown}`);
  };
  /** Confirms a spend: the screen shows the proof with its progress, then the result. Gives the newest record. */
  const spendConfirm = async (label, kind, name) => {
    await click(label, 'button', sheet);
    await page.waitForSelector(`[data-screen="${kind}-running"][data-phase="proving"]`, { timeout: 30_000 });
    check(/\d+%/.test((await text('.run .stages')) ?? ''), `the proof of ${name} shows no progress: ${await text('.run .stages')}`);
    await shoot(`${name}-proving`);
    return spendDone(kind, name);
  };
  const spendDone = async (kind, name) => {
    await screen(`${kind}-done`, 300_000).catch(async () => {
      throw new Error(`${name} did not end in a block: the screen says "${await text('.run')}"`);
    });
    await shoot(`${name}-done`);
    const r = await newest();
    await click('Done');
    await screen('home');
    return r;
  };
  /** The transaction of a record on the fork: who sent it, and what the chain took for it. */
  const sentBy = async (r) => (await fork.getTransaction(r.hash))?.from.toLowerCase();
  /** The record of a spend: its kind, in a block; the sponsor's has the wallet's 0zk address as its account. */
  const spendRecord = async (r, kind, payer, what) => {
    check(r?.kind === kind && r.status === 'confirmed', `the record of ${what}: ${JSON.stringify(r)}`);
    if (!r) return;
    const from = await sentBy(r);
    if (sponsored) check(r.account.startsWith('0zk') && from === sponsor.address, `${what} was not sent by the sponsor: account ${r.account}, sent by ${from}`);
    else check(r.account === payer && from === payer, `${what} was not sent by ${payer}: account ${r.account}, sent by ${from}`);
  };
  const ethFeeOf = async (r) => (sponsored ? 0n : feeOf(r.hash));

  await rpc('anvil_setBalance', [me.address, '0x0']);
  if (!sponsored) {
    await publicForm('Sepolia Ether', '0.005', 'Account 1');
    await click('Review');
    await page.waitForSelector('[data-problem]', { timeout: 180_000 });
    check(((await text('[data-problem]')) ?? '').includes('no account has enough ETH to pay it'), `with no ETH at any account, the review says: ${await text('[data-problem]')}`);
    await shoot('spend-no-payer', '[data-problem]');
    await page.locator('button[aria-label="Back"]').click();
    await screen('public');
  }
  // A second account, with ETH: it pays when Account 1 cannot.
  await page.evaluate(
    () =>
      new Promise((done) => {
        const port = chrome.runtime.connect({ name: 'ender-core' });
        port.onMessage.addListener((msg) => msg.type === 'result' && (port.disconnect(), done()));
        port.postMessage({ type: 'call', id: 1, service: 'accounts', action: 'create', args: [''] });
      }),
  );
  const second = (await states()).accounts?.accounts?.find((a) => a.index === 1)?.address;
  if (!second) throw new Error('the second account was not made');
  await rpc('anvil_setBalance', [second, `0x${parseEther('1').toString(16)}`]);

  // 5a. Make public 0.005 ETH to Account 1. The page closes during the proof; a new page shows it.
  let wethLeft = await privateOf(WETH);
  let spent = units('0.005');
  await publicForm('Sepolia Ether', '0.005', 'Account 1');
  let shown = await spendReview();
  await shoot('unshield-eth-review');
  check(shown.startsWith('0.005 ETH') && line(shown, 'RAILGUN fee') === formatUnits(railgunFeeOf(spent), 18) && line(shown, 'Arrives') === formatUnits(spent - railgunFeeOf(spent), 18), `the review of make public 0.005 ETH shows: ${shown}`);
  check(shown.includes('FromPrivate balance') && shown.includes('ToAccount 1'), `the review of make public does not name both sides: ${shown}`);
  paysRight(shown, 'Account 2', 'make public 0.005 ETH');
  let fee = feeIn(shown);
  let before2 = await ethOf(second);
  await click('Make public', 'button', sheet);
  await page.waitForSelector('[data-screen="move-running"][data-phase="proving"]', { timeout: 30_000 });
  check(/\d+%/.test((await text('.run .stages')) ?? ''), `the proof shows no progress: ${await text('.run .stages')}`);
  await shoot('unshield-eth-proving');
  await page.close();
  page = await open();
  await screen('home', 60_000);
  await activityTab();
  const reopened = await page.waitForSelector('[data-screen="home"] [data-progress="proving"]', { visible: true, timeout: 30_000 }).catch(() => null);
  check(!!reopened && /Make public[\s\S]*\d+%/.test((await text('[data-progress="proving"]')) ?? ''), `a page that opens during the proof shows "${await text('[data-progress]')}"`);
  const core1 = (await states()).transfer;
  check(core1?.phase !== 'proving' || typeof core1.progress === 'number', `the core's transaction during the proof: ${JSON.stringify(core1)}`);
  await shoot('unshield-eth-reopened', '[data-progress]');
  await page.locator('[data-progress] .prog-top').click();
  let r = await spendDone('move', 'unshield-eth');
  await spendRecord(r, 'unshield', second, 'make public 0.005 ETH');
  check((await ethOf(me.address)) === spent - railgunFeeOf(spent), `Account 1 has ${await ethOf(me.address)} wei after make public, not what the review said arrives`);
  if (!sponsored) {
    const paid = await feeOf(r.hash);
    check((await ethOf(second)) === before2 - paid && paid <= units(fee ?? '0'), 'Account 2 did not pay exactly the fee, within the review');
  }
  await privateTokenIs(WETH, wethLeft - spent, 'after make public 0.005 ETH');
  log('0.005 ETH is public');

  // 5b. Make public 1.5 USDC as USDC to Account 2. Account 1 has ETH now: by the rule, the receiver pays.
  await rpc('anvil_setBalance', [me.address, `0x${parseEther('0.5').toString(16)}`]);
  let usdc = await privateOf(USDC);
  spent = units('1.5', 6);
  before2 = await ethOf(second);
  await publicForm('USD Coin', '1.5', 'Account 2');
  shown = await spendReview();
  await shoot('unshield-usdc-review');
  check(shown.startsWith('1.5 USDC') && line(shown, 'RAILGUN fee') === formatUnits(railgunFeeOf(spent), 6) && line(shown, 'Arrives') === formatUnits(spent - railgunFeeOf(spent), 6), `the review of make public 1.5 USDC shows: ${shown}`);
  paysRight(shown, 'Account 2', 'make public 1.5 USDC');
  fee = feeIn(shown);
  r = await spendConfirm('Make public', 'move', 'unshield-usdc');
  await spendRecord(r, 'unshield', second, 'make public 1.5 USDC');
  check((await usdcOf(second)) === spent - railgunFeeOf(spent), `Account 2 has ${await usdcOf(second)} USDC base units, not what the review said arrives`);
  if (!sponsored) check((await ethOf(second)) === before2 - (await feeOf(r.hash)) && (await feeOf(r.hash)) <= units(fee ?? '0'), 'Account 2 did not pay exactly the fee of the USDC make public');
  await privateTokenIs(USDC, usdc - spent, 'after make public 1.5 USDC');
  log('1.5 USDC is public');

  // 5c. A private payment of 0.002 ETH to another 0zk address: no RAILGUN fee; the first account pays the gas.
  wethLeft = await privateOf(WETH);
  spent = units('0.002');
  let before1 = await ethOf(me.address);
  await payForm(OTHER_ZK, 'Sepolia Ether', '0.002');
  shown = await spendReview();
  await shoot('transfer-review');
  check(shown.startsWith('0.002 ETH') && line(shown, 'RAILGUN fee') === null && shown.includes('FromPrivate balance') && shown.includes('A RAILGUN transaction'), `the review of the private payment shows: ${shown}`);
  paysRight(shown, 'Account 1', 'the private payment');
  r = await spendConfirm('Send 0.002 ETH', 'send', 'transfer');
  await spendRecord(r, 'transfer', address, 'the private payment');
  check(r?.to === OTHER_ZK, `the private payment went to ${r?.to}`);
  if (!sponsored) check((await ethOf(me.address)) === before1 - (await feeOf(r.hash)), 'Account 1 did not pay exactly the fee of the private payment');
  await privateTokenIs(WETH, wethLeft - spent, 'after the private payment');
  log('0.002 ETH went to another 0zk address');

  // 5d. A payment of 0.001 ETH from the private balance to a 0x address outside the wallet.
  wethLeft = await privateOf(WETH);
  spent = units('0.001');
  await payForm(OUTSIDE, 'Sepolia Ether', '0.001');
  shown = await spendReview();
  await shoot('unshield-outside-review');
  check(shown.startsWith('0.001 ETH') && line(shown, 'Arrives') === formatUnits(spent - railgunFeeOf(spent), 18) && shown.includes('Not who sent it'), `the review of the payment to ${OUTSIDE} shows: ${shown}`);
  paysRight(shown, 'Account 1', 'the payment to a 0x address');
  r = await spendConfirm('Send 0.001 ETH', 'send', 'unshield-outside');
  await spendRecord(r, 'unshield', address, 'the payment to a 0x address');
  let outside = await ethOf(OUTSIDE);
  check(outside === spent - railgunFeeOf(spent), `the address outside the wallet has ${outside} wei, not what the review said arrives`);
  await privateTokenIs(WETH, wethLeft - spent, 'after the payment to a 0x address');
  log('0.001 ETH went to a 0x address');

  // 5e. "Max" of a payment of ETH to the same address: the whole spendable WETH; through the sponsor,
  // 1 wei less, which RAILGUN's relay contract sends back to the wallet itself as its fee note.
  wethLeft = await privateOf(WETH);
  await payForm(OUTSIDE, 'Sepolia Ether', 'Max');
  shown = await spendReview();
  await shoot('unshield-max-review');
  const max = units(/^([\d.]+) ETH/.exec(shown ?? '')?.[1] ?? '0');
  check(max === wethLeft - (sponsored ? 1n : 0n), `"Max" of ${wethLeft} wei of private WETH shows ${max} wei`);
  r = await spendConfirm('Send ', 'send', 'unshield-max');
  await spendRecord(r, 'unshield', address, '"Max"');
  check((await ethOf(OUTSIDE)) === outside + max - railgunFeeOf(max), `after "Max", the address outside has ${await ethOf(OUTSIDE)} wei, not ${outside + max - railgunFeeOf(max)}`);
  await privateTokenIs(WETH, sponsored ? 1n : 0n, 'after "Max"');
  log(`"Max" left ${await privateOf(WETH)} wei of WETH in the private balance`);
  if (sponsored) check(sponsor.sent.length === 5, `the stand-in sent ${sponsor.sent.length} spends, not 5`);

  // 6. The activity: four make private, two approves, two make public and three payments from the
  // private balance, each in a block, also after a lock. A payment from the private balance has no
  // public address of the wallet: the sponsor's record has the 0zk address as its account.
  const ROWS = 11;
  const activity = async () => {
    await screen('home');
    await activityTab();
    await page.waitForFunction((n) => document.querySelectorAll('[data-list="activity"] .row').length === n, { timeout: 30_000 }, ROWS).catch(() => {});
    return page.$$eval('[data-list="activity"] .row', (r) => r.map((x) => x.textContent));
  };
  let rows = await activity();
  const count = (label) => rows.filter((x) => x.includes(label)).length;
  check(
    rows.length === ROWS && count('Made private') === 4 && count('approve') === 2 && count('Made public') === 2 && count('Private · Sent') === 3 && !rows.some((x) => /Waiting|Failed/.test(x)),
    `the activity shows: ${rows.join(' | ')}`,
  );
  await shoot('activity', '[data-list="activity"]');
  // The private payment to the 0zk address: the newest but two.
  await page.$$eval('[data-list="activity"] .row', (r) => r[2].click());
  await sheetIs('activity');
  const details = (await text(`${sheet} [data-sheet="activity"]`)) ?? '';
  check(details.includes('StatusConfirmed') && details.includes('BalancePrivate') && details.includes('To0zk1') && !details.includes('Address'), `the details of the private payment say: ${details}`);
  await shoot('activity-transfer');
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
  check(rows.length === ROWS && records.length === ROWS && records.every((x) => x.status === 'confirmed') && count('Made public') === 2 && count('Private · Sent') === 3, `after the lock: ${rows.join(' | ')}; records ${JSON.stringify(records.map((x) => [x.kind, x.status]))}`);
  await shoot('activity-unlocked', '[data-list="activity"]');
  log('activity');
} catch (e) {
  errors.push(e?.message ?? String(e));
  for (const p of (await browser?.pages()) ?? []) {
    const at = await p.$eval('[data-screen]', (el) => el.getAttribute('data-screen')).catch(() => null);
    if (at) errors.push(`stopped at the "${at}" screen: see failure.png`), await p.screenshot({ path: join(shots, 'failure.png') });
  }
} finally {
  await browser?.close().catch(() => {});
  sponsor?.server.close();
  anvil.kill();
}

if (errors.length) {
  console.error(`The core's last lines:\n${coreLog.slice(-25).join('\n')}\n`);
  console.error(errors.join('\n'));
  process.exit(1);
}
console.log(`e2e:private (${PAY === 'sponsor' ? 'the sponsor pays' : 'an account pays'}): every step passed in ${((Date.now() - t0) / 1000).toFixed(0)} s. Pictures: ${shots}`);
