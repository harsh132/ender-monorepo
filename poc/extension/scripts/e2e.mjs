// End-to-end check of the extension proof of concept, in Chromium.
//   CHROME=<chromium binary> PHRASE_FILE=<json with "phrase"> bun scripts/e2e.mjs
//
// Run A, new profile: create the vault from the phrase and a password, wait for the scan, close
// and reopen the UI page, read what IndexedDB holds, then scan the profile on disk for plaintext
// (the phrase and the password too). It also adds a public address to the address book, reads the
// public balances on every network, hides and shows the testnets, adds a token (LINK on Sepolia),
// sends 0.5 ETH on a local anvil chain (no real funds; anvil must be on the PATH), and adds a
// network and makes it active.
// Run B, same profile: the vault starts locked; a wrong password and a wrong database key must
// fail; the right password must show the cached balances before the engine scans. Then quick
// unlock: a virtual passkey with PRF turns it on (not with a wrong password), and opens the vault
// after a lock. The address book and the active network are the same after the restart, a removed
// active network gives Sepolia, the added token is there and can be removed, and a lock empties the services' state. The disk is scanned
// again, with the password sealed in local storage.
// Run C, same profile: a reset from the lock screen deletes the wallet, engine and app databases.
// Run D, same profile: a wallet from another phrase opens, and nothing of the first is on disk.
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync, rmSync, statSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { HDNodeWallet, JsonRpcProvider, Wallet, keccak256, parseEther, toUtf8Bytes, verifyMessage } from 'ethers';
import { SignClient } from '@walletconnect/sign-client';
import { SIMPLE_7702_ACCOUNT } from '../../../packages/sdk/src/eip7702.ts';
import { ACCOUNT_CODE } from '../../../packages/sdk/test/simple-7702.ts';

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(app, 'dist');
const profile = join(app, '.cache', 'profile');
const wallet = JSON.parse(readFileSync(process.env.PHRASE_FILE ?? '', 'utf8'));
const phrase = wallet.phrase;
if (!phrase || !process.env.CHROME) throw new Error('Set CHROME and PHRASE_FILE.');
const SCAN_TIMEOUT = 25 * 60_000;
const t0 = Date.now();
// A failed step must not leave Chromium running.
const browsers = new Set();
const bail = async (e) => {
  console.error(`${at()} failed:`, e?.message ?? e);
  for (const b of browsers) await b.close().catch(() => {});
  process.exit(1);
};
process.on('uncaughtException', bail);
process.on('unhandledRejection', bail);
const at = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const result = {};
const failures = [];
const check = (ok, message) => {
  if (!ok) failures.push(message);
};

const launch = async () => {
  const browser = await puppeteer.launch({
    executablePath: process.env.CHROME,
    headless: true,
    userDataDir: profile,
    protocolTimeout: 900_000,
    args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, '--no-first-run'],
  });
  browsers.add(browser);
  browser.on('disconnected', () => browsers.delete(browser));
  const sw = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('background.js'), { timeout: 20000 });
  const id = new URL(sw.url()).host;
  const core = await (await browser.waitForTarget((t) => t.url().endsWith('/offscreen.html'), { timeout: 20000 })).asPage();
  const coreLog = [];
  core.on('console', (m) => {
    const text = m.text();
    coreLog.push({ at: Date.now(), text });
    if (text.startsWith('[poc]') || m.type() === 'error') console.log(`${at()} [core:${m.type()}]`, text.slice(0, 300));
  });
  core.on('pageerror', (e) => console.log(`${at()} [core:pageerror]`, String(e).slice(0, 300)));
  return { browser, id, core, coreLog };
};

const ui = async (browser, id) => {
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.log(`${at()} [ui:pageerror]`, String(e).slice(0, 300)));
  await page.goto(`chrome-extension://${id}/sidepanel.html`);
  await page.waitForSelector('#phase', { timeout: 20000 });
  return page;
};

const text = (page, sel) => page.$eval(sel, (el) => el.textContent ?? '').catch(() => null);
const snapshot = async (page) => ({
  phase: await text(page, '#phase'),
  runtime: await text(page, '#runtime'),
  address: await text(page, '#address'),
  sepolia: await text(page, '#scan-sepolia'),
  scans: await page.$$eval('.scan', (els) => els.map((e) => e.textContent)),
  error: await text(page, '#error'),
  balances: await page.$$eval('.balance', (els) => els.map((e) => e.textContent)),
});

/** The status in a `#scan-sepolia` line: `sepolia: done`, `sepolia: scanning 40% · not checked yet`. */
const statusOf = (line) => /^sepolia: (\w+)/.exec(line ?? '')?.[1] ?? null;

/**
 * A core log line that ends an open's wait: Sepolia's private scan ended, or the balances failed.
 * The mainnets scan in the queue too, with free RPCs unless the build has keyed ones: the e2e does
 * not wait for them.
 */
const PRIVATE_END = /^\[poc\] private (error |.*\bsepolia=(done|error) )/;

/**
 * Sepolia's private scan is done with balance rows, and the page renders exactly the core's state:
 * the same wallet, phase, Sepolia status and balance rows. Matching states are not enough: a late
 * failed write would put both in `error`. A state reaches the page over the port a few ms late,
 * and a balance event can still come after the scan, so the page gets up to 2 s to match.
 */
