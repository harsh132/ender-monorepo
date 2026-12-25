// A check of the real build's make private, make public, private payments and swaps, in Chromium, on a
// local fork of Sepolia: no real funds, and no transaction on a real network.
//   CHROME=<a Chromium or Chrome for Testing binary> bun run e2e:private   both ways to pay the network fee
//   bun scripts/e2e-private.mjs sponsor   the sponsor pays: a local stand-in for `POST /relay` (port 18547)
//   bun scripts/e2e-private.mjs account   a build with no sponsor: an account pays
// FORK_PORT and SPONSOR_PORT change the ports, for two runs at the same time.
//
// It starts `anvil --fork-url <SEPOLIA_RPC>` on port 18546 (anvil must be on the PATH; SEPOLIA_RPC
// from the environment or `.env`), and builds the wallet into `.cache/dist-fork-<mode>` with Sepolia's RPC
// on the fork, a closed port for the other mainnets (their scans fail at once, so Sepolia's runs
// first and alone), and no proof-of-innocence checks (`ENDER_FORK=1`: no aggregator watches a
// fork). Two new wallets, each with a new random phrase at each run, a password and a profile of its
// own: the second one only gives its 0zk address, and at the end reads what it received. The first
// wallet's first address gets ETH, WETH and USDC on the fork. Then, in the side panel, as a user does: 0.01 ETH
// made private (one transaction), a check that fails, 0.02 WETH made private (an approve of exactly
// that amount, then the shield, each with its own review; the page closes while the approve waits for
// a block, and a new page finds the next step), "Max" of ETH, 5 USDC made private, then the spends,
// each with its proof: make public of ETH and of USDC, a private payment to the second wallet's 0zk
// address, a payment to a 0x address outside the wallet; the page closes during the first proof. Then the
// swaps on Sepolia's Uniswap v4 pools: 0.002 ETH for USDC and 1 USDC back in the private balance,
// each with its proof, and what each gave in its row and its details, from the private history; 0.002 ETH for USDC from Account 1, and 5 USDC for ETH from Account 1 (an
// approve of Permit2, Permit2's approve of the router, then the swap; the page closes while the
// second approve waits); a pair that the wallet cannot swap. Then "Max" of a payment (with the sponsor: the wallet locks
// before the sponsor's answer, and finds the spend after the unlock), and the
// activity before and after a lock: each private transaction is in the private history and one time
// in the list. Then the one-time addresses: each payment to a 0x address and each private swap ran at a new
// address of the wallet; money that comes back to one is found and goes back to the private balance, and
// nobody else can take it (through the core: no screen has refunds yet).
// Then the second wallet's activity: the receive, from its private history alone. The
// amounts are read from the fork and from the core's state. The sponsor's build has the stand-in's
// URL; the build stops the check at once if it has the real sponsor's URL.
//
// RAILGUN's circuit files come from a local server (port 18548), which takes each one from Ender's R2
// copy one time and keeps it in `.cache/circuits`. RAILGUN still checks the hash of each file.
//
// The real Sepolia's history still comes from the R2 copy (or RAILGUN's Squid): a real RAILGUN event after the fork's block can
// make the fork's merkletree wrong. Run it again then.
//
// Not proved here: a swap that fills only in part (the pools of the fork fill these amounts whole,
// so the exact amounts out of each balance hold), and a quote that is too old at the send (15
// minutes). Of the activity: a sender's address and text (Ender's private
// payment gives neither, and the check sends nothing outside the wallet's UI), a transaction that
// moved NFTs, a private transaction of another device with the same phrase, and a network whose
// history did not load: the unit tests and the smoke check prove the screens' rules for these. The
// time of the receive is what the engine gives: on the fork it has none so far, and the check then
// proves the row of an unknown time.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
/** The profile of the second wallet, which receives the private payment. */
const profileB = join(app, '.cache', `e2e-private-receiver-${PAY}`);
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
const FORK_PORT = Number(process.env.FORK_PORT ?? 18546);
const FORK = `http://127.0.0.1:${FORK_PORT}`;
const WETH = '0xfff9976782d46cc05630d1f6ebab18b2324d6b14';
const USDC = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';
/** The local stand-in for Ender's sponsor. */
const SPONSOR_PORT = Number(process.env.SPONSOR_PORT ?? 18547);
const SPONSOR_URL = `http://127.0.0.1:${SPONSOR_PORT}`;
/** The two sources of the proving files in the engine (`packages/engine/src/circuits.ts`). */
const GATEWAY = 'https://ipfs-lb.com/ipfs/';
const CIRCUITS_COPY = 'https://sync.ender.money/circuits/';
const CIRCUITS_PORT = Number(process.env.CIRCUITS_PORT ?? 18548);
/** anvil's last test account: the stand-in sends the relayed calls from it, and pays their gas. */
const RELAYER_KEY = '0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6';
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
rmSync(profileB, { recursive: true, force: true });
rmSync(shots, { recursive: true, force: true });
mkdirSync(shots, { recursive: true });

const anvil = spawn(process.env.ANVIL ?? 'anvil', ['--fork-url', upstream, '--port', String(FORK_PORT), '--chain-id', String(CHAIN_ID), '--silent'], { stdio: 'ignore' });
const fork = new JsonRpcProvider(FORK, CHAIN_ID, { staticNetwork: true, cacheTimeout: -1 });
const rpc = (method, params = []) => fork.send(method, params);
let browser;
/** The stand-in for the sponsor, in the sponsor's run. */
let sponsor = null;
let circuits = null;
const ERC20 = new Interface(['function balanceOf(address) view returns (uint256)', 'function allowance(address, address) view returns (uint256)']);
/** Uniswap's Permit2 and Sepolia's Uniswap v4 router: a public swap of USDC approves both. */
const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
const ROUTER = '0x3a9d48ab9751398bbfa63ad67599bb04e4bdf98b';
const PERMIT2_ALLOWANCE = new Interface(['function allowance(address, address, address) view returns (uint160 amount, uint48 expiration, uint48 nonce)']);
const usdcAllowance = async (owner, spender) => BigInt(await fork.call({ to: USDC, data: ERC20.encodeFunctionData('allowance', [owner, spender]) }));
const permit2Allowance = async (owner) => PERMIT2_ALLOWANCE.decodeFunctionResult('allowance', await fork.call({ to: PERMIT2, data: PERMIT2_ALLOWANCE.encodeFunctionData('allowance', [owner, USDC, ROUTER]) }))[0];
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
  // While `held` is a promise, an answer waits for it: the call is on the chain, and the wallet does not know its hash.
  // While `silent`, the call is sent too, and the answer does not say so.
  const self = { sent, held: null, silent: false };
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
      await self.held;
      if (self.silent) return answer(502, {});
      answer(200, { hash: out.hash });
    } catch (e) {
      answer(500, { error: String(e?.message ?? e).slice(0, 200) });
    }
  });
  await new Promise((done, fail) => server.once('error', fail).listen(SPONSOR_PORT, '127.0.0.1', done));
  return Object.assign(self, { server, address: relayer.address.toLowerCase() });
};
/**
 * RAILGUN's circuit files, kept between the runs. A file that takes longer than the wallet waits
 * still arrives here, and the next try of the wallet gets it at once.
 */