const matchesCore = async (page, core, label) => {
  let want;
  let got;
  for (let i = 0; i < 20; i++) {
    want = await core.evaluate(() => {
      const s = globalThis.__pocState();
      return {
        address: s.railgunAddress,
        phase: s.phase,
        sepolia: s.scans.find((n) => n.network === 'sepolia')?.status ?? null,
        rows: s.balances.map((b) => `${b.network} ${b.symbol} ${b.amount} · ${b.bucket}${b.builtIn ? '' : ` · added ${b.token}`}`),
      };
    });
    got = await snapshot(page);
    const same =
      got.address === want.address &&
      got.phase === `Phase: ${want.phase}` &&
      statusOf(got.sepolia) === want.sepolia &&
      JSON.stringify(got.balances) === JSON.stringify(want.rows);
    if (same && want.sepolia === 'done' && want.phase !== 'error' && want.rows.length > 0) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  check(false, `${label}: the page does not render the core's state (page ${JSON.stringify(got)}, core ${JSON.stringify(want)})`);
};

/** A test password: the vault holds the phrase; this opens it. It must never reach the disk. */
const PASSWORD = 'Ender e2e Pass 42';
/** The label of the e2e's public address. It is in the encrypted wallet database only. */
const ACCOUNT_LABEL = 'E2E savings 7';
/** The address book's first address: index 0 of MetaMask's path. */
const ACCOUNT_ROW = `0 ${ACCOUNT_LABEL} ${HDNodeWallet.fromPhrase(phrase, undefined, "m/44'/60'/0'/0/0").address.toLowerCase()}`;
const accountRows = (page) => page.$$eval('.account', (els) => els.map((e) => e.textContent));
/** The sample site's row: Canon's path for app.uniswap.org, index 0 (Canon's `appPath` and `dappPurposeId`). */
const SITE_PURPOSE = Number.parseInt(keccak256(toUtf8Bytes('app.uniswap.org')).slice(2, 10), 16) & 0x7fffffff;
const SITE_ROW = `site app.uniswap.org ${HDNodeWallet.fromPhrase(phrase, undefined, `m/44'/60'/1984'/7702'/0'/${SITE_PURPOSE}'/0'`).address.toLowerCase()}`;
const siteRows = (page) => page.$$eval('.site', (els) => els.map((e) => e.textContent));
/** A dapp's WalletConnect client in this script; its site's row in the wallet, on Canon's path for wc.example.org. */
const WC_PROJECT_ID = process.env.WC_PROJECT_ID ?? '';
/** The dapp's icon: a public image that the core must fetch through Nox, and show as a data: URL. */
const WC_ICON = 'https://avatars.githubusercontent.com/u/37784886';
const WC_PURPOSE = Number.parseInt(keccak256(toUtf8Bytes('wc.example.org')).slice(2, 10), 16) & 0x7fffffff;
const WC_ROW = `site wc.example.org ${HDNodeWallet.fromPhrase(phrase, undefined, `m/44'/60'/1984'/7702'/0'/${WC_PURPOSE}'/0'`).address.toLowerCase()}`;
/** The sites that the wallet has at the end: the WalletConnect one first (the newest contact), when it ran. */
const SITE_ROWS = () => (result.walletConnect ? [WC_ROW, SITE_ROW] : [SITE_ROW]);
/** Waits until the network line matches, and returns whether it did. */
const networkIs = (page, line) =>
  page.waitForFunction((want) => document.querySelector('#network')?.textContent === want, { timeout: 15_000, polling: 100 }, line).then(
    () => true,
    () => false,
  );

/** The public balance rows: `network address symbol amount[ · error]`. */
const publicRows = (page) => page.$$eval('.public', (els) => els.map((e) => e.textContent));
/** Waits for a public row that matches `want`, a regular expression. */
const publicRow = (page, want) =>
  page.waitForFunction((w) => [...document.querySelectorAll('.public')].some((e) => new RegExp(w).test(e.textContent ?? '')), { timeout: 30_000, polling: 100 }, want).then(
    () => true,
    () => false,
  );
/** LINK on Sepolia: the token that the e2e adds. */
const LINK = '0x779877a7b0d9e8603169ddbd7836e478b4624789';

/**
 * Clears the field with key presses, then types. A clear through `el.value` does not reach React:
 * a render before the typing puts the old text back.
 */
const fill = async (page, selector, value) => {
  await page.waitForSelector(selector);
  await page.$eval(selector, (el) => el.select());
  await page.keyboard.press('Backspace');
  await page.type(selector, value);
};

/** First run: the phrase and a password make the vault. */
const createWith = async (page, words, password) => {
  await fill(page, '#phrase', words);
  await fill(page, '#password', password);
  await page.click('#submit');
};

/** Later runs: the password opens the vault. */
const unlockWith = async (page, password) => {
  await fill(page, '#password', password);
  await page.click('#submit');
};

/** Waits until Sepolia's private scan ends, or the balances fail. */
const waitSepolia = async (page, timeout) => {
  const done = page.waitForFunction(
    () => /^sepolia: (done|error)/.test(document.querySelector('#scan-sepolia')?.textContent ?? '') || /Phase: error/.test(document.querySelector('#phase')?.textContent ?? ''),
    { timeout, polling: 500 },
  );
  const tick = setInterval(async () => console.log(at(), (await page.$$eval('.scan', (els) => els.map((e) => e.textContent).join(' | ')).catch(() => '')) ?? ''), 30_000);
  try {
    await done;
  } finally {
    clearInterval(tick);
  }
};

// --- Run A ---------------------------------------------------------------------------------
rmSync(profile, { recursive: true, force: true });
mkdirSync(profile, { recursive: true });
{
  const { browser, id, core, coreLog } = await launch();
  let page = await ui(browser, id);
  // An older build kept the engine's store in IndexedDB, in plaintext. Plant one: the first open
  // must delete it.
  await core.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const r = indexedDB.open('level-js-railgun.db');
        r.onupgradeneeded = () => r.result.createObjectStore('level-js-railgun.db');
        r.onsuccess = () => {
          const tx = r.result.transaction('level-js-railgun.db', 'readwrite');
          tx.objectStore('level-js-railgun.db').put('planted plaintext note', 'k');
          tx.oncomplete = () => (r.result.close(), resolve());
          tx.onerror = () => reject(tx.error);
        };
        r.onerror = () => reject(r.error);
      }),
  );
  await createWith(page, phrase, PASSWORD);
  await waitSepolia(page, SCAN_TIMEOUT);
  result.firstOpen = { seconds: (Date.now() - t0) / 1000, ...(await snapshot(page)) };
  console.log(at(), 'first open:', result.firstOpen);
  if (statusOf(result.firstOpen.sepolia) !== 'done') throw new Error(`the first scan of Sepolia did not end: ${result.firstOpen.sepolia} ${result.firstOpen.error}`);
  // Every RAILGUN network is in the queue, in the order of the list.
  const scanned = result.firstOpen.scans.map((l) => l.split(':')[0]);
  check(JSON.stringify(scanned) === '["ethereum","arbitrum","polygon","bsc","sepolia"]', `not every RAILGUN network is in the private balances: ${scanned}`);
  if (wallet.zk) check(result.firstOpen.address === wallet.zk, `the 0zk address is not the wallet file's: ${result.firstOpen.address}`);
  check(result.firstOpen.balances.length > 0, 'the first open shows no balances');
  // The private activity, from the engine's own history: the test wallet's Sepolia shields at least.
  await page.waitForFunction(() => [...document.querySelectorAll('.activity')].some((e) => e.textContent?.startsWith('sepolia shield')), { timeout: 60_000, polling: 500 }).catch(() => {});
  result.activity = await page.$$eval('.activity', (els) => els.map((e) => e.textContent));
  console.log(at(), 'activity:', result.activity.length, result.activity.slice(0, 3));
  check(result.activity.some((a) => a.startsWith('sepolia shield') && / \+[\d.]+ /.test(a)), `the private activity has no Sepolia shield: ${result.activity.slice(0, 3)}`);
  // Every RPC request went through Nox: the SDK's and the engine's. Only a chain on this device goes direct.
  result.rpc = await text(page, '#rpc');
  const rpc = /^RPC: nox · Nox ready \(([\d.]+) s\) · SDK (\d+) through Nox, (\d+) direct · engine (\d+) through Nox, (\d+) direct$/.exec(result.rpc ?? '');
  check(!!rpc && Number(rpc[2]) > 0 && Number(rpc[4]) > 0 && rpc[5] === '0', `the reads did not all go through Nox: ${result.rpc}`);
  console.log(at(), 'rpc:', result.rpc);
  await matchesCore(page, core, 'first open');
  // WebAssembly Poseidon is about 0.1 to 0.2 ms; the JS fallback is about 6.
  const msPerHash = Number(/Poseidon: ([\d.]+) ms/.exec(result.firstOpen.runtime ?? '')?.[1]);
  check(msPerHash > 0 && msPerHash < 1, `Poseidon is not WebAssembly speed: ${result.firstOpen.runtime}`);

  // The address book shares the wallet database with the balances. Its first address is index 0.
  // The wallet's name: in the app database, one clean line.
  await fill(page, '#wallet-name-input', '  E2E   wallet ');
  await page.click('#wallet-rename');
  await page.waitForFunction(() => document.querySelector('#wallet-name')?.textContent === 'Wallet: E2E wallet', { timeout: 10_000 }).catch(() => {});
  check((await text(page, '#wallet-name')) === 'Wallet: E2E wallet', `the wallet was not renamed: ${await text(page, '#wallet-name')}`);
  await fill(page, '#account-label', ACCOUNT_LABEL);
  await page.click('#new-account');
  await page.waitForFunction(() => document.querySelectorAll('.account').length > 0, { timeout: 10_000 });
  result.accounts = await accountRows(page);
  check(JSON.stringify(result.accounts) === JSON.stringify([ACCOUNT_ROW]), `the new address is not index 0 of the phrase: ${result.accounts}`);

  // A site gets its own address, on Canon's path, and not in the address book.
  await page.click('#site-connect');
  await page.waitForFunction(() => document.querySelectorAll('.site').length > 0, { timeout: 10_000 });
  result.sites = await siteRows(page);
  check(JSON.stringify(result.sites) === JSON.stringify([SITE_ROW]), `the site's address is not Canon's: ${result.sites}`);
  check((await accountRows(page)).length === 1, 'the site address is in the address book');

  // The site asks to sign: the request waits for the user, then the site's address signs.
  const asked = coreLog.length;
  await page.click('#site-ask-sign');
  await page.waitForSelector('.site-request', { timeout: 10_000 });
  result.siteRequest = (await text(page, '.site-request'))?.replace(/Approve.*$/, '').trim();
  check(result.siteRequest === 'sign app.uniswap.org hello', `the site's request is not right: ${result.siteRequest}`);
  await page.click('.site-approve');
  let signedLine = null;
  for (const end = Date.now() + 10_000; !signedLine && Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    signedLine = coreLog.slice(asked).find((l) => l.text.startsWith('[poc] site-request personal_sign'))?.text ?? null;
  }
  const signature = /-> "(0x[0-9a-f]+)"/.exec(signedLine ?? '')?.[1];
  result.siteSigner = signature ? verifyMessage('hello', signature).toLowerCase() : null;
  check(result.siteSigner === SITE_ROW.split(' ').pop(), `the site's signature is not from its address: ${signedLine}`);
  check((await page.$$('.site-request')).length === 0, 'the site request stays after its answer');

  // WalletConnect, when the build has a project ID: a dapp's client in this script pairs over the
  // real relay; its proposal is a connect of its site, and its personal_sign is a site request.
  if (WC_PROJECT_ID) {
    const kv = () => {
      const m = new Map();
      return { getKeys: async () => [...m.keys()], getEntries: async () => [...m.entries()], getItem: async (k) => m.get(k), setItem: async (k, v) => void m.set(k, v), removeItem: async (k) => void m.delete(k) };
    };
    const dapp = await SignClient.init({ projectId: WC_PROJECT_ID, metadata: { name: 'WC Example', description: 'e2e', url: 'https://wc.example.org', icons: [WC_ICON] }, storage: kv() });
    try {
      const { uri, approval } = await dapp.connect({ optionalNamespaces: { eip155: { chains: ['eip155:11155111'], methods: ['personal_sign', 'eth_sendTransaction'], events: ['chainChanged', 'accountsChanged'] } } });
      await fill(page, '#wc-uri', uri);
      await page.click('#wc-pair');
      await page.waitForFunction(() => [...document.querySelectorAll('.site-request')].some((e) => e.textContent.startsWith('connect wc.example.org')), { timeout: 60_000 });
      const wcAddress = WC_ROW.split(' ').pop();
      result.wcConnect = (await text(page, '.site-request'))?.replace(/Approve.*$/, '').trim();
      check(result.wcConnect?.startsWith(`connect wc.example.org ${wcAddress} · `), `the WalletConnect proposal is not a connect of its site: ${result.wcConnect}`);
      // Its icon, fetched by the core (Nox in nox mode), shows as a data: image.
      await page.waitForSelector('.site-request .site-icon', { timeout: 60_000 });
      result.wcIcon = (await page.$eval('.site-request .site-icon', (el) => el.getAttribute('src'))).slice(0, 22);
      check(result.wcIcon.startsWith('data:image/'), `the dapp's icon is not a data: image: ${result.wcIcon}`);
      await page.click('.site-approve');
      const session = await approval();
      check(session.namespaces.eip155?.accounts?.includes(`eip155:11155111:${wcAddress}`), `the session's account is not the site's: ${session.namespaces.eip155?.accounts}`);
      await page.waitForSelector('.wc-session', { timeout: 20_000 });
      result.wcSession = await text(page, '.wc-session');
      check(result.wcSession === `wc wc.example.org ${wcAddress}`, `the session row is not right: ${result.wcSession}`);
      const signing = dapp.request({ topic: session.topic, chainId: 'eip155:11155111', request: { method: 'personal_sign', params: ['0x68656c6c6f', wcAddress] } });
      await page.waitForSelector('.site-request', { timeout: 60_000 });
      check((await text(page, '.site-request'))?.startsWith('sign wc.example.org hello'), 'the session request is not a sign request of its site');
      await page.click('.site-approve');
      const signed = await signing;
      result.wcSigner = verifyMessage('hello', signed).toLowerCase();
      check(result.wcSigner === wcAddress, `the WalletConnect signature is not from the site's address: ${result.wcSigner}`);
      result.walletConnect = true;
      await dapp.disconnect({ topic: session.topic, reason: { code: 6000, message: 'e2e done' } }).catch(() => {});
    } finally {
      await dapp.core.relayer.transportClose().catch(() => {});
    }
  }

  // The network list is in the app database, which the session opens at the unlock.
  check(await networkIs(page, 'Network: sepolia · ready · 4 networks'), `the network list did not open: ${await text(page, '#network')}`);

  // The public balances of index 0 on every network: its native currency and its built-in tokens.
  const index0 = HDNodeWallet.fromPhrase(phrase, undefined, "m/44'/60'/0'/0/0").address.toLowerCase();
  await page.waitForFunction(() => /^Public: ready$/.test(document.querySelector('#public')?.textContent ?? ''), { timeout: 90_000, polling: 200 }).catch(() => {});
  result.publicRows = await publicRows(page);
  const count = (key) => result.publicRows.filter((r) => r.startsWith(`${key} ${index0} `)).length;
  result.publicCounts = Object.fromEntries(['ethereum', 'arbitrum', 'polygon', 'bsc', 'sepolia'].map((k) => [k, count(k)]));
  check(JSON.stringify(result.publicCounts) === '{"ethereum":6,"arbitrum":8,"polygon":8,"bsc":7,"sepolia":3}', `not every network was listed: ${JSON.stringify(result.publicCounts)}`);
  // A free mainnet RPC can refuse: its rows then show an error. Sepolia's keyed RPC must not.
  result.publicErrors = result.publicRows.filter((r) => r.includes(' · ')).length;
  const sepoliaRows = result.publicRows.filter((r) => r.startsWith('sepolia '));
  check(
    sepoliaRows.every((r) => new RegExp(`^sepolia ${index0} (ETH|WETH|USDC) [\\d.]+$`).test(r)),
    `the Sepolia public balances did not read: ${sepoliaRows}`,
  );

  // Hidden testnets are not read and not listed; the setting is in the app database.
  await page.click('#testnets');
  const hidden = await page
    .waitForFunction(() => document.querySelector('#testnets')?.textContent === 'Show testnets' && ![...document.querySelectorAll('.public')].some((e) => e.textContent?.startsWith('sepolia ')), { timeout: 30_000, polling: 100 })
    .then(() => true, () => false);
  check(hidden, `the testnets did not hide: ${await text(page, '#testnets')}`);
  // The private balances of Sepolia hide with it.
  check((await text(page, '#scan-sepolia')) === null && !(await snapshot(page)).balances.some((b) => b.startsWith('sepolia ')), 'the private balances of Sepolia did not hide');
  await page.click('#testnets');
  check(await publicRow(page, `^sepolia ${index0} ETH [\\d.]+$`), `the testnets did not show again: ${await text(page, '#testnets')}`);
  // And show again, scanned already: no new scan.
  const privateBack = await page
    // Done and checked: the line may go on with the time of the pending notes, never with "not checked yet".
    .waitForFunction(() => /^sepolia: done( · (?!not checked yet).*)?$/.test(document.querySelector('#scan-sepolia')?.textContent ?? '') && [...document.querySelectorAll('.balance')].some((e) => e.textContent?.startsWith('sepolia ')), { timeout: 10_000, polling: 100 })
    .then(() => true, () => false);
  check(privateBack, `the private balances of Sepolia did not show again: ${await text(page, '#scan-sepolia')}`);

  // A token that the user adds: its symbol and decimals come from its chain.
  await page.select('#token-chain', '11155111');
  await fill(page, '#token-address', LINK);
  await page.click('#token-add');
  // Its symbol could copy a built-in token's: the row and the send's asset list say "added", with its address.
  check(await publicRow(page, `^sepolia ${index0} LINK [\\d.]+ · added ${LINK}$`), `the added token did not show: ${await text(page, '.token')}`);
  const options = await page.$$eval('#send-asset option', (els) => els.map((e) => e.textContent));
  check(options.includes(`LINK · sepolia · added ${LINK}`) && options.includes('USDC · sepolia'), `the asset list does not mark the added token: ${options}`);

  // A public send on a local anvil chain: a real signature and broadcast, with no real funds.
  const anvil = spawn(process.env.ANVIL ?? 'anvil', ['--port', '18545', '--silent', '--hardfork', 'prague'], { stdio: 'ignore' });
  process.on('exit', () => anvil.kill());
  const local = new JsonRpcProvider('http://127.0.0.1:18545', 31337, { staticNetwork: true, cacheTimeout: -1 });
  for (let i = 0; ; i++) {
    try {
      await local.getBlockNumber();
      break;
    } catch (e) {
      if (i > 100) throw new Error(`anvil did not start: ${e?.message ?? e}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  await page.click('#network-add-local');
  check(await networkIs(page, 'Network: custom-31337 · ready · 5 networks'), `the anvil network is not active: ${await text(page, '#network')}`);
  await local.send('anvil_setBalance', [index0, `0x${parseEther('3').toString(16)}`]);
  await page.click('#public-refresh');
  check(await publicRow(page, `^custom-31337 ${index0} ETH 3\\.0$`), `the anvil balance did not show: ${await publicRows(page)}`);
  const recipient = Wallet.createRandom().address;
  await fill(page, '#send-to', recipient);
  await fill(page, '#send-amount', '0.5');
  // The asset gives the send its network.
  await page.select('#send-asset', 'custom-31337|');
  await page.click('#send-preview');
  await page.waitForSelector('#send-review', { timeout: 15_000 });
  result.sendReview = await text(page, '#send-review');
  check(result.sendReview?.startsWith(`0.5 ETH to ${recipient} · fee at most 0.0000`), `the preview is not the draft: ${result.sendReview}`);
  await page.click('#send-confirm');
  const confirmed = await page
    .waitForFunction(() => /^confirmed 0\.5 ETH 0x[0-9a-f]{64}$/.test(document.querySelector('.tx')?.textContent ?? ''), { timeout: 30_000, polling: 100 })
    .then(() => true, () => false);
  result.sentHash = (await text(page, '#send-hash')) ?? '';
  check(confirmed && /^0x[0-9a-f]{64}$/.test(result.sentHash), `the send was not confirmed: ${await text(page, '.tx')} ${await text(page, '#send-error')}`);
  check((await local.getBalance(recipient)) === parseEther('0.5'), 'the recipient did not get 0.5 ETH');
  // 3 ETH, less 0.5 and the fee.
  await page.click('#public-refresh');
  check(await publicRow(page, `^custom-31337 ${index0} ETH 2\\.49\\d+$`), `the balance after the send is not 3 ETH less 0.5 and the fee: ${await publicRows(page)}`);

  // A site's calls (EIP-5792) on the local chain, through the injected provider's path: one
  // transaction from the site's address through its EIP-7702 account, after the user's yes.
  {
    const siteAddress = SITE_ROW.split(' ').pop();
    await local.send('anvil_setCode', [SIMPLE_7702_ACCOUNT, ACCOUNT_CODE]);
    await local.send('anvil_setBalance', [siteAddress, `0x${parseEther('1').toString(16)}`]);
    // The site's own port to the core, as the side panel's buttons use.
    const ask = async (method, params) => {
      const from = coreLog.length;
      await page.evaluate((m) => chrome.runtime.connect({ name: 'ender-poc' }).postMessage({ type: 'site-ask', url: 'https://app.uniswap.org', ...m }), { method, params });
      return async (timeout = 30_000) => {
        let line = null;
        for (const end = Date.now() + timeout; !line && Date.now() < end; await new Promise((r) => setTimeout(r, 100))) line = coreLog.slice(from).find((l) => l.text.startsWith(`[poc] site-request ${method} `))?.text ?? null;
        return line;
      };
    };
    check(/-> null$/.test((await (await ask('wallet_switchEthereumChain', [{ chainId: '0x7a69' }]))()) ?? ''), 'the site did not switch to the local chain');
    const [a, b] = [Wallet.createRandom().address, Wallet.createRandom().address];
    const answer = await ask('wallet_sendCalls', [{ version: '2.0.0', chainId: '0x7a69', from: siteAddress, atomicRequired: true, calls: [{ to: a, value: '0x1' }, { to: b, value: '0x2' }] }]);
    await page.waitForFunction(() => [...document.querySelectorAll('.site-request')].some((e) => e.textContent.startsWith('calls app.uniswap.org') && !e.textContent.includes('simulating')), { timeout: 30_000, polling: 200 });
    result.siteCalls = (await text(page, '.site-request'))?.replace(/Approve.*$/, '').trim();
    // Each call, with its recipient, value and data, whether or not the simulation has ended.
    check(result.siteCalls?.startsWith(`calls app.uniswap.org 2 calls in one transaction (the address delegates to Simple7702Account, for good): ${a.toLowerCase()} 1 0x, ${b.toLowerCase()} 2 0x fee `), `the site's calls are not the question: ${result.siteCalls}`);
    await page.click('.site-approve');
    const sentLine = await answer();
    const callsId = /-> \{"id":"(0x[0-9a-f]{64})"\}$/.exec(sentLine ?? '')?.[1];
    check(!!callsId, `the site's calls got no ID: ${sentLine}`);
    const statusLine = await (await ask('wallet_getCallsStatus', [callsId]))();
    result.siteCallsStatus = /"status":(\d+)/.exec(statusLine ?? '')?.[1] ?? statusLine;
    check(result.siteCallsStatus === '200', `the site's calls are not confirmed: ${statusLine?.slice(0, 200)}`);
    result.siteCallsHash = /"transactionHash":"(0x[0-9a-f]{64})"/.exec(statusLine ?? '')?.[1] ?? null;
    // In the history as the site's, with both amounts (3 wei), once the watcher sees its receipt.
    const row = `site confirmed 0.000000000000000003 ETH ${result.siteCallsHash}`;
    const recorded = await page.waitForFunction((r) => [...document.querySelectorAll('.tx')].some((e) => e.textContent === r), { timeout: 30_000, polling: 200 }, row).then(() => true, () => false);
    check(recorded, `the site's calls are not in the history as confirmed: ${await page.$$eval('.tx', (els) => els.map((e) => e.textContent))}`);
    check((await local.getBalance(a)) === 1n && (await local.getBalance(b)) === 2n, 'the calls did not pay both addresses');
    check((await local.getCode(siteAddress)).toLowerCase() === `0xef0100${SIMPLE_7702_ACCOUNT.slice(2).toLowerCase()}`, "the site's address does not delegate to Simple7702Account");
    console.log(at(), 'site calls:', result.siteCalls?.slice(0, 120), 'status', result.siteCallsStatus);
    // Back to Sepolia for the site, before the local chain goes.
    check(/-> null$/.test((await (await ask('wallet_switchEthereumChain', [{ chainId: '0xaa36a7' }]))()) ?? ''), 'the site did not switch back to Sepolia');
  }
  await page.click('#network-remove');
  check(await networkIs(page, 'Network: sepolia · ready · 4 networks'), `the anvil network was not removed: ${await text(page, '#network')}`);
  local.destroy();
  anvil.kill();

  // The chain directory through Nox (about 3.6 MB of JSON), and Base Sepolia's RPCs checked through it. Before the add: the button shows while Base Sepolia is not in the list.
  {
    const from = coreLog.length;
    await page.click('#directory');
    const until = Date.now() + 120_000;
    let line;
    while (!(line = coreLog.slice(from).find((l) => /\[poc\] directory /.test(l.text))) && Date.now() < until) await new Promise((r) => setTimeout(r, 500));
    result.directory = line?.text ?? null;
    console.log(at(), 'directory:', result.directory);
    check(/directory (\d{4,}) chains in \d+ ms; Base Sepolia Testnet: [12] RPCs answer/.test(result.directory ?? ''), `the chain directory did not come through Nox: ${result.directory}`);
  }
  await page.click('#network-add');
  check(await networkIs(page, 'Network: custom-84532 · ready · 5 networks'), `the added network is not active: ${await text(page, '#network')}`);

  // The UI page closes; the core keeps its state.
  await page.close();
  const reopened = Date.now();
  page = await ui(browser, id);
  await waitSepolia(page, 5000);
  result.reopenedUi = { ms: Date.now() - reopened, ...(await snapshot(page)) };
  // The same wallet. Its balance rows can change after `ready` (a late balance event), so the rows
  // are compared with the core's state below, not with the first page.
  check(result.reopenedUi.address === result.firstOpen.address, 'the reopened UI page does not show the same wallet');
  await matchesCore(page, core, 'reopened page');
  // The mainnets' scans so far, for the record: with free RPCs they can fail.
  result.privateScansA = (await snapshot(page)).scans;

  // What the engine's own store holds, read through IndexedDB.
  const markers = { phrase, address: result.firstOpen.address ?? '' };
  result.engineStore = await core.evaluate(async (markers) => {
    const out = {};
    const asText = (v) => {
      if (v == null) return '';
      if (typeof v === 'string') return v;
      if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) {
        const bytes = new Uint8Array(v instanceof ArrayBuffer ? v : v.buffer);
        return new TextDecoder('latin1').decode(bytes);
      }
      try {
        return JSON.stringify(v);
      } catch {
        return String(v);
      }
    };
    for (const { name } of await indexedDB.databases()) {
      const db = await new Promise((res, rej) => {
        const r = indexedDB.open(name);
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      const hits = Object.fromEntries(Object.keys(markers).map((k) => [k, 0]));
      let records = 0;
      for (const store of db.objectStoreNames) {
        const [keys, values] = await Promise.all(
          ['getAllKeys', 'getAll'].map(
            (fn) =>
              new Promise((res, rej) => {
                const r = db.transaction(store).objectStore(store)[fn]();
                r.onsuccess = () => res(r.result);
                r.onerror = () => rej(r.error);
              }),
          ),
        );
        records += values.length;
        const blob = keys.map(asText).join('\n') + values.map(asText).join('\n');
        for (const [k, m] of Object.entries(markers)) if (m && blob.includes(m)) hits[k] += 1;
      }
      db.close();
      out[name] = { records, hits };
    }
    return out;
  }, markers);
  check(Object.values(result.engineStore).every((d) => d.hits.phrase === 0 && d.hits.address === 0), 'the phrase or the address is in IndexedDB');
  check(!('level-js-railgun.db' in result.engineStore), 'the old plaintext engine store in IndexedDB was not deleted');
  await browser.close();
}

/** Chromium can hold a file for a moment after its close (its GPU cache): the read waits for it, up to 10 s. */
const readHeld = (f) => {
  for (let i = 0; ; i++) {
    try {
      return readFileSync(f);
    } catch (e) {
      if (e?.code !== 'EBUSY' || i === 20) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
  }
};

/** The profile on disk: is any plaintext there? After run A, and again after run B's quick unlock. */
const scanDisk = (label) => {
  const files = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (statSync(p).size > 0) files.push(p);
    }
  };
  walk(profile);
  const needles = {
    sqliteHeader: Buffer.from('SQLite format 3\0'),
    tableName: Buffer.from('private_balances'),
    engineTable: Buffer.from('engine_kv'),
    planted: Buffer.from('planted plaintext note'),
    address: Buffer.from(result.firstOpen.address ?? 'none'),
    phrase: Buffer.from(phrase),
    password: Buffer.from(PASSWORD),
    accountLabel: Buffer.from(ACCOUNT_LABEL),
    // A list of the sites that someone uses is what site addresses exist to hide.
    siteAddress: Buffer.from(SITE_ROW.split(' ').at(-1)),
    customNetwork: Buffer.from('custom-84532'),
    // The record of the send is in the wallet database only.
    sentHash: Buffer.from(result.sentHash || 'none'),
  };
  const found = Object.fromEntries(Object.keys(needles).map((k) => [k, []]));
  const opfsFiles = [];
  // Chrome's code cache holds the extension's own compiled scripts, and they hold the SQL text: a
  // table name there is code, not data. Every other needle is checked in every file.
  const codeOnly = new Set(['tableName', 'engineTable', 'customNetwork']);
  for (const f of files) {
    const buf = readHeld(f);
    const code = /[\\/]Code Cache[\\/]/.test(f);
    for (const [k, n] of Object.entries(needles)) if (!(code && codeOnly.has(k)) && buf.includes(n)) found[k].push(f.slice(profile.length));
    // AccessHandlePoolVFS keeps the SQLite path in a 4096-byte header; the data follows it.
    const header = buf.subarray(0, 512);
    const path = header.subarray(0, Math.max(0, header.indexOf(0))).toString();
    if (path.startsWith('/wallet.db') || path.startsWith('/railgun.db') || path.startsWith('/app.db')) {
      const data = buf.subarray(4096);
      opfsFiles.push({
        file: f.slice(profile.length),
        path,
        dataBytes: data.length,
        plaintext: Object.keys(needles).filter((k) => data.includes(needles[k])),
      });
    }
  }
  // The database (and a journal, if one is left) must hold data, and none of it in the clear.
  check(opfsFiles.some((w) => w.path === '/wallet.db' && w.dataBytes > 0), `${label}: no wallet database with data in the OPFS pool`);
  check(opfsFiles.some((w) => w.path === '/railgun.db' && w.dataBytes > 0), `${label}: no engine store with data in the OPFS pool`);
  check(opfsFiles.some((w) => w.path === '/app.db' && w.dataBytes > 0), `${label}: no app database with data in the OPFS pool`);
  for (const w of opfsFiles) check(w.plaintext.length === 0, `${label}: ${w.path} holds plaintext: ${w.plaintext.join(', ')}`);
  check(found.phrase.length === 0, `${label}: the phrase is on disk: ${found.phrase.join(', ')}`);
  check(found.password.length === 0, `${label}: the password is on disk: ${found.password.join(', ')}`);
  check(found.tableName.length === 0 && found.engineTable.length === 0, `${label}: a table name is on disk: ${[...found.tableName, ...found.engineTable].join(', ')}`);
  check(found.address.length === 0, `${label}: the 0zk address is on disk: ${found.address.join(', ')}`);
  check(found.accountLabel.length === 0, `${label}: an address label is on disk: ${found.accountLabel.join(', ')}`);
  check(found.siteAddress.length === 0, `${label}: a site's address is on disk: ${found.siteAddress.join(', ')}`);
  check(found.sentHash.length === 0, `${label}: the sent transaction's hash is on disk: ${found.sentHash.join(', ')}`);
  // Not asserted: deleteDatabase removes the planted store (asserted above), but Chrome keeps
  // the deleted bytes in its IndexedDB LevelDB files until it compacts them, and a page cannot
  // force that. Reported so that docs/research/sdk-poc.md can say how long they stay.
  return { files: files.length, opfsFiles, plaintextFound: found, plantedBytesStillOnDisk: found.planted };
};
result.disk = scanDisk('after run A');

// --- Run B ---------------------------------------------------------------------------------
{
  const { browser, id, core, coreLog } = await launch();
  const page = await ui(browser, id);
  // Each open attempt is followed in the core's log, so a stale phase on the page cannot end it.
  const attempt = async (password) => {
    const from = coreLog.length;
    const started = Date.now();
    await unlockWith(page, password);
    const ended = () => coreLog.slice(from).find((l) => PRIVATE_END.test(l.text));
    for (let waited = 0; !ended(); waited += 500) {
      if (waited > SCAN_TIMEOUT) throw new Error('an open attempt did not end');
      await new Promise((r) => setTimeout(r, 500));
    }
    const lines = coreLog.slice(from).filter((l) => l.text.startsWith('[poc]'));
    return { started, lines, last: ended().text, ...(await snapshot(page)) };
  };

  // The vault kept its keystore: this run starts locked.
  await page.waitForFunction(() => /Vault: locked/.test(document.querySelector('#vault')?.textContent ?? ''), { timeout: 20_000 });

  if (process.env.WRONG_FIRST !== '0') {
    // A wrong password: the vault refuses it, and the balances never open.
    await unlockWith(page, 'Wrong e2e Pass 99');
    await page.waitForFunction(() => /Incorrect password/.test(document.querySelector('#vault-error')?.textContent ?? ''), { timeout: 60_000 });
    const after = await core.evaluate(() => globalThis.__pocState().phase);
    result.wrongPassword = { vaultError: await text(page, '#vault-error'), balancesPhase: after };
    check(after === 'locked', `the balances opened after a wrong password: ${after}`);
    // A wrong key on the database itself: the cipher refuses it, before any unlock opens it.
    const wrongKey = await core
      .evaluate((key) => globalThis.__pocOpenWallet(key).then(() => 'opened', (e) => String(e?.message ?? e)), 'ab'.repeat(32))
      .catch((e) => String(e));
    result.wrongDatabaseKey = wrongKey;
    check(/not a database/.test(wrongKey), `the wallet database opened with a wrong key: ${wrongKey}`);
  }

  // What the page itself renders, not only the core's log: the port or React could delay or
  // drop a state. A watcher in the page records each distinct state with the time it rendered.
  await page.evaluate(() => {
    window.__seen = [];
    const look = () => {
      const sepolia = /^sepolia: (\w+)/.exec(document.querySelector('#scan-sepolia')?.textContent ?? '')?.[1] ?? '';
      const phase = /Phase: (\w+)/.exec(document.querySelector('#phase')?.textContent ?? '')?.[1] ?? '';
      const rows = document.querySelectorAll('.balance').length;
      const last = window.__seen.at(-1);
      if (!last || last.sepolia !== sepolia || last.phase !== phase || last.rows !== rows) window.__seen.push({ at: Date.now(), sepolia, phase, rows });
    };
    new MutationObserver(look).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  const right = await attempt(PASSWORD);
  const log = right.lines.map((l) => l.text);
  check(/\bsepolia=done /.test(right.last), `the right password did not reopen the wallet: ${right.error}`);
  // The core: the cache first (Sepolia not checked yet), then the scan. A scan that never ends
  // would leave stale balances on the screen.
  const cached = log.findIndex((t) => /\bsepolia=(waiting|scanning) .*rows=[1-9]/.test(t));
  const engine = log.findIndex((t) => /\bsepolia=done /.test(t));
  check(cached !== -1 && engine !== -1 && cached < engine, 'the core did not give the cached balances before the scanned balances');
  // The page: it must reach the scanned state too, not stay on the cache.
  const reachedEngine = await page
    .waitForFunction(() => /^sepolia: done/.test(document.querySelector('#scan-sepolia')?.textContent ?? ''), { timeout: 10_000, polling: 100 })
    .then(() => true, () => false);
  const seen = await page.evaluate(() => window.__seen);
  const pageCache = seen.find((s) => (s.sepolia === 'waiting' || s.sepolia === 'scanning') && s.rows > 0);
  const pageEngine = seen.find((s) => s.sepolia === 'done');
  // The core stamps `at=` when its state changes; the page stamps its renders. Both read the same
  // system clock: the offscreen document and the page are on one machine.
  const engineReported = Number(/ at=(\d+)/.exec(right.lines.find((l) => /\bsepolia=done /.test(l.text))?.text ?? '')?.[1] ?? 0);
  check(engineReported > 0, 'the core gave no time for the end of the Sepolia scan');
  result.restart = {
    seconds: (Date.now() - right.started) / 1000,
    pocLog: right.lines.map((l) => `${l.at - right.started}ms ${l.text}`),
    page: seen.map((s) => `${s.at - right.started}ms ${s.phase} sepolia=${s.sepolia} rows=${s.rows}`),
    phase: right.phase,
    error: right.error,
    balances: right.balances,
  };
  check(reachedEngine, 'the page did not reach the scanned balances of Sepolia');
  await matchesCore(page, core, 'restart');
  const book = await accountRows(page);
  check(JSON.stringify(book) === JSON.stringify([ACCOUNT_ROW]), `the address book is not the same after the restart: ${book}`);
  check((await text(page, '#wallet-name')) === 'Wallet: E2E wallet', `the wallet's name is not the same after the restart: ${await text(page, '#wallet-name')}`);
  const siteBook = await siteRows(page);
  check(JSON.stringify(siteBook) === JSON.stringify(SITE_ROWS()), `the sites are not the same after the restart: ${siteBook}`);
  const txs = await page.$$eval('.tx', (els) => els.map((e) => e.textContent));
  check(JSON.stringify(txs) === JSON.stringify([`site confirmed 0.000000000000000003 ETH ${result.siteCallsHash}`, `confirmed 0.5 ETH ${result.sentHash}`]), `the records are not the same after the restart: ${txs}`);
  // The added token is in the wallet database; a remove takes it and its rows away.
  const index0 = ACCOUNT_ROW.split(' ').at(-1);
  check(await publicRow(page, `^sepolia ${index0} LINK [\\d.]+ · added ${LINK}$`), `the added token is not there after the restart: ${await text(page, '.token')}`);
  await page.click('.token-remove');
  const removed = await page
    .waitForFunction(() => !document.querySelector('.token') && ![...document.querySelectorAll('.public')].some((e) => / LINK /.test(e.textContent ?? '')), { timeout: 30_000, polling: 100 })
    .then(() => true, () => false);
  check(removed, `the removed token still shows: ${await text(page, '.token')}`);
  check(await networkIs(page, 'Network: custom-84532 · ready · 5 networks'), `the active network is not the same after the restart: ${await text(page, '#network')}`);
  await page.click('#network-remove');
  check(await networkIs(page, 'Network: sepolia · ready · 4 networks'), `removing the active network did not give Sepolia: ${await text(page, '#network')}`);
  check(!!pageCache, 'the page never rendered the cached balances');
  check(!!pageCache && !!pageEngine && pageCache.at < pageEngine.at, 'the page did not render the cache before the engine balances');
  check(!!pageCache && pageCache.at < engineReported, 'the page rendered the cache only after the engine had reported');

  // Quick unlock with a passkey. A virtual authenticator with PRF stands in for Windows Hello, a
  // phone or a security key, and passes the user check by itself.
  const cdp = await page.createCDPSession();
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      ctap2Version: 'ctap2_1',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      hasPrf: true,
      automaticPresenceSimulation: true,
    },
  });
  const waitLog = async (from, re, timeout = 60_000) => {
    for (let waited = 0; ; waited += 100) {
      const hit = coreLog.slice(from).find((l) => re.test(l.text));
      if (hit) return hit.text;
      if (waited > timeout) throw new Error(`no core log line matches ${re}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const waitVault = (re) =>
    page.waitForFunction((src) => new RegExp(src).test(document.querySelector('#vault')?.textContent ?? ''), { timeout: 60_000, polling: 100 }, re);
  const sealedNow = () => core.evaluate(() => localStorage.getItem('wallet.passkey.v1'));

  const passkeys = async () => (await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials.length;

  // A wrong password: the vault keeps nothing, and no passkey is made (the check comes first).
  let from = coreLog.length;
  await fill(page, '#quick-password', 'Wrong e2e Pass 99');
  await page.click('#quick-on');
  const refused = await waitLog(from, /quick unlock on/);
  check(/failed: Incorrect password/.test(refused), `quick unlock was turned on with a wrong password: ${refused}`);
  check((await sealedNow()) === null, 'a wrong password was sealed');
  check((await passkeys()) === 0, 'a wrong password made a passkey');

  from = coreLog.length;
  await fill(page, '#quick-password', PASSWORD);
  await page.click('#quick-on');
  const on = await waitLog(from, /quick unlock on/);
  check(on === '[poc] quick unlock on', `quick unlock did not turn on: ${on}`);
  await waitVault('quick unlock on');
  const sealed = await sealedNow();
  check(!!sealed && !sealed.includes(PASSWORD), 'the sealed password is missing, or it is in the clear');

  check((await passkeys()) === 1, 'turning quick unlock on did not make exactly one passkey');

  // A send preview on Sepolia (nothing is sent): the lock must clear it.
  await fill(page, '#send-to', Wallet.createRandom().address);
  await fill(page, '#send-amount', '0.0001');
  await page.select('#send-asset', 'sepolia|');
  await page.click('#send-preview');
  const previewed = await page.waitForSelector('#send-review', { timeout: 30_000 }).then(() => true, () => false);
  check(previewed, `the Sepolia preview did not show: ${await text(page, '#send-error')}`);

  // A lock closes the services: nothing of the wallet stays in their state or on the page. The
  // engine's frame gets a new document, which says that it is ready.
  const beforeLock = coreLog.length;
  await page.click('#lock');
  await waitVault('Vault: locked');
  const restarted = await waitLog(beforeLock, /^\[poc\] engine ready$/, 30_000).then(() => true, () => false);
  check(restarted, 'the lock did not restart the engine');
  const closed = await page
    .waitForFunction(
      () => /Session: locked · Addresses: locked/.test(document.querySelector('#session')?.textContent ?? '') && /Phase: locked/.test(document.querySelector('#phase')?.textContent ?? ''),
      { timeout: 10_000, polling: 100 },
    )
    .then(() => true, () => false);
  check(await networkIs(page, 'Network: sepolia · closed · 4 networks'), `the lock did not close the network list: ${await text(page, '#network')}`);
  const left = {
    accounts: (await accountRows(page)).length,
    balances: (await snapshot(page)).balances.length,
    address: await text(page, '#address'),
    publicRows: (await page.$$('.public')).length,
    txs: (await page.$$('.tx')).length,
    review: await text(page, '#send-review'),
  };
  result.afterLock = left;
  check(
    closed && left.accounts === 0 && left.balances === 0 && left.address === null && left.publicRows === 0 && left.txs === 0 && left.review === null,
    `the lock left the wallet's state: ${JSON.stringify(left)}`,
  );
  from = coreLog.length;
  const clicked = Date.now();
  await page.click('#quick-unlock');
  const opened = await waitLog(from, /vault quick-unlock/);
  await waitVault('Vault: unlocked');
  result.quickUnlock = { msFromClick: Date.now() - clicked, core: opened };
  check(/vault quick-unlock \d+ms/.test(opened), `the passkey did not unlock the vault: ${opened}`);
  // The new engine document loads the wallet again; the cached balances show first.
  const reopened = await waitLog(from, PRIVATE_END, 180_000).catch(() => 'none');
  result.quickUnlock.readyMsFromClick = Date.now() - clicked;
  result.quickUnlock.end = reopened;
  check(/\bsepolia=done /.test(reopened), `after the restart, the Sepolia scan did not end: ${reopened}`);
  result.privateScansB = (await snapshot(page)).scans;

  // A failed user check (the user closed the prompt): no error, still locked, quick unlock still on.
  // Last: after one failed check, the virtual authenticator refuses every later check too.
  await page.click('#lock');
  await waitVault('Vault: locked');
  await cdp.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified: false });
  from = coreLog.length;
  await page.click('#quick-unlock');
  const cancelled = await waitLog(from, /vault quick-unlock/, 150_000);
  check(cancelled === '[poc] vault quick-unlock cancelled', `a closed passkey prompt did not count as a cancel: ${cancelled}`);
  await waitVault('Vault: locked · quick unlock on$');
  check((await text(page, '#vault-error')) === null, `a closed passkey prompt shows an error: ${await text(page, '#vault-error')}`);
  await browser.close();
}
// Quick unlock is on now: the password is sealed in the offscreen document's local storage.
result.diskAfterQuickUnlock = scanDisk('after run B');

/** The databases that the OPFS pool holds now. The pool VFS clears a deleted file's path. */
const poolPaths = () => {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else {
        const header = readFileSync(p).subarray(0, 512);
        const path = header.subarray(0, Math.max(0, header.indexOf(0))).toString();
        if (/^\/(wallet|railgun|app)\.db/.test(path)) out.push(path);
      }
    }
  };
  walk(profile);
  return out;
};

// --- Run C: reset --------------------------------------------------------------------------
{
  check(poolPaths().length >= 3, `before the reset, the pool holds only ${poolPaths()}`);
  const { browser, id, core, coreLog } = await launch();
  const page = await ui(browser, id);
  await page.waitForFunction(() => /Vault: locked/.test(document.querySelector('#vault')?.textContent ?? ''), { timeout: 20_000 });
  // An older build's plaintext engine store: a reset before any unlock must delete it too.
  const indexedDbNames = () => core.evaluate(async () => (await indexedDB.databases()).map((d) => d.name));
  await core.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const r = indexedDB.open('level-js-railgun.db');
        r.onupgradeneeded = () => r.result.createObjectStore('level-js-railgun.db');
        r.onsuccess = () => (r.result.close(), resolve());
        r.onerror = () => reject(r.error);
      }),
  );
  check((await indexedDbNames()).includes('level-js-railgun.db'), 'the planted plaintext store is not there');
  const from = coreLog.length;
  await page.click('#reset');
  for (let waited = 0; !coreLog.slice(from).some((l) => /^\[poc\] reset (done|failed)/.test(l.text)); waited += 200) {
    if (waited > 60_000) throw new Error('the reset did not end');
    await new Promise((r) => setTimeout(r, 200));
  }
  result.reset = coreLog.slice(from).filter((l) => l.text.startsWith('[poc]')).map((l) => l.text);
  check(result.reset.includes('[poc] reset done'), `the reset failed: ${result.reset}`);
  // The core reloads; the page connects again and finds no wallet.
  const none = await page
    .waitForFunction(() => /Vault: none/.test(document.querySelector('#vault')?.textContent ?? ''), { timeout: 30_000, polling: 200 })
    .then(() => true, () => false);
  check(none, `after the reset, the vault is not empty: ${await text(page, '#vault')}`);
  result.indexedDbAfterReset = await indexedDbNames();
  check(!result.indexedDbAfterReset.includes('level-js-railgun.db'), 'the reset left the old plaintext engine store');
  await browser.close();
  result.poolAfterReset = poolPaths();
  check(result.poolAfterReset.length === 0, `the reset left databases in the pool: ${result.poolAfterReset}`);
}