const startCircuits = async () => {
  const dir = join(app, '.cache', 'circuits');
  mkdirSync(dir, { recursive: true });
  const coming = new Map();
  // While `held` is a promise, a file waits for it: the proof cannot end before the check looked at it.
  const self = { held: null };
  const download = async (path, file) => {
    for (let i = 0; ; i++) {
      try {
        const res = await fetch(`${CIRCUITS_COPY}${path.slice('/ipfs/'.length)}`, { signal: AbortSignal.timeout(600_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        writeFileSync(`${file}.part`, Buffer.from(await res.arrayBuffer()));
        renameSync(`${file}.part`, file);
        log(`a circuit file arrived: ${path.split('/').slice(3).join('/')}`);
        return;
      } catch (e) {
        if (i === 4) throw e;
      }
    }
  };
  const server = createServer(async (req, res) => {
    const head = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
    // The path becomes a file's name: only the form that RAILGUN's files have.
    if (req.method !== 'GET' || !/^\/ipfs\/\w+(\/[\w-]+)+(\.\w+)+$/.test(req.url)) return res.writeHead(req.method === 'OPTIONS' ? 204 : 404, head), res.end();
    const file = join(dir, req.url.slice(1).replaceAll('/', '_'));
    try {
      if (!existsSync(file)) {
        if (!coming.has(file)) coming.set(file, download(req.url, file).finally(() => coming.delete(file)));
        await coming.get(file);
      }
      await self.held;
      res.writeHead(200, head).end(readFileSync(file));
    } catch (e) {
      log(`no circuit file: ${e?.message ?? e}`);
      res.writeHead(502, head).end();
    }
  });
  await new Promise((done, fail) => server.once('error', fail).listen(CIRCUITS_PORT, '127.0.0.1', done));
  return Object.assign(self, { server });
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
    env: { ...process.env, DIST: dist, SEPOLIA_RPC: FORK, ETHEREUM_RPC: closed, ARBITRUM_RPC: closed, POLYGON_RPC: closed, BSC_RPC: closed, ENDER_FORK: '1', SPONSOR_URL, SPONSOR_CHAINS: String(CHAIN_ID) },
    stdio: 'inherit',
    shell: true,
  });
  if (built.status !== 0) throw new Error('the build failed');
  // No check sends a spend to the real sponsor: a build with its URL stops here, before any spend.
  const bundle = readFileSync(join(dist, 'offscreen.js'), 'utf8');
  if (bundle.includes(new URL(REAL_SPONSOR.url).host)) throw new Error("the fork build has the real sponsor's URL: the check stops");
  if (bundle.includes(SPONSOR_URL) !== (PAY === 'sponsor')) throw new Error(`the fork build ${PAY === 'sponsor' ? 'does not have' : 'has'} the stand-in's URL`);
  if (PAY === 'sponsor') sponsor = await startSponsor();
  const frame = readFileSync(join(dist, 'engine-frame.js'), 'utf8');
  // RAILGUN's own code has the gateway's host alone: both forms must change.
  const host = new URL(GATEWAY).origin;
  if (!frame.includes(host) || !frame.includes(CIRCUITS_COPY)) throw new Error('the fork build does not have the two sources of the circuit files');
  const local = `http://127.0.0.1:${CIRCUITS_PORT}`;
  writeFileSync(join(dist, 'engine-frame.js'), frame.replaceAll(host, local).replaceAll(CIRCUITS_COPY, `${local}/ipfs/`));
  circuits = await startCircuits();

  /** The core's page (`offscreen.html`) of the browser that runs. */
  let core;
  /** Chromium with the fork's build, in a profile of its own. Its core's page errors fail the check. */
  const launch = async (dir) => {
    const b = await puppeteer.launch({
      executablePath: process.env.CHROME,
      headless: true,
      userDataDir: dir,
      protocolTimeout: 900_000,
      args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, '--no-first-run'],
    });
    const worker = await b.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('background.js'), { timeout: 20_000 });
    core = await (await b.waitForTarget((t) => t.url().endsWith('/offscreen.html'), { timeout: 20_000 })).asPage();
    // As in `e2e.mjs`: RAILGUN's engine starts its proof-of-innocence refresh with no `await`, and a
    // lock that stops it is an unhandled rejection of the engine's own. The check logs that one.
    core.on('pageerror', (e) => (e.message === 'Failed to refresh POIs' ? log(`the engine: ${e.message}`) : errors.push(`core page error: ${e.message}`)));
    core.on('console', (m) => coreLog.push(`${((Date.now() - t0) / 1000).toFixed(1)}s ${m.type()} ${m.text().slice(0, 300)}`));
    return { b, o: `chrome-extension://${new URL(worker.url()).host}` };
  };
  let origin;
  // The receiver of the private payment: a second new wallet, in a profile of its own. It gets its
  // 0zk address now, and reads what it received at the end.
  ({ b: browser, o: origin } = await launch(profileB));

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

  /** A new wallet, with a new phrase. The check reads the phrase from the screen, as a user does. */
  const newWallet = async () => {
    await screen('welcome');
    await click('Create a wallet');
    await screen('choose');
    await click('Recovery phrase');
    await screen('phrase');
    const words = (await page.$$eval('.words li', (items) => items.map((li) => li.textContent))).join(' ');
    await click('I wrote the words down', 'label');
    await click('Continue');
    await screen('password');
    await page.type('input[autocomplete="new-password"]', PASSWORD);
    await page.keyboard.press('Tab');
    await page.keyboard.type(PASSWORD);
    await click('Create the wallet');
    await screen('quick');
    await click('Not now');
    await screen('ready');
    await click('Look around first');
    await screen('home');
    // A new wallet shows no test network: this check runs on Sepolia (a fork), so it turns them on.
    await page.locator('.dock button[aria-label="Settings"]').click();
    await screen('settings');
    await click('Networks');
    await screen('networks');
    await page.locator('[role="switch"][aria-label="Show testnets"]').click();
    await page.waitForSelector('[role="switch"][aria-label="Show testnets"][aria-checked="true"]');
    await page.locator('button[aria-label="Back"]').click();
    await screen('settings');
    await page.locator('.dock button[aria-label="Home"]').click();
    await screen('home');
    return words;
  };
  await newWallet();
  const theirs = await until(async () => (await states()).balances?.railgunAddress || false, 5 * 60_000);
  if (!theirs?.startsWith('0zk')) throw new Error('the second wallet has no 0zk address');
  log(`the second wallet: ${theirs.slice(0, 12)}…`);
  await browser.close();

  ({ b: browser, o: origin } = await launch(profile));
  page = await open();
  const phrase = await newWallet();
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
  /**
   * The most fee of the open review, in ETH: exact, from its `data-fee`. The text is "≤" and the fee
   * in dollars, rounded up to the cent, so the check reads the attribute and checks the text's form.
   */
  const feeIn = async () => {
    const [fee, shown] = (await page.$eval(`${review} [data-fee]`, (el) => [el.dataset.fee, el.textContent]).catch(() => [])) ?? [];
    return fee && /^≤ (\$\d[\d,]*\.\d\d|<\$0\.01)$/.test(shown) ? fee : null;
  };
  /** The exact value of a line of the open review: the `title` of its number, which the line rounds. Null with no such line. */
  const exactOf = (name) =>
    page.$$eval(`${review} .kvrow`, (rows, name) => rows.find((r) => r.querySelector('.k')?.textContent === name)?.querySelector('.q .num')?.title.replaceAll(',', '') ?? null, name);
  /** What the chain shows, hides and links, as the review's lines say it. */
  const chainSays = (shown, kind, facts) => shown.includes(`The chain ${kind}: ${facts}`);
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
  const ethFee = await feeIn();
  check(ethShown.startsWith('0.01 ETH') && (await exactOf('RAILGUN fee')) === '0.000025' && (await exactOf('Arrives private')) === '0.009975' && !!ethFee, `the review of 0.01 ETH shows: ${ethShown}`);
  // The "From" line names the account and the network: the address is on the form.
  check(ethShown.includes('FromAccount 1 · Sepolia'), `the review does not name the address that pays: ${ethShown}`);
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
  const approveFee = await feeIn();
  // The allowance is the large amount; the "Spender" line names RAILGUN; the reason for two transactions is behind "?".
  check(
    approveShown.startsWith('0.02 WETH') && approveShown.includes('2 transactions, each with its own fee.') && approveShown.includes('This approve lets RAILGUN move exactly 0.02 WETH') && approveShown.includes('SpenderRAILGUN') && !!approveFee && (await page.$(`${review} [data-steps="2"] .stages`)) !== null,
    `the review of the approve shows: ${approveShown}`,
  );
  // The page closes while the approve waits for a block. A new page shows it, then its next step.
  await rpc('evm_setAutomine', [false]);
  await click('Approve', 'button', sheet);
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
  check(((await text('[data-progress="done"]')) ?? '').includes('Open it for the next step') && (await page.$eval('[data-progress="done"] [data-next]', (el) => el.dataset.next).catch(() => null)) === 'move', `the next step on home says "${await text('[data-progress="done"]')}"`);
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
  check(wethShown.startsWith('0.02 WETH') && (await exactOf('RAILGUN fee')) === '0.00005' && (await exactOf('Arrives private')) === '0.01995' && !!(await feeIn()), `the review of the WETH shield shows: ${wethShown}`);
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
  check(usdcApprove.startsWith('5 USDC') && usdcApprove.includes('This approve lets RAILGUN move exactly 5 USDC') && usdcApprove.includes('SpenderRAILGUN'), `the review of the USDC approve shows: ${usdcApprove}`);
  record = await confirm('Approve', 'shield-usdc-approve');
  check(record?.kind === 'approve' && record.status === 'confirmed', `the record of the USDC approve: ${JSON.stringify(record)}`);
  await click('Go to the next step');
  await page.waitForSelector(review, { visible: true, timeout: 120_000 });
  check((await exactOf('Arrives private')) === '4.9875', `the review of the USDC shield shows: ${await text(review)}`);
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
  const maxFee = await feeIn();
  const maxAmount = /^([\d.]+) ETH/.exec(maxShown ?? '')?.[1];
  const maxRailgun = await exactOf('RAILGUN fee');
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
  const paysRight = async (shown, account, what) => {
    if (sponsored) return check(line(shown, 'Network fee') === null && shown.includes('Network feeSponsored') && !shown.includes('The chain links'), `the review of ${what} does not say "Sponsored": ${shown}`);
    check(!!(await feeIn()) && chainSays(shown, 'links this address to the transaction', `${account}, which pays the fee`), `the review of ${what} does not name ${account} as the payer of the fee: ${shown}`);
  };
  /** Confirms a spend: the screen shows the proof with its progress, then the result. Gives the newest record. */
  const spendConfirm = async (label, kind, name) => {
    await click(label, 'button', sheet);
    await page.waitForSelector(`[data-screen="${kind}-running"][data-phase="proving"]`, { timeout: 30_000 });
    check(/\d+%/.test((await text('.run .stages')) ?? ''), `the proof of ${name} shows no progress: ${await text('.run .stages')}`);
    await shoot(`${name}-proving`);
    return spendDone(label, kind, name);
  };
  /**
   * Waits until `end` of a spend that runs. RAILGUN's public gateway for the circuits' files can be
   * slower than RAILGUN's limit (45 s for each circuit): then it goes on as a user does, with "Try
   * again". The engine keeps each file that came. Any other failure stops the check.
   */
  const spendUntil = async (end, label, kind, name) => {
    for (let tries = 1; ; tries++) {
      const how = await until(async () => ((await end()) ? 'end' : (await page.$(`[data-screen="${kind}-failed"]`)) ? 'failed' : false), 300_000);
      if (how === 'end') return;
      const says = await text('.run');
      if (how !== 'failed' || tries === 4 || !says?.includes('Timed out downloading artifact')) throw new Error(`${name} did not end in a block: the screen says "${says}"`);
      log(`${name}: the download of a circuit took too long, again`);
      await click('Try again');
      // The form opens its review by itself. A click on "Review" here could land on the sheet's button, which comes to the same place.
      await page.waitForSelector(`${review}, [data-problem]`, { visible: true, timeout: 180_000 });
      if (!(await page.$(review))) await spendReview();
      await click(label, 'button', sheet);
      await page.waitForSelector(`[data-screen="${kind}-running"]`, { timeout: 30_000 });
    }
  };
  const spendDone = async (label, kind, name) => {
    await spendUntil(() => page.$(`[data-screen="${kind}-done"]`), label, kind, name);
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
  check(shown.startsWith('0.005 ETH') && (await exactOf('RAILGUN fee')) === formatUnits(railgunFeeOf(spent), 18) && (await exactOf('Arrives')) === formatUnits(spent - railgunFeeOf(spent), 18), `the review of make public 0.005 ETH shows: ${shown}`);
  // The title "Make public" names the private balance; the "To" line names the address.
  check(!shown.includes('FromPrivate balance') && shown.includes('ToAccount 1'), `the review of make public does not name the receiver once: ${shown}`);
  await paysRight(shown, 'Account 2', 'make public 0.005 ETH');
  let fee = await feeIn();
  let before2 = await ethOf(second);
  let giveCircuits;
  circuits.held = new Promise((done) => (giveCircuits = done));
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
  circuits.held = null;
  giveCircuits();
  await page.locator('[data-progress] .prog-top').click();
  let r = await spendDone('Make public', 'move', 'unshield-eth');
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
  check(shown.startsWith('1.5 USDC') && (await exactOf('RAILGUN fee')) === formatUnits(railgunFeeOf(spent), 6) && (await exactOf('Arrives')) === formatUnits(spent - railgunFeeOf(spent), 6), `the review of make public 1.5 USDC shows: ${shown}`);
  await paysRight(shown, 'Account 2', 'make public 1.5 USDC');
  fee = await feeIn();
  r = await spendConfirm('Make public', 'move', 'unshield-usdc');
  await spendRecord(r, 'unshield', second, 'make public 1.5 USDC');
  check((await usdcOf(second)) === spent - railgunFeeOf(spent), `Account 2 has ${await usdcOf(second)} USDC base units, not what the review said arrives`);
  if (!sponsored) check((await ethOf(second)) === before2 - (await feeOf(r.hash)) && (await feeOf(r.hash)) <= units(fee ?? '0'), 'Account 2 did not pay exactly the fee of the USDC make public');
  await privateTokenIs(USDC, usdc - spent, 'after make public 1.5 USDC');
  log('1.5 USDC is public');

  // 5c. A private payment of 0.002 ETH to the second wallet's 0zk address: no RAILGUN fee; the first account pays the gas.
  wethLeft = await privateOf(WETH);
  spent = units('0.002');
  let before1 = await ethOf(me.address);
  await payForm(theirs, 'Sepolia Ether', '0.002');
  shown = await spendReview();
  await shoot('transfer-review');
  check(shown.startsWith('0.002 ETH') && !shown.includes('RAILGUN fee') && shown.includes('FromPrivate balance') && chainSays(shown, 'shows', 'RAILGUN transaction') && chainSays(shown, 'hides', 'Sender · Receiver · Amount'), `the review of the private payment shows: ${shown}`);
  await paysRight(shown, 'Account 1', 'the private payment');
  r = await spendConfirm('Send', 'send', 'transfer');
  await spendRecord(r, 'transfer', address, 'the private payment');
  check(r?.to === theirs, `the private payment went to ${r?.to}`);
  if (!sponsored) check((await ethOf(me.address)) === before1 - (await feeOf(r.hash)), 'Account 1 did not pay exactly the fee of the private payment');
  await privateTokenIs(WETH, wethLeft - spent, 'after the private payment');
  log("0.002 ETH went to the second wallet's 0zk address");

  // 5d. A payment of 0.001 ETH from the private balance to a 0x address outside the wallet.
  wethLeft = await privateOf(WETH);
  spent = units('0.001');
  await payForm(OUTSIDE, 'Sepolia Ether', '0.001');
  shown = await spendReview();
  await shoot('unshield-outside-review');
  check(shown.startsWith('0.001 ETH') && (await exactOf('Arrives')) === formatUnits(spent - railgunFeeOf(spent), 18) && chainSays(shown, 'hides', 'Sender'), `the review of the payment to ${OUTSIDE} shows: ${shown}`);
  await paysRight(shown, 'Account 1', 'the payment to a 0x address');
  r = await spendConfirm('Send', 'send', 'unshield-outside');
  await spendRecord(r, 'unshield', address, 'the payment to a 0x address');
  let outside = await ethOf(OUTSIDE);
  check(outside === spent - railgunFeeOf(spent), `the address outside the wallet has ${outside} wei, not what the review said arrives`);
  await privateTokenIs(WETH, wethLeft - spent, 'after the payment to a 0x address');
  log('0.001 ETH went to a 0x address');

  // 5e. The swaps: ETH and USDC, on Sepolia's Uniswap v4 pools on the fork. In the private balance,
  // each with its proof, and who pays the network fee by the same rule (no receiver); in Account 1,
  // with the approves of a swap of USDC. The review gives the quote; the amounts come from the fork
  // and from the core's state.
  /** The form of a swap: `source` pays (its title), `asset` is sold, `get` is bought. */
  const swapForm = async (source, asset, amount, get) => {
    await screen('home');
    await click('Swap', 'button', '.acts');
    await screen('swap');
    if (!(await text('[data-pick="source"]'))?.includes(source)) {
      await page.locator('[data-pick="source"]').click();
      await sheetIs('source');
      await click(source, 'button.row', sheet);
      await sheetGone();
    }
    await fill(asset, amount);
    if (!(await text('[data-pick="get"]'))?.includes(get)) {
      await page.locator('[data-pick="get"]').click();
      await sheetIs('get');
      await click(get, 'button.row', sheet);
      await sheetGone();
    }
    // What the chain shows and the network fee are on the review only.
    check(!(await page.$('[data-screen="swap"] [data-chain]')) && !((await text('[data-screen="swap"]')) ?? '').includes('Network fee'), `the swap form says before its review: ${await text('[data-screen="swap"]')}`);
  };
  /** The least that a review says, in base units of the bought token: "At least" and, for a private swap, what arrives. Exact, from the line's `title`: the text rounds it down. */
  const leastIn = async (name, decimals) => units((await exactOf(name)) ?? '0', decimals);
  /** A transaction of a public swap: confirmed, then its screen's result. Gives the newest record. */
  const publicStep = async (label, name) => {
    await click(label, 'button', sheet);
    await screen('swap-running');
    await screen('swap-done', 120_000).catch(async () => {
      throw new Error(`${name} did not end in a block: the screen says "${await text('.run')}"`);
    });
    await shoot(`${name}-done`);
    return newest();
  };

  /**
   * What a private swap gave, as its row and its details show it: the private history gives it, some
   * seconds after the balances (`want`: the private balance's real change of the bought token).
   */
  const gaveShown = async (title, unit, decimals, want, name) => {
    await screen('home');
    await activityTab();
    const rowOf = () => page.$$eval('[data-list="activity"] .row', (rows, title) => rows.find((x) => x.textContent.includes(`${title}Private swap`))?.textContent.trim() ?? '', title);
    const row = await until(async () => ((await rowOf()).endsWith(unit) ? rowOf() : false), 2 * 60_000);
    check(!!row, `the row of the private swap ${title} does not show what it gave: "${await rowOf()}"`);
    await page.$$eval('[data-list="activity"] .row', (rows, title) => rows.find((x) => x.textContent.includes(`${title}Private swap`))?.click(), title);
    await sheetIs('activity');
    const details = (await text(`${sheet} [data-sheet="activity"]`)) ?? '';
    const got = /Got([\d,.]+)/.exec(details)?.[1]?.replaceAll(',', '');
    check(!!want && got !== undefined && units(got, decimals) === want, `the details of the private swap ${title} say "Got ${got}", not the private balance's change of ${formatUnits(want || 0n, decimals)} ${unit}: ${details}`);
    await shoot(`${name}-details`);
    await page.keyboard.press('Escape');
    await sheetGone();
  };

  // 5e-1. A private swap of 0.002 ETH for USDC. The review shows the quote, the least, RAILGUN's fee
  // on the way out and on what comes back, and who pays the network fee, before the confirmation.
  wethLeft = await privateOf(WETH);
  usdc = await privateOf(USDC);
  spent = units('0.002');
  before1 = await ethOf(me.address);
  await swapForm('Private balance', 'Sepolia Ether', '0.002', 'USD Coin');
  shown = await spendReview();
  await shoot('swap-private-review');
  const usdcLeast = await leastIn('At least', 6);
  const usdcArrives = await leastIn('Arrives private', 6);
  check(
    shown.startsWith('0.002 ETH') && /You get~?[\d,.]+ USDC/.test(shown) && !shown.includes('≈') && (await exactOf('RAILGUN fee')) === formatUnits(railgunFeeOf(spent), 18) && shown.includes('ETH + 0.25% of what comes back') && usdcLeast > 0n && usdcArrives === usdcLeast - railgunFeeOf(usdcLeast),
    `the review of the private swap shows: ${shown}`,
  );
  check(shown.includes('InPrivate balance · Sepolia') && chainSays(shown, 'shows', 'RAILGUN swap · Tokens · Amounts') && chainSays(shown, 'hides', 'Who swapped'), `the review of the private swap does not say where it swaps: ${shown}`);
  await paysRight(shown, 'Account 1', 'the private swap');
  fee = await feeIn();
  r = await spendConfirm('Swap', 'swap', 'swap-private');
  await spendRecord(r, 'swap', address, 'the private swap');
  if (!sponsored) check((await ethOf(me.address)) === before1 - (await feeOf(r.hash)) && (await feeOf(r.hash)) <= units(fee ?? '0'), 'Account 1 did not pay exactly the fee of the private swap, within the review');
  await privateTokenIs(WETH, wethLeft - spent, 'after the private swap');
  const gotUsdc = await until(async () => ((await privateOf(USDC)) - usdc >= usdcArrives ? (await privateOf(USDC)) - usdc : false), 5 * 60_000);
  check(!!gotUsdc, `after the private swap, the private balance has ${(await privateOf(USDC)) - usdc} base units of USDC more, not at least ${usdcArrives}`);
  log(`0.002 ETH swapped privately for ${formatUnits(gotUsdc || 0n, 6)} USDC (at least ${formatUnits(usdcArrives, 6)})`);
  await gaveShown('ETH to USDC', 'USDC', 6, gotUsdc, 'swap-private');

  // 5e-2. The private swap back: 1 USDC for ETH. The SDK holds it until the last swap is settled.
  wethLeft = await privateOf(WETH);
  usdc = await privateOf(USDC);
  spent = units('1', 6);
  await swapForm('Private balance', 'USD Coin', '1', 'Sepolia Ether');
  shown = await spendReview();
  await shoot('swap-back-review');
  const wethArrives = await leastIn('Arrives private', 18);
  check(shown.startsWith('1 USDC') && (await exactOf('RAILGUN fee')) === formatUnits(railgunFeeOf(spent), 6) && shown.includes('USDC + 0.25% of what comes back') && wethArrives > 0n, `the review of the swap back shows: ${shown}`);
  await paysRight(shown, 'Account 1', 'the swap back');
  r = await spendConfirm('Swap', 'swap', 'swap-back');
  await spendRecord(r, 'swap', address, 'the swap back');
  await privateTokenIs(USDC, usdc - spent, 'after the swap back');
  const gotWeth = await until(async () => ((await privateOf(WETH)) - wethLeft >= wethArrives ? (await privateOf(WETH)) - wethLeft : false), 5 * 60_000);
  check(!!gotWeth, `after the swap back, the private balance has ${(await privateOf(WETH)) - wethLeft} wei of WETH more, not at least ${wethArrives}`);
  log(`1 USDC swapped privately for ${formatUnits(gotWeth || 0n, 18)} ETH`);
  await gaveShown('USDC to ETH', 'ETH', 18, gotWeth, 'swap-back');
  if (sponsored) check(sponsor.sent.length === 6, `the stand-in sent ${sponsor.sent.length} spends, not 6`);

  // 5e-3. A public swap of 0.002 ETH for USDC from Account 1: one transaction. The address pays
  // exactly the amount and the fee, and gets at least the least.
  let ethBefore = await ethOf(me.address);
  let usdcBefore = await usdcOf(me.address);
  spent = units('0.002');
  await swapForm('Account 1', 'Sepolia Ether', '0.002', 'USD Coin');
  shown = await toReview();
  await shoot('swap-public-review');
  const publicLeast = await leastIn('At least', 6);
  check(shown.startsWith('0.002 ETH') && /You get~?[\d,.]+ USDC/.test(shown) && !shown.includes('≈') && publicLeast > 0n && !shown.includes('RAILGUN fee') && shown.includes('InAccount 1 · Sepolia') && !!(await feeIn()), `the review of the public swap shows: ${shown}`);
  check(chainSays(shown, 'shows', 'Your address · Swap · Tokens · Amounts'), `the public swap's review says the chain shows: ${shown}`);
  fee = await feeIn();
  r = await publicStep('Swap', 'swap-public');
  check(r?.kind === 'public-swap' && r.status === 'confirmed' && r.account === address, `the record of the public swap: ${JSON.stringify(r)}`);
  paid = r ? await feeOf(r.hash) : 0n;
  check((await ethOf(me.address)) === ethBefore - spent - paid && paid <= units(fee ?? '0'), 'Account 1 did not pay exactly 0.002 ETH and the fee, within the review');
  const publicGot = (await usdcOf(me.address)) - usdcBefore;
  check(publicGot >= publicLeast, `Account 1 got ${publicGot} base units of USDC, less than the least ${publicLeast}`);
  // Both balances read again after the swap: the pages get the new USDC.
  await publicIs(USDC, await usdcOf(me.address));
  await click('Done');
  log(`0.002 ETH swapped from Account 1 for ${formatUnits(publicGot, 6)} USDC`);

  // 5e-4. A public swap of 5 USDC for ETH: an approve of Permit2, Permit2's approve of the router,
  // then the swap, each with its own review and fee. The page closes while the second approve waits
  // for a block; home then shows the next step.
  spent = units('5', 6);
  usdcBefore = await usdcOf(me.address);
  ethBefore = await ethOf(me.address);
  await swapForm('Account 1', 'USD Coin', '5', 'Sepolia Ether');
  shown = await toReview();
  await shoot('swap-approve-review');
  check(shown.startsWith('5 USDC') && shown.includes('3 transactions, each with its own fee.') && shown.includes('This approve lets Permit2 move exactly 5 USDC') && shown.includes('SpenderPermit2') && !!(await feeIn()) && (await page.$(`${review} [data-steps="3"] .stages`)) !== null, `the review of the approve of Permit2 shows: ${shown}`);
  fee = await feeIn();
  r = await publicStep('Approve', 'swap-approve');
  check(r?.kind === 'approve' && r.status === 'confirmed' && r.to?.toLowerCase() === PERMIT2, `the record of the approve of Permit2: ${JSON.stringify(r)}`);
  paid = r ? await feeOf(r.hash) : 0n;
  check((await usdcAllowance(me.address, PERMIT2)) === spent, `the allowance of Permit2 after its approve is ${await usdcAllowance(me.address, PERMIT2)}, not exactly 5 USDC`);
  check((await ethOf(me.address)) === ethBefore - paid && paid <= units(fee ?? '0'), 'the approve of Permit2 did not cost exactly its fee, within the review');
  await click('Go to the next step');
  await page.waitForSelector(review, { visible: true, timeout: 120_000 });
  shown = await text(review);
  await shoot('swap-permit2-review');
  check(shown.startsWith('5 USDC') && shown.includes("Spender") && shown.includes("Uniswap's router ·") && shown.includes('The next one swaps') && !!(await feeIn()), `the review of Permit2's approve shows: ${shown}`);
  fee = await feeIn();
  ethBefore = await ethOf(me.address);
  await rpc('evm_setAutomine', [false]);
  await click('Approve', 'button', sheet);
  await screen('swap-running');
  await page.waitForSelector('[data-phase="pending"]', { timeout: 60_000 });
  await page.close();
  page = await open();
  await screen('home', 60_000);
  await activityTab();
  await page.waitForSelector('[data-screen="home"] [data-progress="pending"]', { visible: true, timeout: 60_000 }).catch(() => check(false, "a page that opens while Permit2's approve waits does not show it"));
  check(((await text('[data-progress="pending"]')) ?? '').includes('Approve'), `home shows "${await text('[data-progress="pending"]')}" for Permit2's approve`);
  await rpc('evm_setAutomine', [true]);
  await rpc('evm_mine');
  await page.waitForSelector('[data-screen="home"] [data-progress="done"]', { visible: true, timeout: 60_000 }).catch(() => check(false, "home does not show the next step after Permit2's approve"));
  check(((await text('[data-progress="done"]')) ?? '').includes('Open it for the next step') && (await page.$eval('[data-progress="done"] [data-next]', (el) => el.dataset.next).catch(() => null)) === 'swap', `the next step of the swap on home says "${await text('[data-progress="done"]')}"`);
  await shoot('swap-next-step', '[data-progress]');
  r = await newest();
  check(r?.kind === 'approve' && r.status === 'confirmed' && r.to?.toLowerCase() === ROUTER, `the record of Permit2's approve: ${JSON.stringify(r)}`);
  paid = r ? await feeOf(r.hash) : 0n;
  check((await permit2Allowance(me.address)) === spent, `Permit2's allowance of the router is ${await permit2Allowance(me.address)}, not exactly 5 USDC`);
  check((await ethOf(me.address)) === ethBefore - paid && paid <= units(fee ?? '0'), "Permit2's approve did not cost exactly its fee, within the review");
  await page.locator('[data-progress="done"] .prog-top').click();
  await screen('swap-done');
  await click('Go to the next step');
  await page.waitForSelector(review, { visible: true, timeout: 120_000 });
  shown = await text(review);
  await shoot('swap-usdc-review');
  const ethLeast = await leastIn('At least', 18);
  check(shown.startsWith('5 USDC') && /You get~?[\d,.]+ ETH/.test(shown) && !shown.includes('≈') && ethLeast > 0n && !shown.includes('transactions'), `the review of the swap of USDC shows: ${shown}`);
  fee = await feeIn();
  ethBefore = await ethOf(me.address);
  r = await publicStep('Swap', 'swap-usdc');
  check(r?.kind === 'public-swap' && r.status === 'confirmed', `the record of the swap of USDC: ${JSON.stringify(r)}`);
  paid = r ? await feeOf(r.hash) : 0n;
  check((await usdcOf(me.address)) === usdcBefore - spent, `Account 1 has ${await usdcOf(me.address)} USDC base units, not exactly 5 USDC less`);
  const ethGot = (await ethOf(me.address)) - ethBefore + paid;
  check(ethGot >= ethLeast && paid <= units(fee ?? '0'), `Account 1 got ${ethGot} wei for 5 USDC (at least ${ethLeast}), and paid ${paid} wei of fee (at most ${fee} ETH)`);
  // Nothing stays allowed after the swap.
  check((await usdcAllowance(me.address, PERMIT2)) === 0n && (await permit2Allowance(me.address)) === 0n, `after the swap, Permit2 has ${await usdcAllowance(me.address, PERMIT2)} and the router ${await permit2Allowance(me.address)} of USDC`);
  await click('Done');
  log(`5 USDC swapped from Account 1 for ${formatUnits(ethGot, 18)} ETH`);

  // 5e-5. A pair that the wallet cannot swap (WETH for USDC) shows a toast at the review, and nothing is sent.
  const swapNonce = await fork.getTransactionCount(me.address);
  const recordCount = (await states()).send?.transactions?.length;
  await swapForm('Account 1', 'Wrapped Ether', '0.001', 'USD Coin');
  await click('Review');
  await page.waitForSelector('.toast', { visible: true, timeout: 60_000 });
  check(((await text('.toast')) ?? '').includes('Only ETH and USDC can be swapped on Sepolia now.'), `the swap of WETH says: ${await text('.toast')}`);
  check(!(await page.$(review)), 'the swap of WETH opened a review');
  await shoot('swap-not-yet');
  check((await fork.getTransactionCount(me.address)) === swapNonce && (await states()).send?.transactions?.length === recordCount, 'the swap of WETH sent a transaction');
  // The toast can cover the bar's button.
  await page.$eval('button[aria-label="Back"]', (b) => b.click());
  await screen('home');
  log('the swaps');

  // 5f. "Max" of a payment of ETH to the same address: the whole spendable WETH, whoever pays the fee.
  wethLeft = await privateOf(WETH);
  await payForm(OUTSIDE, 'Sepolia Ether', 'Max');
  shown = await spendReview();
  await shoot('unshield-max-review');
  const max = units(/^([\d.]+) ETH/.exec(shown ?? '')?.[1] ?? '0');
  check(max === wethLeft, `"Max" of ${wethLeft} wei of private WETH shows ${max} wei`);
  if (sponsored) {
    // A lock after the sponsor sent it, and before its answer: the lock asks first. After the unlock the
    // record is there with no hash, and the wallet finds the hash on the chain, by the spend's nullifiers.
    let letGo;
    sponsor.held = new Promise((done) => (letGo = done));
    await click('Send', 'button', sheet);
    await page.waitForSelector('[data-screen="send-running"]', { timeout: 30_000 });
    await spendUntil(async () => sponsor.sent.length === 7, 'Send', 'send', 'unshield-max');
    await click('Back to the wallet');
    await screen('home');
    await page.locator('button[aria-label="Lock the wallet"]').click();
    await sheetIs('lock');
    check(!!(await page.$(`${sheet} [data-running="sending"]`)), `the question before the lock says: ${await text(sheet)}`);
    await shoot('lock-asks');
    const kept = await newest();
    check(kept?.kind === 'unshield' && kept.status === 'pending' && kept.hash === null, `the record before the sponsor's answer: ${JSON.stringify(kept)}`);
    await click('Lock now', 'button', sheet);
    await screen('unlock');
    letGo();
    sponsor.held = null;
    await page.locator('input[type="password"]').fill(PASSWORD);
    await page.locator('[data-screen="unlock"] button[type="submit"]:not([disabled])').click();
    await screen('home', 180_000);
    const found = await until(async () => {
      const x = await newest();
      return x?.id === kept?.id && x.hash !== null && x.status === 'confirmed' ? x : false;
    }, 5 * 60_000);
    check(found && found.hash.toLowerCase() === sponsor.sent[6].toLowerCase(), `after the unlock, the record of the interrupted spend: ${JSON.stringify(await newest())}; the stand-in sent ${sponsor.sent[6]}`);
    log('the wallet found a spend that a lock interrupted');
  }
  r = sponsored ? await newest() : await spendConfirm('Send', 'send', 'unshield-max');
  await spendRecord(r, 'unshield', address, '"Max"');
  check((await ethOf(OUTSIDE)) === outside + max - railgunFeeOf(max), `after "Max", the address outside has ${await ethOf(OUTSIDE)} wei, not ${outside + max - railgunFeeOf(max)}`);
  await privateTokenIs(WETH, 0n, 'after "Max"');
  log('"Max" left nothing of WETH in the private balance');
  if (sponsored) check(sponsor.sent.length === 7, `the stand-in sent ${sponsor.sent.length} spends, not 7`);

  // 6. The activity: four make private, two approves of a make private, two make public, three
  // payments from the private balance, two private swaps, two public swaps and their two approves,
  // each in a block, also after a lock. A payment from the private balance has no public address of
  // the wallet: the sponsor's record has the 0zk address as its account. The eleven private
  // transactions are in the private history too, by the same hash: each is still one row.
  const ROWS = 17;
  const PRIVATE_KINDS = ['shield', 'unshield', 'transfer', 'swap'];
  /** Waits until the private history that the pages get has each private transaction of the records, and nothing else. */
  const historyLoaded = async (what) => {
    const ok = await until(async () => {
      const s = await states();
      const hashes = (s.send?.transactions ?? []).filter((t) => PRIVATE_KINDS.includes(t.kind)).map((t) => t.hash.toLowerCase());
      const items = s.privateHistory?.items ?? [];
      return hashes.length === 11 && items.length === 11 && items.every((i) => hashes.includes(i.txid.toLowerCase())) && !Object.keys(s.privateHistory.errors).length;
    }, 3 * 60_000);
    const s = await states();
    check(ok, `${what}: the private history has ${JSON.stringify((s.privateHistory?.items ?? []).map((i) => [i.kind, i.txid.slice(0, 10)]))}, errors ${JSON.stringify(s.privateHistory?.errors)}`);
  };
  const activity = async (n = ROWS) => {
    await screen('home');
    await activityTab();
    await page.waitForFunction((n) => document.querySelectorAll('[data-list="activity"] .row').length === n, { timeout: 30_000 }, n).catch(() => {});
    return page.$$eval('[data-list="activity"] .row', (r) => r.map((x) => x.textContent));
  };
  let rows = [];
  const count = (label) => rows.filter((x) => x.includes(label)).length;
  const rowsRight = () =>
    rows.length === ROWS &&
    count('Made private') === 4 &&
    count('For a make private') === 2 &&
    count('For a swap') === 2 &&
    count('Made public') === 2 &&
    count('Private · Sent') === 3 &&
    count('Private swap') === 2 &&
    rows.filter((x) => /(ETH to USDC|USDC to ETH)Swap/.test(x)).length === 2 &&
    !rows.some((x) => /Waiting|Failed|Received|Time unknown/.test(x));
  await historyLoaded('before the lock');
  rows = await activity();
  check(rowsRight(), `the activity shows: ${rows.join(' | ')}`);
  await shoot('activity', '[data-list="activity"]');
  /** The details of the first row that has `label`: each kind says what the chain shows. */
  /** The state of the last details that `detailsOf` opened. */
  let detailsStatus = null;
  const detailsOf = async (label, name) => {
    await page.$$eval('[data-list="activity"] .row', (r, label) => r.find((x) => x.textContent.toLowerCase().includes(label.toLowerCase())).click(), label);
    await sheetIs('activity');
    const shown = (await text(`${sheet} [data-sheet="activity"]`)) ?? '';
    detailsStatus = await page.$eval(`${sheet} [data-sheet="activity"]`, (el) => el.dataset.status);
    check(((await text(sheet)) ?? '').includes('The chain shows'), `the details of "${label}" do not say what the chain shows`);
    await shoot(`activity-${name}`);
    await page.keyboard.press('Escape');
    await sheetGone();
    return shown;
  };
  // The private payment to the second wallet's 0zk address.
  const details = await detailsOf('0zk1', 'transfer');
  // A confirmed transaction has no "Status" line: its state is in `data-status`.
  check(detailsStatus === 'confirmed' && !details.includes('Status') && details.includes('BalancePrivate') && details.includes('To0zk1') && !details.includes('Address'), `the details of the private payment say: ${details}`);
  await detailsOf('Made private', 'shield');
  await detailsOf('Made public', 'unshield');
  await detailsOf(OUTSIDE.slice(0, 6), 'unshield-outside');
  await detailsOf('For a swap', 'approve');
  await page.locator('button[aria-label="Lock the wallet"]').click();
  await screen('unlock');
  const locked = await states();
  check(locked.transfer?.phase === 'idle' && !locked.send?.transactions.length && !locked.privateHistory?.items.length, 'the core keeps a transaction, a record or the private history for the pages after the lock');
  const unlockedAt = Date.now();
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.locator('[data-screen="unlock"] button[type="submit"]:not([disabled])').click();
  await screen('home', 180_000);
  log(`home ${((Date.now() - unlockedAt) / 1000).toFixed(1)} s after the unlock`);
  await historyLoaded('after the lock');
  rows = await activity();
  const records = (await states()).send?.transactions ?? [];
  check(rowsRight() && records.length === ROWS && records.every((x) => x.status === 'confirmed'), `after the lock: ${rows.join(' | ')}; records ${JSON.stringify(records.map((x) => [x.kind, x.status]))}`);
  await gaveShown('ETH to USDC', 'USDC', 6, gotUsdc, 'swap-private-unlocked');
  await shoot('activity-unlocked', '[data-list="activity"]');
  log('activity');

  // 7. The one-time addresses. Each payment to a 0x address and each private swap ran at an address of
  // its own: a type 4 transaction to it, and the wallet never shows that address as a receiver.
  const runs = [];
  for (const x of records.filter((x) => x.kind === 'unshield' || x.kind === 'swap')) {
    const tx = await fork.getTransaction(x.hash);
    runs.push({ ...x, at: tx.to.toLowerCase(), type: tx.type, data: tx.data });
  }
  const mine = [address, second, OUTSIDE.toLowerCase()];
  check(runs.length === 6 && runs.every((x) => x.type === 4 && !mine.includes(x.at)) && new Set(runs.map((x) => x.at)).size === 6, `the spends did not run at 6 different one-time addresses: ${JSON.stringify(runs.map((x) => [x.kind, x.type, x.at]))}`);
  const named = ((await states()).privateHistory?.items ?? []).flatMap((i) => i.unshielded.map((m) => m.address?.toLowerCase()));
  check(!runs.some((x) => named.includes(x.at)), 'the private history names a one-time address as a receiver');
  for (const x of runs) check((await ethOf(x.at)) === 0n && (await wethOf(x.at)) === 0n && (await usdcOf(x.at)) === 0n, `money stayed at the one-time address ${x.at} of a ${x.kind}`);

  // Money comes back to two of them, as a refund does: ETH, WETH and USDC to the payment's, WETH to a swap's.
  const sendBack = async (tx) => (await (await me.sendTransaction(tx)).wait()).hash;
  const TRANSFER = new Interface(['function transfer(address to, uint256 value)']);
  const payment = runs.find((x) => x.kind === 'unshield' && x.to?.toLowerCase() === OUTSIDE.toLowerCase());
  const swapped = runs.find((x) => x.kind === 'swap');
  await sendBack({ to: payment.at, value: units('0.003') });
  await sendBack({ to: WETH, data: TRANSFER.encodeFunctionData('transfer', [payment.at, units('0.001')]) });
  await sendBack({ to: USDC, data: TRANSFER.encodeFunctionData('transfer', [payment.at, units('2', 6)]) });
  await sendBack({ to: WETH, data: TRANSFER.encodeFunctionData('transfer', [swapped.at, units('0.004')]) });

  // A stranger cannot take it: not with the relay's calls, and not with the wallet's own old call again.
  const RELAY = new Interface([
    'function transfer(((uint8 tokenType, address tokenAddress, uint256 tokenSubID) token, address to, uint256 value)[] transfers)',
    'function multicall(bool requireSuccess, (address to, bytes data, uint256 value)[] calls, uint256 nonce, bytes signature)',
  ]);
  const stranger = Wallet.createRandom();
  const take = RELAY.encodeFunctionData('transfer', [[{ token: { tokenType: 0, tokenAddress: USDC, tokenSubID: 0n }, to: stranger.address, value: 0n }]]);
  const asMulticall = RELAY.encodeFunctionData('multicall', [true, [{ to: payment.at, data: take, value: 0n }], 1n, await stranger.signMessage('mine')]);
  const runsAs = (from, data) => fork.call({ from, to: payment.at, data }).then(() => true, () => false);
  for (const [what, data] of [['transfer', take], ['multicall', asMulticall], ["the wallet's old call", payment.data]]) check(!(await runsAs(stranger.address, data)), `a stranger can run ${what} at a one-time address`);
  // The same call from the address itself does run: the check's data is right.
  check(await runsAs(payment.at, take), 'the transfer of the check does not run from the address itself');

  /** Runs `f` in the core's page, with the wallet of a fork build. An error gives its message. */
  const inCore = (f, ...args) => core.evaluate(f, ...args).catch((e) => ({ error: e.message }));
  const refunds = () => inCore(() => globalThis.enderWallet.refunds.getState().refunds.map((x) => [x.address, x.token, x.raw].join()).sort());
  await inCore(() => globalThis.enderWallet.refunds.check());
  const wanted = [[payment.at, null, units('0.003')], [payment.at, WETH, units('0.001')], [payment.at, USDC, units('2', 6)], [swapped.at, WETH, units('0.004')]].map((x) => x.join()).sort();
  const seen = await refunds();
  check(JSON.stringify(seen) === JSON.stringify(wanted), `the wallet found these refunds: ${JSON.stringify(seen)}, not ${JSON.stringify(wanted)}`);
  log('the wallet found the money at its one-time addresses');

  /** Brings the balance of a token at a one-time address back to the private balance. `silent`: the sponsor sends it and does not say so. */
  const recover = async (at, token, raw, silent = false) => {
    const shielded = token ?? WETH;
    const before = await privateOf(shielded);
    const balance = await ethOf(me.address);
    if (silent) sponsor.silent = true;
    const result = await inCore(
      async (from, at, token) => {
        const { spend } = globalThis.enderWallet;
        const p = await spend.previewRecover({ network: 'sepolia', from, address: at, token });
        return { p, ...(await spend.send(p).then((hash) => ({ hash }), (e) => ({ error: e.message }))) };
      },
      sponsored ? 'sponsor' : 0,
      at,
      token,
    );
    if (silent) {
      sponsor.silent = false;
      check(!result.hash && /may still arrive/.test(result.error ?? ''), `the sponsor sent a recovery and did not say so: ${JSON.stringify(result).slice(0, 400)}`);
      // The scan finds it by the note that it makes.
      await inCore(() => globalThis.enderWallet.balances.refresh());
      result.hash = sponsor.sent.at(-1);
    }
    if (!result.hash) throw new Error(`the recovery from ${at} failed: ${result.error}`);
    const x = await until(async () => ((await newest())?.hash === result.hash && (await newest()).status === 'confirmed' ? newest() : false), 60_000);
    await spendRecord(x || null, 'recover', address, `the recovery of ${raw} of ${token ?? 'ETH'}`);
    check(result.p.amount === raw.toString() && result.p.railgunFee === railgunFeeOf(raw).toString(), `the preview of the recovery: ${JSON.stringify(result.p)}`);
    if (!sponsored) check(balance - (await ethOf(me.address)) === (await feeOf(result.hash)) && (await feeOf(result.hash)) <= BigInt(result.p.maxFee), 'Account 1 did not pay exactly the fee of the recovery, within the preview');
    await privateTokenIs(shielded, before + raw - railgunFeeOf(raw), `after the recovery of ${token ?? 'ETH'}`);
  };
  await recover(payment.at, null, units('0.003'));
  // Exactly the ETH: the WETH that is there too stays.
  check((await wethOf(payment.at)) === units('0.001') && (await ethOf(payment.at)) === 0n, `after the recovery of the ETH, the address has ${await wethOf(payment.at)} wei of WETH and ${await ethOf(payment.at)} wei`);
  // The second and the third call at the same address: the relay's nonce moved.
  await recover(payment.at, USDC, units('2', 6));
  await recover(payment.at, WETH, units('0.001'));
  await recover(swapped.at, WETH, units('0.004'), sponsored);
  const none = await until(async () => ((await refunds()).length === 0 ? true : false), 60_000);
  check(none, `after the recoveries, the wallet still shows refunds: ${JSON.stringify(await refunds())}`);
  log('the refunds are in the private balance');

  // 7b. Swaps across the two balances, with the SDK's one function: no screen has them yet. Private ETH
  // for USDC at the address outside, which gets all that the swap gives; then ETH of Account 1 for USDC
  // in the private balance, in one transaction of Account 1's own address: exactly the least goes in, and the rest stays.
  const across = async (request) => {
    const result = await inCore(async (request) => {
      const { pay } = globalThis.enderWallet;
      const p = await pay.preview(request);
      return { p, ...(await pay.send(p).then((hash) => ({ hash }), (e) => ({ error: e.message }))) };
    }, request);
    if (!result.hash) throw new Error(`the swap ${JSON.stringify(request)} failed: ${result.error}`);
    const x = await until(async () => ((await newest())?.hash === result.hash && (await newest()).status === 'confirmed' ? newest() : false), 60_000);
    check(!!x, `the record of the swap across: ${JSON.stringify(await newest())}`);
    return { ...result, record: x };
  };
  const spare = { weth: await privateOf(WETH), usdc: await privateOf(USDC), outside: await usdcOf(OUTSIDE), own: await usdcOf(me.address) };
  const away = await across({ from: { network: 'sepolia', at: 'private' }, to: { network: 'sepolia', at: OUTSIDE }, token: null, buy: USDC, amount: '0.002' });
  const arrived = (await usdcOf(OUTSIDE)) - spare.outside;
  check(arrived >= BigInt(away.p.arrives.least) && away.p.backFee === null, `the address outside got ${arrived} units of USDC; the preview: ${JSON.stringify(away.p.arrives)}`);
  check(away.record?.kind === 'swap' && away.record.receiver === OUTSIDE.toLowerCase() && away.record.buy === USDC.toLowerCase(), `the record of the swap to an address: ${JSON.stringify(away.record)}`);
  const awayAt = (await fork.getTransaction(away.hash)).to;
  check((await ethOf(awayAt)) === 0n && (await wethOf(awayAt)) === 0n && (await usdcOf(awayAt)) === 0n, `money stayed at the one-time address ${awayAt} of the swap to an address`);
  await privateTokenIs(WETH, spare.weth - units('0.002'), 'after the swap to an address');
  log(`0.002 private ETH gave ${arrived} units of USDC to a 0x address`);

  const inside = await across({ from: { network: 'sepolia', at: 0 }, to: { network: 'sepolia', at: 'private' }, token: null, buy: USDC, amount: '0.001' });
  const least = BigInt(inside.p.swap.minOut);
  check(inside.p.arrives.least === (least - railgunFeeOf(least)).toString() && inside.p.arrives.quote === inside.p.arrives.least, `what arrives in the private balance: ${JSON.stringify(inside.p.arrives)}`);
  check((await fork.getTransaction(inside.hash)).to.toLowerCase() === address && inside.record?.kind === 'public-swap' && inside.record.receiver === 'private', `the record of the swap into the private balance: ${JSON.stringify(inside.record)}`);
  await privateTokenIs(USDC, spare.usdc + least - railgunFeeOf(least), 'after the swap into the private balance');
  const rest = (await usdcOf(me.address)) - spare.own;
  check(rest >= 0n && rest <= BigInt(inside.p.swap.quote) - least + 1n, `${rest} units of USDC stayed at Account 1`);
  log(`0.001 ETH of Account 1 gave ${least} units of USDC to the private balance; ${rest} stayed at the address`);

  // A receiver that refuses ETH: the preview says it, and nothing is sent.
  const refuses = Wallet.createRandom().address;
  await rpc('anvil_setCode', [refuses, '0x5f5ffd']);
  const refused = await inCore((from, to) => globalThis.enderWallet.spend.preview({ kind: 'unshield', network: 'sepolia', from, token: null, amount: '0.001', to }), sponsored ? 'sponsor' : 0, refuses);
  check(/the receiver may refuse it/.test(refused.error ?? ''), `a payment to a receiver that refuses ETH gives: ${JSON.stringify(refused).slice(0, 400)}`);
  // The next address is new again after the recoveries.
  const next = await inCore((from, to) => globalThis.enderWallet.spend.preview({ kind: 'unshield', network: 'sepolia', from, token: null, amount: '0.001', to }), sponsored ? 'sponsor' : 0, OUTSIDE);
  check(!!next.spend?.oneTime && !runs.some((x) => x.at === next.spend.oneTime), `the next one-time address: ${next.spend?.oneTime ?? next.error}`);
  log('a receiver that refuses ETH stops the payment before it is sent');

  // 8. The second wallet received the private payment: its activity has it from the private history
  // alone, with its amount, and no sender (Ender's private payment does not give the sender's address,
  // nor a text). Its private balance got that amount.
  await browser.close();
  ({ b: browser, o: origin } = await launch(profileB));
  page = await open();
  await screen('unlock', 60_000);
  await page.locator('input[type="password"]').fill(PASSWORD);
  await page.locator('[data-screen="unlock"] button[type="submit"]:not([disabled])').click();
  await screen('home', 180_000);
  const read = await until(async () => {
    const scan = (await states()).balances?.scans?.find((x) => x.network === 'sepolia');
    return scan?.status === 'done' || scan?.status === 'error' ? scan : false;
  }, SCAN_MINUTES * 60_000);
  if (read?.status !== 'done') throw new Error(`the second wallet's read of Sepolia did not end: ${JSON.stringify(read)}`);
  await privateIs(units('0.002'), 'the second wallet');
  const got = await until(async () => {
    const items = (await states()).privateHistory?.items ?? [];
    return items.length ? items : false;
  }, 3 * 60_000);
  check(got && got.length === 1 && got[0].kind === 'receive' && got[0].received[0]?.raw === units('0.002').toString() && got[0].received[0]?.address === null && got[0].received[0]?.memo === null, `the second wallet's private history: ${JSON.stringify(got)}`);
  rows = await activity(1);
  check(rows.length === 1 && rows[0].includes('ETH payment') && rows[0].includes('Private · Received') && rows[0].includes('+0.002 ETH'), `the second wallet's activity shows: ${rows.join(' | ')}`);
  // The engine gives a note that its scan found on the fork no time: the row is then of an unknown time, last and not new.
  const unknown = got?.[0]?.time === null;
  const heads = await page.$$eval('[data-list="activity"] .sec h2', (h) => h.map((x) => x.textContent));
  check(unknown ? heads.join() === 'Time unknown' : !heads.includes('Time unknown'), `the receive's time is ${unknown ? 'not known' : 'known'}, and its group is "${heads.join()}"`);
  log(`the receive's time is ${unknown ? 'not known' : 'known'}`);
  await shoot('receiver-activity', '[data-list="activity"]');
  await page.$$eval('[data-list="activity"] .row', (r) => r[0].click());
  await sheetIs('activity');
  const receipt = (await text(sheet)) ?? '';
  check(
    receipt.includes('Received') && receipt.includes('Amount0.002 ETH') && receipt.includes(unknown ? 'TimeNot known' : 'Time') && (!unknown || receipt.includes('Time unknown')) && chainSays(receipt, 'shows', 'RAILGUN transaction') && chainSays(receipt, 'hides', 'Sender · Receiver · Amount') && !(await page.$(`${sheet} [data-claim]`)) && !receipt.includes('From'),
    `the details of the receive say: ${receipt}`,
  );
  await shoot('receiver-details');
  log('the second wallet received 0.002 ETH');
} catch (e) {
  errors.push(e?.message ?? String(e));
  for (const p of (await browser?.pages()) ?? []) {
    const at = await p.$eval('[data-screen]', (el) => el.getAttribute('data-screen')).catch(() => null);
    if (at) errors.push(`stopped at the "${at}" screen: see failure.png`), await p.screenshot({ path: join(shots, 'failure.png') });
  }
} finally {
  await browser?.close().catch(() => {});
  sponsor?.server.close();
  circuits?.server.close();
  anvil.kill();
}

if (errors.length) {
  console.error(`The core's last lines:\n${coreLog.slice(-25).join('\n')}\n`);
  console.error(errors.join('\n'));
  process.exit(1);
}
console.log(`e2e:private (${PAY === 'sponsor' ? 'the sponsor pays' : 'an account pays'}): every step passed in ${((Date.now() - t0) / 1000).toFixed(0)} s. Pictures: ${shots}`);