// --- Run D: a wallet from another phrase ---------------------------------------------------
{
  const other = Wallet.createRandom().mnemonic.phrase;
  const { browser, id } = await launch();
  const page = await ui(browser, id);
  await createWith(page, other, PASSWORD);
  await waitSepolia(page, SCAN_TIMEOUT);
  const opened = await snapshot(page);
  result.otherWallet = { phase: opened.phase, sepolia: opened.sepolia, error: opened.error, session: await text(page, '#session'), next: await text(page, '#new-account') };
  check(statusOf(opened.sepolia) === 'done' && !/error/.test(opened.phase ?? ''), `a wallet from another phrase did not open: ${opened.sepolia} ${opened.error}`);
  check(opened.address !== result.firstOpen.address, 'the new wallet shows the old 0zk address');
  check(result.otherWallet.session === 'Session: open · Addresses: ready', `the new wallet's address book did not open: ${result.otherWallet.session}`);
  const first = HDNodeWallet.fromPhrase(other, undefined, "m/44'/60'/0'/0/0").address.toLowerCase().slice(0, 8);
  check(!!result.otherWallet.next?.includes(first), `the address book is not the new phrase's: ${result.otherWallet.next}`);
  check(await networkIs(page, 'Network: sepolia · ready · 4 networks'), `the new wallet does not start on the default network: ${await text(page, '#network')}`);
  await browser.close();
}
// Nothing of the first wallet: its phrase, password, 0zk address and label are checked again.
result.diskAfterOtherWallet = scanDisk('after a reset and a new wallet');

console.log(JSON.stringify(result, null, 2));
if (failures.length) {
  console.error(`FAILED:\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
console.log('all checks passed');
// The dapp's WalletConnect client keeps background handles alive after its session ends: without this, the process never ends.
process.exit(0);
