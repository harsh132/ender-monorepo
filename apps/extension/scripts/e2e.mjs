// A check of the real build (the SDK in the core) in Chromium. It walks the vault as a user does:
// create a wallet with a new phrase, lock, a wrong password, unlock, change the password, show the
// phrase, the wallet's name, quick unlock with a passkey, a restart of the browser with the same
// profile, and the delete. It also checks that a page cannot call an action that the core does not
// list, and that the password and the phrase are not on the disk. Then the read side, with no real
// funds: the wallet of anvil's test phrase, a local anvil chain that the check adds as a network,
// a balance on it, the address book, the toast of a part that is not there yet, Receive, and what
// the page has after a lock. Then public payments on the same local chain: the native currency (a
// second page opens while it waits for a block, and shows it), a test token that the check adds,
// "Max", the refusals, and the activity after a lock. Then sites: test pages of made-up `.test` hosts
// (the check answers their requests itself) find Ender, connect, sign, read the local chain, and are
// refused what they must not get. Then a site's transactions and batches of calls, their questions,
// their limit, and their rows in the activity. The user's tokens and networks (step 8a): the local
// chain and the test tokens come in through the network's form and the token's form, with their
// refusals; an RPC URL with a made-up key (a small proxy in front of anvil) never reaches a page;
// a removed token and a removed network stay away after a lock. The NFTs (step 8b): the SDK's test
// contracts, with metadata and images as `data:` URIs, come in through the NFT's form, show, are
// hidden, sent, and refused; no page asks a server for anything of an NFT. Every transaction is on the local
// chain, which runs the Prague hard fork (EIP-7702) with Simple7702Account's code at its address.
// `anvil` (Foundry) must be on the PATH.
//   CHROME=<a Chromium or Chrome for Testing binary> bun run e2e
// `bun run e2e` builds first. The script uses dist/ and a new profile in .cache/e2e-profile.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync, readdirSync, rmSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AbiCoder, Interface, getAddress, verifyMessage, verifyTypedData } from 'ethers';
import puppeteer from 'puppeteer-core';

import { NFT1155_CODE, NFT721_CODE } from '../../../packages/sdk/test/nft-contracts.ts';
import { ACCOUNT_CODE } from '../../../packages/sdk/test/simple-7702.ts';

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(app, 'dist');
const profile = join(app, '.cache', 'e2e-profile');
const shots = join(app, '.cache', 'e2e-shots');
if (!process.env.CHROME) throw new Error('Set CHROME to a Chromium binary.');
rmSync(profile, { recursive: true, force: true });
rmSync(shots, { recursive: true, force: true });
mkdirSync(shots, { recursive: true });

const t0 = Date.now();
const log = (line) => console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s ${line}`);
const errors = [];
const coreLog = [];
const check = (ok, message) => {
  if (!ok) errors.push(message);
};
const PASSWORD = 'a long e2e password 1';
const NEW_PASSWORD = 'another long e2e password 2';
const NAME = 'E2E wallet';
// Anvil's test phrase and its first address: public test keys, with no real funds.
const ANVIL_PHRASE = 'test test test test test test test test test test test junk';
const ANVIL_ADDRESS = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';
const ANVIL_RPC = 'http://127.0.0.1:18545';
const rpc = async (method, params = []) => {
  const res = await fetch(ANVIL_RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const body = await res.json();
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
};
/**
 * An RPC URL with a made-up key in its path and in its query, as a keyed RPC has: never a real key.
 * The proxy behind it gives anvil's answers, with another chain ID (31338), so that it can be a
 * second network. With `proxyDown`, it answers 502: ethers' error then quotes the URL.
 */
const MADE_UP_KEY = 'e2e-made-up-key-5f3a9c';
const MADE_UP_QUERY = 'e2e-made-up-query-81d7';
const KEYED_RPC = `http://127.0.0.1:18546/v3/${MADE_UP_KEY}?apikey=${MADE_UP_QUERY}`;
let proxyDown = false;
const proxy = createServer(async (req, res) => {
  if (proxyDown || req.method !== 'POST' || req.url !== `/v3/${MADE_UP_KEY}?apikey=${MADE_UP_QUERY}`) return void res.writeHead(proxyDown ? 502 : 404).end();
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const asked = JSON.parse(Buffer.concat(chunks).toString());
  const answer = await (await fetch(ANVIL_RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(asked) })).json();
  const fix = (q, a) => (q?.method === 'eth_chainId' ? { ...a, result: '0x7a6a' } : a);
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(Array.isArray(asked) ? answer.map((a) => fix(asked.find((q) => q.id === a.id), a)) : fix(asked, answer)));
});
/** A receiver outside the wallet, with nothing on the local chain at the start. */
const OUTSIDE = '0x1234567890abcdef1234567890abcdef12345678';
/** A token with 6 decimals: `balanceOf`, `transfer`, and a million TST to its deployer. The SDK's test has the same one (`packages/sdk/test/public.test.ts`). */
const TOKEN_CODE =
  '0x608060405234801561001057600080fd5b5033600090815260208190526040902064e8d4a5100090556102fa806100376000396000f3fe608060405234801561001057600080fd5b50600436106100575760003560e01c806306fdde031461005c578063313ce5671461009b57806370a08231146100b557806395d89b41146100e3578063a9059cbb14610105575b600080fd5b6100856040518060400160405280600a8152602001692a32b9ba102a37b5b2b760b11b81525081565b60405161009291906101d1565b60405180910390f35b6100a3600681565b60405160ff9091168152602001610092565b6100d56100c336600461023c565b60006020819052908152604090205481565b604051908152602001610092565b610085604051806040016040528060038152602001621514d560ea1b81525081565b61011861011336600461025e565b610128565b6040519015158152602001610092565b336000908152602081905260408120548211156101755760405162461bcd60e51b815260206004820152600760248201526662616c616e636560c81b604482015260640160405180910390fd5b336000908152602081905260408120805484929061019490849061029e565b90915550506001600160a01b038316600090815260208190526040812080548492906101c19084906102b1565b9091555060019150505b92915050565b60006020808352835180602085015260005b818110156101ff578581018301518582016040015282016101e3565b506000604082860101526040601f19601f8301168501019250505092915050565b80356001600160a01b038116811461023757600080fd5b919050565b60006020828403121561024e57600080fd5b61025782610220565b9392505050565b6000806040838503121561027157600080fd5b61027a83610220565b946020939093013593505050565b634e487b7160e01b600052601160045260246000fd5b818103818111156101cb576101cb610288565b808201808211156101cb576101cb61028856fea26469706673582212207ef226a73b666960603920c8a46149055879083c8a21bb10609bd3b9bdcd507564736f6c63430008180033';
const word = (hex) => hex.replace(/^0x/, '').padStart(64, '0');
/**
 * The test token's code, with another symbol and name of the same lengths: a copy that calls itself
 * "ETH" ("Ether Coin"), as anyone can deploy one. The code keeps each text shifted in a PUSH.
 */
const COPY_CODE = (() => {
  const symbol = '621514d560ea1b';
  const name = '692a32b9ba102a37b5b2b760b11b';
  if (TOKEN_CODE.split(symbol).length !== 2 || TOKEN_CODE.split(name).length !== 2) throw new Error("the test token's code changed");
  const shifted = (text, by) => (BigInt(`0x${Buffer.from(text).toString('hex')}`) >> by).toString(16);
  return TOKEN_CODE.replace(symbol, `62${shifted('ETH', 2n)}60ea1b`).replace(name, `69${shifted('Ether Coin', 1n)}60b11b`);
})();
/** Simple7702Account v0.9: a batch of a site runs through it (the SDK's `SIMPLE_7702_ACCOUNT`). */
const SIMPLE_7702_ACCOUNT = '0xa46cc63eBF4Bd77888AA327837d20b23A63a56B5';
/**
 * A contract whose every call logs an ERC-20 `Approval(caller, spender, amount)` from `approve`'s
 * arguments, and returns true: the event that a token's approve logs, which the preview reads. The
 * test token has no approve.
 */
const APPROVAL = '8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
const APPROVER_CODE = `0x603a80600b6000396000f3602435600052600435337f${APPROVAL}60206000a3600160005260206000f3`;
const balanceOf = async (address) => BigInt(await rpc('eth_getBalance', [address, 'latest']));
const tokenOf = async (token, address) => BigInt(await rpc('eth_call', [{ to: token, data: `0x70a08231${word(address)}` }, 'latest']));
const nonceOf = async (address) => Number(await rpc('eth_getTransactionCount', [address, 'latest']));
/** A transaction's receipt: anvil mines at once, but gives the receipt some milliseconds later. */
const receiptOf = async (hash) => {
  for (let i = 0; i < 100; i++) {
    const r = await rpc('eth_getTransactionReceipt', [hash]);
    if (r) return r;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`anvil gave no receipt for ${hash}`);
};
/** What the chain took for a transaction: gas used × the price paid. */
const feeOf = async (hash) => {
  const r = await receiptOf(hash);
  return BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice);
};
/** Whole tokens as base units. */
const units = (text, decimals) => {
  const [whole, part = ''] = text.split('.');
  return BigInt(whole + part.padEnd(decimals, '0'));
};

/** Chromium with the build, and the side panel's page in a tab. */
const launch = async () => {
  const browser = await puppeteer.launch({
    executablePath: process.env.CHROME,
    headless: true,
    userDataDir: profile,
    args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, '--no-first-run'],
  });
  const worker = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('background.js'), { timeout: 20_000 });
  const origin = `chrome-extension://${new URL(worker.url()).host}`;
  const core = await (await browser.waitForTarget((t) => t.url().endsWith('/offscreen.html'), { timeout: 20_000 })).asPage();
  // RAILGUN's engine starts its proof-of-innocence refresh with no `await` (`refreshPOIsForAllTXIDVersions`):
  // a refresh that fails, also one that a lock stops, is an unhandled rejection in the engine's frame.
  // It is the engine's own, and the wallet goes on: the check logs it.
  core.on('pageerror', (e) => (e.message === 'Failed to refresh POIs' ? log(`the engine: ${e.message}`) : errors.push(`core page error: ${e.message}`)));
  // The core's log, for a failure: its last lines show where it stopped.
  core.on('console', (m) => coreLog.push(`${((Date.now() - t0) / 1000).toFixed(1)}s ${m.type()} ${m.text().slice(0, 300)}`));
  const page = await browser.newPage();
  await page.setViewport({ width: 360, height: 720 });
  page.on('pageerror', (e) => errors.push(`page error: ${e.message}`));
  page.on('console', (m) => m.type() === 'error' && errors.push(`console error: ${m.text()}`));
  // A virtual authenticator with PRF stands in for Windows Hello, a phone or a security key, and
  // passes the user check by itself. The page has it before it loads: no passkey prompt of this
  // check can reach the computer's own authenticator.
  const cdp = await page.createCDPSession();
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true },
  });
  await page.goto(`${origin}/sidepanel.html`);
  return { browser, origin, core, page, passkeys: async () => (await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials.length };
};

let browser;
let anvil;
try {
  let core, page, passkeys, origin;
  ({ browser, core, page, passkeys, origin } = await launch());

  const screen = (name, timeout = 30_000) => page.waitForSelector(`[data-screen="${name}"]`, { visible: true, timeout });
  /** A click on the control that shows `text`, inside `within`, when it can be used and has stopped moving, in the middle of the screen when the dock can cover it. */
  const click = async (text, tag = 'button', within = 'body') => {
    const found = await page.waitForFunction(
      (text, tag, within) => {
        const moves = (el) => el.getAnimations().some((a) => a.playState === 'running' && Number.isFinite(a.effect.getComputedTiming().endTime));
        const inPlace = (el) => !el || (!moves(el) && inPlace(el.parentElement));
        const usable = (el) => !el.disabled && !el.closest('[inert]') && el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
        return [...document.querySelectorAll(`${within} ${tag}`)].find((el) => el.textContent.trim().includes(text) && usable(el) && inPlace(el)) ?? false;
      },
      { timeout: 30_000 },
      text,
      tag,
      within,
    );
    // A row at the end of a long list can be behind the dock: it comes to the middle of the screen first, as a user scrolls to it.
    await found.asElement().evaluate((el) => {
      const box = el.getBoundingClientRect();
      const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      if (!top || !el.contains(top) || box.bottom > innerHeight - 80) el.scrollIntoView({ block: 'center' });
    });
    await found.asElement().click();
  };
  const shoot = async (name, on = page) => {
    for (const theme of ['light', 'dark']) {
      await on.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }]);
      await new Promise((done) => setTimeout(done, 250));
      await on.screenshot({ path: join(shots, `${name}-${theme}.png`) });
    }
  };
  const sheet = 'dialog[open]';
  const sheetGone = () => page.waitForFunction(() => !document.querySelector('dialog[open]'));
  const text = (selector) => page.$eval(selector, (el) => el.textContent.trim()).catch(() => null);
  const view = async (label, name) => {
    await page.locator(`.dock button[aria-label="${label}"]`).click();
    await screen(name);
  };
  const lock = async () => {
    await page.locator('button[aria-label="Lock the wallet"]').click();
    await screen('unlock');
  };
  const unlock = async (password) => {
    await page.locator('input[type="password"]').fill(password);
    // The password's own button, when it is on: never the passkey's.
    await page.locator('[data-screen="unlock"] button[type="submit"]:not([disabled])').click();
  };
  const security = async () => {
    await view('Settings', 'settings');
    await click('Security');
    await screen('security');
  };
  /** From a screen back to the view below it. */
  const back = async (to = 'settings') => {
    await page.locator('button[aria-label="Back"]').click();
    await screen(to);
  };
  /**
   * The page's own port to the core, as a screen has it: the answer of each call, or its error, and
   * every state that the core sends in `wait` ms.
   */
  const fromCore = (calls, wait = 0, on = page) =>
    on.evaluate(
      (calls, wait) =>
        new Promise((done) => {
          const port = chrome.runtime.connect({ name: 'ender-core' });
          const answers = {};
          const states = {};
          const finish = () => {
            if (Object.keys(answers).length < calls.length) return;
            setTimeout(() => {
              port.disconnect();
              done({ answers, states });
            }, wait);
          };
          port.onMessage.addListener((msg) => {
            if (msg.type === 'state') states[msg.service] = msg.state;
            if (msg.type !== 'result') return;
            answers[msg.id] = msg.error ? { error: msg.error } : { value: msg.value };
            finish();
          });
          calls.forEach(([service, action, args = []], i) => port.postMessage({ type: 'call', id: i + 1, service, action, args }));
          finish();
          // A call that does not end in 30 s gives no answer, and its check fails.
          setTimeout(() => {
            port.disconnect();
            done({ answers, states });
          }, 30_000);
        }),
      calls,
      wait,
    );

  // Create a wallet with a new phrase.
  await screen('welcome');
  await shoot('welcome');
  await click('Create a wallet');
  await screen('choose');
  await click('Recovery phrase');
  await screen('phrase');
  const words = await page.$$eval('.words li', (items) => items.map((li) => li.textContent));
  check(words.length === 12, `the new phrase has ${words.length} words`);
  const phrase = words.join(' ');
  await click('I wrote the words down', 'label');
  await click('Continue');
  await screen('password');
  await page.type('input[autocomplete="new-password"]', PASSWORD);
  await page.keyboard.press('Tab');
  await page.keyboard.type(PASSWORD);
  await shoot('password');
  await click('Create the wallet');
  await screen('quick');
  await click('Not now');
  await screen('ready');
  await click('Look around first');
  await screen('home');
  log('created');
  check(!(await text('.wname'))?.includes(NAME), 'a new wallet has a name');
  await shoot('home');

  // Every view opens, and shows its empty state: the other parts of the wallet come later.
  await view('Public addresses', 'public');
  await shoot('public');
  await view('Settings', 'settings');
  check(!(await page.$$eval('button', (els) => els.some((b) => /A site asks|Reset the balances/.test(b.textContent)))), "the settings have the mock's developer part");
  await shoot('settings');
  // "Show testnets": off in a new wallet, with no Sepolia in the list. The rest of the check uses Sepolia: on.
  const testnets = '[role="switch"][aria-label="Show testnets"]';
  await click('Networks');
  await screen('networks');
  check((await page.$eval(testnets, (el) => el.getAttribute('aria-checked'))) === 'false', 'a new wallet has the test networks on');
  check(!(await text('[data-screen="networks"]'))?.includes('Sepolia'), 'a new wallet shows Sepolia');
  await page.locator(testnets).click();
  await page.waitForSelector(`${testnets}[aria-checked="true"]`);
  check(!!(await text('[data-screen="networks"]'))?.includes('Sepolia'), 'Sepolia does not show with the test networks on');
  await back();
  await click('Connected sites');
  await screen('sites');
  await back();
  await view('Home', 'home');

  // A page can call only the actions that the core lists. The RPC mode is in the list: it refuses a mode that is not one.
  const calls = [
    ['vault', 'phrase'],
    ['vault', 'destroy'],
    ['vault', 'load'],
    ['vault', 'constructor'],
    ['vault', '__proto__'],
    ['accounts', 'signer'],
    ['accounts', 'setAutoShield'],
    ['accounts', 'open'],
    ['networks', 'select'],
    ['balances', 'open'],
    ['balances', 'loadNetwork'],
    ['sites', 'signer'],
    ['sites', 'connect'],
    ['sites', 'preview'],
    ['siteRequests', 'request'],
    ['siteRequests', 'chainOf'],
    ['siteRequests', 'open'],
    ['transport', 'fetch'],
    ['transport', 'fetchBytes'],
    ['transport', 'open'],
    ['transport', 'setMode', 'tor'],
    ['transport', 'setMode'],
    ['session', 'open'],
    ['walletName', 'close'],
    ['send', 'send'],
    ['send', 'track'],
    ['transfer', 'set'],
    ['toString', 'call'],
  ];
  const refused = await page.evaluate(
    (calls) =>
      new Promise((done) => {
        const port = chrome.runtime.connect({ name: 'ender-core' });
        const answers = {};
        port.onMessage.addListener((msg) => {
          if (msg.type !== 'result') return;
          answers[msg.id] = msg.error ?? `value: ${JSON.stringify(msg.value)}`;
          if (Object.keys(answers).length === calls.length) {
            port.disconnect();
            done(answers);
          }
        });
        calls.forEach(([service, action, ...args], i) => port.postMessage({ type: 'call', id: i + 1, service, action, args }));
      }),
    calls,
  );
  for (const [id, answer] of Object.entries(refused)) {
    const [service, action] = calls[id - 1];
    const wanted = service === 'transport' && action === 'setMode' ? /^That is not an RPC mode\.$/ : /^The wallet has no action /;
    check(wanted.test(answer), `the call ${calls[id - 1].join('.')} was not refused: ${answer}`);
  }

  // Lock, a wrong password, unlock.
  await lock();
  check(!(await page.$('.wname')), 'the lock screen shows the wallet');
  await shoot('unlock');
  await unlock('wrong password here');
  await page.waitForSelector('[role="alert"]', { timeout: 30_000 });
  check((await text('[role="alert"]')) === 'Incorrect password.', `a wrong password shows "${await text('[role="alert"]')}"`);
  await unlock(PASSWORD);
  await screen('home');
  log('unlocked');

  // Change the password: the old one is refused after it, the new one opens.
  await security();
  await click('Change the password');
  const fields = await page.$$(`${sheet} input[type="password"]`);
  for (const [i, value] of [PASSWORD, NEW_PASSWORD, NEW_PASSWORD].entries()) await fields[i].type(value);
  await click('Change the password', 'button', sheet);
  await sheetGone();
  check((await text('[data-screen="security"] .notice'))?.startsWith('Password changed. The passkey is off'), 'no note says that the password is changed');
  await back();
  await view('Home', 'home');
  await lock();
  await unlock(PASSWORD);
  await page.waitForSelector('[role="alert"]', { timeout: 30_000 });
  await unlock(NEW_PASSWORD);
  await screen('home');
  log('password changed');

  // The phrase that the wallet shows is the phrase of the creation.
  await security();
  await click('Show the recovery phrase');
  await page.type(`${sheet} input[type="password"]`, NEW_PASSWORD);
  await click('Show the phrase', 'button', sheet);
  await page.waitForSelector('[data-phrase="shown"]', { timeout: 30_000 });
  const shown = await page.$$eval('[data-phrase="shown"] li', (items) => items.map((li) => li.textContent).join(' '));
  check(shown === phrase, 'the phrase that the wallet shows is not the phrase of the creation');
  await click('Done', 'button', sheet);
  await sheetGone();
  await back();

  // The wallet's name: in the bar of the views.
  await view('Settings', 'settings');
  await click('Wallet name');
  await page.waitForSelector(`${sheet} [data-sheet="wallet-name"]`, { visible: true });
  await page.keyboard.type(NAME);
  await page.keyboard.press('Enter');
  await sheetGone();
  await page.waitForFunction((name) => document.querySelector('.wname')?.textContent.trim() === name, { timeout: 10_000 }, NAME).catch(() => {});
  check((await text('.wname')) === NAME, `the bar shows the name "${await text('.wname')}"`);

  // The RPC's way: Nox at first. Direct is the choice at once, with its caution. The local chain's
  // requests go direct in each mode, and no check chooses Nym: that starts the real Nym network.
  await page.waitForSelector('[data-rpc="nox"]', { timeout: 10_000 });
  await click('Direct', 'label');
  await page.waitForSelector('[data-rpc="direct"]', { timeout: 10_000 });
  check((await text('[data-rpc] .caution')) === 'The RPC sees your IP address.', `direct RPC says "${await text('[data-rpc] .caution')}"`);
  await shoot('settings-direct');

  // Quick unlock with a passkey, on the page's virtual authenticator.
  await security();
  await page.locator('button[role="switch"][aria-label="Unlock with a passkey"]').click();
  await page.type(`${sheet} input[type="password"]`, NEW_PASSWORD);
  await click('Turn on the passkey', 'button', sheet);
  await page.waitForSelector('button[role="switch"][aria-label="Unlock with a passkey"][aria-checked="true"]', { timeout: 30_000 });
  check((await passkeys()) === 1, 'the passkey was not made');
  const sealed = await core.evaluate(() => localStorage.getItem('wallet.passkey.v1'));
  check(!!sealed && !sealed.includes(NEW_PASSWORD), 'the sealed record is missing, or holds the password');
  await back();
  await view('Home', 'home');
  await lock();
  await click('Unlock with a passkey');
  await screen('home');
  log('passkey');

  // While the wallet is locked, a page cannot change the RPC mode: the choice would not be saved.
  await lock();
  const lockedMode = await page.evaluate(
    () =>
      new Promise((done) => {
        const port = chrome.runtime.connect({ name: 'ender-core' });
        port.onMessage.addListener((msg) => {
          if (msg.type !== 'result') return;
          port.disconnect();
          done(msg.error ?? 'no error');
        });
        port.postMessage({ type: 'call', id: 1, service: 'transport', action: 'setMode', args: ['nox'] });
      }),
  );
  check(lockedMode === 'Unlock the wallet first.', `a change of the RPC mode while locked gave "${lockedMode}"`);
  await click('Unlock with a passkey');
  await screen('home');

  // A restart of the browser with the same profile: the wallet is there, locked, with its name.
  await browser.close();
  ({ browser, core, page, passkeys, origin } = await launch());
  await screen('unlock');
  check(!!(await page.$$eval('button', (els) => els.some((b) => b.textContent.includes('Unlock with a passkey')))), 'quick unlock is off after the restart');
  await unlock(NEW_PASSWORD);
  await screen('home');
  check((await text('.wname')) === NAME, `after the restart the bar shows the name "${await text('.wname')}"`);
  log('restarted');

  // The choice of direct RPC is kept: a new browser's core read it from the app database. Then Nox again, for the rest of the check.
  await view('Settings', 'settings');
  check(!!(await page.waitForSelector('[data-rpc="direct"]', { timeout: 15_000 }).catch(() => null)), 'the choice of direct RPC is gone after a restart and an unlock');
  await click('Networks');
  await screen('networks');
  check(!!(await page.$('[role="switch"][aria-label="Show testnets"][aria-checked="true"]')), 'the test networks are off after a restart and an unlock');
  await back();
  await screen('settings');
  await click('Nox', 'label');
  await page.waitForSelector('[data-rpc="nox"]', { timeout: 10_000 });
  check((await text('[data-rpc] .caption')) === 'The RPC does not see your IP address.', `Nox says "${await text('[data-rpc] .caption')}"`);
  await view('Home', 'home');
  log('rpc mode');

  // Neither the password nor the phrase is on the disk. Chrome's code cache holds scripts, not these.
  const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
  const secrets = [PASSWORD, NEW_PASSWORD, phrase].map((s) => [Buffer.from(s, 'utf8'), Buffer.from(s, 'utf16le')]).flat();
  for (const file of files(profile)) {
    if (statSync(file).size > 200_000_000) continue;
    let bytes;
    try {
      bytes = readFileSync(file);
    } catch {
      continue; // Locked by Chromium.
    }
    if (secrets.some((s) => bytes.includes(s))) errors.push(`a password or the phrase is in ${file}`);
  }

  // Delete the wallet: the setup starts again.
  await security();
  await click('Delete the wallet from this browser');
  await click('I have my recovery phrase', 'label', sheet);
  await click('Delete the wallet', 'button', sheet);
  await screen('welcome', 60_000);
  check((await core.evaluate(() => localStorage.getItem('wallet.vault.v1'))) === null, 'the keystore is still there after the delete');
  log('deleted');

  // The read side, on a local anvil chain with a balance that the check sets: no real funds. The
  // wallet of anvil's test phrase.
  // Prague: a site's batch is an EIP-7702 transaction.
  anvil = spawn(process.env.ANVIL ?? 'anvil', ['--port', '18545', '--silent', '--hardfork', 'prague'], { stdio: 'ignore' });
  for (let i = 0; ; i++) {
    try {
      await rpc('eth_chainId');
      break;
    } catch (e) {
      if (i > 100) throw new Error(`anvil did not start: ${e?.message ?? e}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  await rpc('anvil_setCode', [SIMPLE_7702_ACCOUNT, ACCOUNT_CODE]);
  await new Promise((done) => proxy.listen(18546, '127.0.0.1', done));
  // Two test tokens, which come to Account 1 from another address, as a user's tokens come: the test
  // token, and a copy that calls itself "ETH". Anvil's last test account deploys them, with no key
  // here. Their code makes no log at the deploy: each one comes to Account 1 after its add through
  // the form, so that the wallet's own scan of the logs cannot add it first.
  const deployer = (await rpc('eth_accounts')).at(-1);
  const deploy = async (data) => (await receiptOf(await rpc('eth_sendTransaction', [{ from: deployer, data }]))).contractAddress.toLowerCase();
  const sendToken = async (token, to, units) => receiptOf(await rpc('eth_sendTransaction', [{ from: deployer, to: token, data: `0xa9059cbb${word(to)}${word(units.toString(16))}` }]));
  const TST = await deploy(TOKEN_CODE);
  const COPY = await deploy(COPY_CODE);
  await click('I already have a wallet');
  await screen('open');
  await click('Recovery phrase');
  await screen('import');
  await page.type('textarea', ANVIL_PHRASE);
  await click('Continue');
  await screen('password');
  await page.type('input[autocomplete="new-password"]', PASSWORD);
  await page.keyboard.press('Tab');
  await page.keyboard.type(PASSWORD);
  await click('Import the wallet');
  await screen('quick');
  await click('Not now');
  await screen('ready');
  await click('Open the wallet');
  await screen('home');
  // Before the first read ends: the lists load.
  await shoot('read-home-loading');
  log('imported');

  // The public address of the phrase: index 0, which the core writes into the address book.
  await view('Public addresses', 'public');
  const SHORT = `${ANVIL_ADDRESS.slice(0, 6)}…${ANVIL_ADDRESS.slice(-4)}`;
  await page.waitForFunction((s) => document.querySelector('[data-screen="public"]').textContent.includes(s), { timeout: 30_000 }, SHORT).catch(() => {});
  check((await text('[data-screen="public"]'))?.includes(`Account 1${SHORT}`), `the public addresses do not show Account 1 at ${SHORT}: ${await text('[data-screen="public"]')}`);

  // Step 8a, the network's form. Every state that a page gets from here to the end, and every
  // refusal on the screen, must be free of the made-up key: a page of the extension records them.
  const keyWatch = await browser.newPage();
  await keyWatch.goto(`${origin}/gallery.html`);
  await keyWatch.evaluate((keys) => {
    window.leaks = [];
    window.states = 0;
    window.largest = 0;
    const port = chrome.runtime.connect({ name: 'ender-core' });
    port.onMessage.addListener((m) => {
      window.states++;
      const t = JSON.stringify(m);
      window.largest = Math.max(window.largest, t.length);
      if (keys.some((k) => t.includes(k))) window.leaks.push(t.slice(0, 300));
    });
  }, [MADE_UP_KEY, MADE_UP_QUERY]);
  await page.bringToFront();
  /** The screen is the top one. */
  const onScreen = (name) => page.$(`[data-screen="${name}"]`).then((el) => el?.isVisible() ?? false);
  const networkKeys = async () => ((await fromCore([], 300)).states.networks?.networks ?? []).map((n) => n.key);
  const builtInKeys = await networkKeys();
  /** The network's form: fills it, adds, and gives the refusal on the screen, or null when the form closed with the network in the list. */
  const networkForm = async ({ name = 'Anvil', chainId, rpcUrl }) => {
    if (!(await onScreen('add-network'))) {
      if (!(await onScreen('networks'))) {
        await view('Settings', 'settings');
        await click('Networks');
        await screen('networks');
      }
      await click('Add a network');
      await screen('add-network');
    }
    for (const [field, value] of [['name', name], ['chainId', String(chainId)], ['rpcUrl', rpcUrl], ['symbol', 'ETH']]) await page.locator(`[data-screen="add-network"] input[name="${field}"]`).fill(value);
    await click('Add the network');
    const end = await new Promise((done) => {
      page.waitForSelector('[data-screen="add-network"] [data-problem]', { visible: true, timeout: 30_000 }).then(() => done('refused'), () => {});
      screen('networks', 30_000).then(() => done('added'), () => {});
      setTimeout(() => done('timeout'), 31_000);
    });
    if (end === 'timeout') throw new Error(`the network's form gave no answer in 30 s for ${rpcUrl}`);
    return end === 'refused' ? text('[data-screen="add-network"] [data-problem]') : null;
  };
  // 2. The refusals: each one shows its reason, and the list does not change. No RPC of a real
  // network is asked: an URL that is not https is refused before any request.
  for (const [chainId, rpcUrl, said] of [
    [1, ANVIL_RPC, 'Chain ID 1 is already in the list: Ethereum Mainnet.'],
    [5, ANVIL_RPC, '127.0.0.1:18545 is an RPC of chain ID 31337, not 5.'],
    [31337, 'http://rpc.example.com:18545/', 'Not an HTTPS URL: rpc.example.com:18545'],
    [31337, 'http://127.0.0.1:18599/', '127.0.0.1:18599 did not answer'],
    // 3. The made-up key: the refusal names the proxy by its host only.
    [5, KEYED_RPC, '127.0.0.1:18546 is an RPC of chain ID 31338, not 5.'],
  ]) {
    const refusal = await networkForm({ chainId, rpcUrl });
    check(!!refusal?.startsWith(said), `the network's form with chain ID ${chainId} and its RPC says "${refusal}", not "${said}"`);
    check(JSON.stringify(await networkKeys()) === JSON.stringify(builtInKeys), `a refused network changed the list: ${await networkKeys()}`);
    if (chainId === 5 && rpcUrl === ANVIL_RPC) await shoot('network-form-refused');
  }
  // 1. The local chain, and the keyed RPC as a second network. The list shows where each one reads from: its host.
  check((await networkForm({ chainId: 31337, rpcUrl: ANVIL_RPC })) === null, 'the form did not add the local chain');
  check((await networkForm({ name: 'Keyed', chainId: 31338, rpcUrl: KEYED_RPC })) === null, 'the form did not add the network of the keyed RPC');
  const netRows = await page.$$eval('[data-screen="networks"] .row', (rows) => rows.map((r) => r.textContent));
  check(netRows.some((t) => t.startsWith('AnvilChain 31337 · 127.0.0.1:18545')) && netRows.some((t) => t.startsWith('KeyedChain 31338 · 127.0.0.1:18546')), `the networks after the add: ${netRows.join(' | ')}`);
  await shoot('networks-added');
  // An error of a payment on the keyed network, whose RPC fails: ethers quotes the URL, and the page gets its host.
  proxyDown = true;
  const keyedError = (await fromCore([['send', 'preview', [{ from: { network: 'custom-31338', at: 0 }, to: { network: 'custom-31338', at: getAddress(OUTSIDE) }, token: null, amount: '0.001' }]]])).answers[1]?.error ?? '';
  check(!!keyedError && ![MADE_UP_KEY, MADE_UP_QUERY].some((k) => keyedError.includes(k)), `the error of a payment on the keyed network: ${keyedError}`);
  proxyDown = false;
  // Its removal, through its sheet: it says what goes with it.
  await click('Keyed', 'button.row');
  await page.waitForSelector(`${sheet} [data-sheet="network"]`, { visible: true });
  const keyedSheet = (await text(`${sheet} [data-sheet="network"]`)) ?? '';
  check(keyedSheet.includes('Reads from127.0.0.1:18546'), `the sheet of the keyed network: ${keyedSheet}`);
  await shoot('network-sheet');
  await click('Remove the network', 'button', sheet);
  await click('Remove', 'button', '[data-sheet="confirm-change"]');
  await sheetGone();
  await page.waitForFunction(() => !document.querySelector('[data-screen="networks"]').textContent.includes('Keyed'), { timeout: 10_000 }).catch(() => check(false, 'the keyed network is still in the list after its removal'));
  check(!(await networkKeys()).includes('custom-31338') && (await networkKeys()).includes('custom-31337'), `the networks after the removal: ${await networkKeys()}`);
  check(![MADE_UP_KEY, MADE_UP_QUERY].some((k) => JSON.stringify(netRows).includes(k)), 'the list of the networks has the made-up key');
  await back('settings');
  log('the network form');
  await rpc('anvil_setBalance', [ANVIL_ADDRESS, '0x29a2241af62c0000']); // 3 ETH
  // The refresh ends when every network's read ends, and the real networks go through Nox, which
  // can be slow or down: the check does not wait for its answer. The local chain reads direct, and
  // a slow network holds back no other.
  await page.evaluate(() => {
    const port = chrome.runtime.connect({ name: 'ender-core' });
    port.postMessage({ type: 'call', id: 1, service: 'publicBalances', action: 'refresh', args: [] });
    setTimeout(() => port.disconnect(), 200);
  });
  // Home: the local network's native currency has its own row (it is not built in), with the exact
  // amount, and no dollar value: the network has no price.
  await view('Home', 'home');
  const anvilRow = () =>
    page.$$eval('[data-list="tokens"] .row', (rows) => rows.map((r) => r.textContent).find((t) => t.includes('Anvil ETH')) ?? null);
  await page.waitForFunction(() => [...document.querySelectorAll('[data-list="tokens"] .row')].some((r) => r.textContent.includes('Anvil ETH')), { timeout: 60_000 }).catch(() => {});
  const homeRow = await anvilRow();
  check(/3 ETH/.test(homeRow ?? ''), `home does not show 3 ETH of the local network: ${homeRow}`);
  check(!/\$/.test(homeRow ?? '$'), `the local network's row has a dollar value: ${homeRow}`);
  await shoot('read-home');
  // Every built-in token that has a price shows a dollar value; any real funds of this public test
  // address on the real networks can be there too, so the check reads the rows' form, not a sum.
  const priced = await page.$$eval('[data-list="tokens"] .row', (rows) => rows.filter((r) => !r.closest('[data-pending]') && !r.querySelector('[aria-label="Not a built-in token"]')).every((r) => r.textContent.includes('$')));
  check(priced, 'a built-in token on home has no dollar value');

  // The public addresses: the account's sheet has the exact amount on the local network.
  await view('Public addresses', 'public');
  await shoot('read-public');
  await click('Account 1', '.row');
  await page.waitForSelector(`${sheet} [data-sheet="address"]`, { visible: true });
  const has = await page.$$eval(`${sheet} [data-sheet="address"] .arow`, (rows) => rows.map((r) => r.textContent));
  check(has.some((t) => t.includes('Anvil ETH') && t.includes('Anvil') && /3 ETH/.test(t)), `the sheet of Account 1 does not have 3 ETH on Anvil: ${has.join(' | ')}`);

  // "Make incoming private" is not there yet: a toast says so, and the switch stays off.
  await page.locator(`${sheet} button[role="switch"]`).click();
  await page.waitForSelector(`${sheet} .toast[role="alert"]`, { timeout: 10_000 });
  check((await text(`${sheet} .toast`)) === 'Making incoming funds private is not available yet.', `the toast says "${await text(`${sheet} .toast`)}"`);
  check((await page.$eval(`${sheet} button[role="switch"]`, (b) => b.getAttribute('aria-checked'))) === 'false', 'the switch is on after the toast');
  await shoot('read-toast');
  await page.click(`${sheet} .toast`);
  await page.waitForFunction(() => !document.querySelector('.toast'), { timeout: 5_000 });
  await page.keyboard.press('Escape');
  await sheetGone();

  // A new address with the switch on makes none; without it, one.
  const book = async () => (await fromCore([], 300)).states.accounts?.accounts ?? [];
  await click('New');
  await page.waitForSelector(`${sheet} [data-sheet="new"]`, { visible: true });
  await page.keyboard.type('Savings');
  await page.locator(`${sheet} button[role="switch"]`).click();
  await click('Make the address', 'button', sheet);
  await page.waitForSelector(`${sheet} .toast[role="alert"]`, { timeout: 10_000 });
  check((await book()).length === 1, 'an address was made with "Make incoming private" on');
  await page.locator(`${sheet} button[role="switch"]`).click();
  await click('Make the address', 'button', sheet);
  await sheetGone();
  await page.waitForFunction(() => document.querySelector('[data-screen="public"]').textContent.includes('Savings'), { timeout: 10_000 }).catch(() => {});
  check((await text('[data-screen="public"]'))?.includes('Savings'), 'the new address is not in the list');
  // Rename it, then archive it. The new address is anvil's second test account, which can have real
  // test funds on Sepolia: the screen keeps "Archive" off for an address with funds, so the check
  // archives it through the link, as the button does, and the list keeps it with the archive's mark.
  await click('Savings', '.row');
  await page.waitForSelector(`${sheet} [data-part="name"] input`, { visible: true });
  await page.$eval(`${sheet} [data-part="name"] input`, (i) => i.select());
  await page.keyboard.type('Rainy day');
  await click('Save', 'button', sheet);
  await page.waitForFunction(() => document.querySelector('dialog[open] .sheet-top')?.textContent.includes('Rainy day'), { timeout: 10_000 }).catch(() => {});
  check((await text(`${sheet} .sheet-top`))?.includes('Rainy day'), 'the rename does not show');
  await page.keyboard.press('Escape');
  await sheetGone();
  const saved = (await book()).find((a) => a.label === 'Rainy day');
  check(!!saved, 'the rename is not in the address book');
  check(!(await fromCore([['accounts', 'setArchived', [saved?.index, true]]])).answers[1]?.error, 'the archive failed');
  await page
    .waitForFunction(() => ![...document.querySelectorAll('[data-screen="public"] .row')].some((r) => r.textContent.includes('Rainy day') && !r.querySelector('[aria-label="In the archive"]')), { timeout: 10_000 })
    .catch(() => {});
  const rainy = await page.$$eval('[data-screen="public"] .row', (rows) => rows.filter((r) => r.textContent.includes('Rainy day')).map((r) => !!r.querySelector('[aria-label="In the archive"]')));
  check(rainy.length === 0 || rainy.every(Boolean), 'the archived address is in the list without the mark');

  // Receive: a public address, and the private address once the engine has the wallet.
  await view('Home', 'home');
  await click('Receive');
  await screen('receive');
  await shoot('read-receive-private');
  await page.waitForSelector('code[data-address="private"]', { timeout: 180_000 }).catch(() => {});
  const zk = await text('code[data-address="private"]');
  check(/^0zk1[0-9a-z]{100,}$/.test(zk ?? ''), `Receive does not show a private address: ${zk}`);
  await click('Private balance', 'button');
  await page.waitForSelector(`${sheet} [data-sheet="receive-into"]`, { visible: true });
  await click('Account 1', 'button', sheet);
  await sheetGone();
  check((await text('code[data-address="public"]')) === ANVIL_ADDRESS, `Receive shows "${await text('code[data-address="public"]')}" for Account 1`);
  await shoot('read-receive-public');
  await back('home');
  log('read side');

  // Public payments on the local chain. The form, its review with the network fee, and the screen
  // of the transaction; the amounts on the chain are read from anvil, not from the screen.
  const receiverField = 'input[placeholder^="0zk"]';
  const amountField = 'input[inputmode="decimal"]';
  const review = `${sheet} [data-sheet="review"]`;
  /** The form of a payment from Account 1, with the receiver and the asset whose title is `asset` on Anvil. */
  const payForm = async (to, asset) => {
    await view('Home', 'home');
    await click('Send', 'button', '.acts');
    await screen('send');
    await page.type(receiverField, to);
    await page.waitForSelector('.send-rest', { timeout: 10_000 });
    await page.locator('[data-pick="source"]').click();
    await page.waitForSelector(`${sheet} [data-sheet="source"]`, { visible: true });
    await click('Account 1', 'button', sheet);
    await sheetGone();
    await page.locator('[data-pick="asset"]').click();
    await page.waitForSelector(`${sheet} [data-sheet="asset"]`, { visible: true });
    // Only Anvil has a token with each of these names.
    await click(asset, 'button.row', sheet);
    await sheetGone();
  };
  /** Review, and gives the text of the review. */
  const toReview = async () => {
    await click('Review');
    await page.waitForSelector(review, { visible: true, timeout: 60_000 });
    return text(review);
  };
  /**
   * The most fee of the open review, in ETH: exact, from its `data-fee`. The text rounds it up to
   * four digits, so the check reads the attribute, and the text must have "≤" and the unit.
   */
  const feeIn = async () => {
    const [fee, shown] = (await page.$eval(`${sheet} [data-fee]`, (el) => [el.dataset.fee, el.textContent]).catch(() => [])) ?? [];
    return fee && /^≤ .+ ETH$/.test(shown) ? fee : null;
  };
  /**
   * Confirms the review, and waits until the payment is in a block. Gives the payment's hash.
   * `whilePending` runs while the local chain holds the payment out of a block.
   */
  const confirm = async (label, name, whilePending) => {
    if (whilePending) await rpc('evm_setAutomine', [false]);
    await click(label, 'button', sheet);
    await page.waitForSelector('[data-screen="send-running"]', { timeout: 30_000 });
    await shoot(`${name}-running`);
    if (whilePending) {
      await page.waitForSelector('[data-phase="pending"]', { timeout: 30_000 });
      const after = await whilePending();
      await rpc('evm_setAutomine', [true]);
      await rpc('evm_mine');
      await after?.();
      await page.bringToFront();
    }
    await page.waitForSelector('[data-screen="send-done"]', { timeout: 90_000 }).catch(async () => {
      throw new Error(`the payment did not end in a block: the screen says "${await text('.run')}"`);
    });
    await shoot(`${name}-done`);
    const hash = (await fromCore([], 300)).states.send?.transactions?.[0]?.hash;
    await click('Done');
    await screen('home');
    return hash;
  };
  /** Nothing went: no transaction of Account 1, after a refusal. */
  const sent = async () => nonceOf(ANVIL_ADDRESS);

  // 1. The native currency, to an address outside the wallet. The review shows the most fee before
  // the confirmation; the chain then takes the amount and a fee that is not more than it.
  let before = await balanceOf(ANVIL_ADDRESS);
  await payForm(OUTSIDE, 'Anvil ETH');
  await shoot('pay-form');
  await page.locator(amountField).fill('0.5');
  const nativeShown = await toReview();
  const fee = await feeIn();
  check(!!fee && /0\.5 ETH/.test(nativeShown) && nativeShown.includes('0x1234…5678'), `the review of a payment of 0.5 ETH shows: ${nativeShown}`);
  await shoot('pay-review');
  // The transaction that runs is the core's: a page that opens while it waits for a block shows it,
  // on home and on its own screen. The first page then closes, and the second one sees the end.
  // A page in the background polls no animation frames: the second page opens only while the
  // payment waits, and the first comes to the front again after it.
  let hash = await confirm('Send', 'pay', async () => {
    const second = await browser.newPage();
    await second.setViewport({ width: 360, height: 720 });
    second.on('pageerror', (e) => errors.push(`second page error: ${e.message}`));
    await second.goto(page.url());
    // Home shows the transaction that runs at the top of its activity.
    await second.waitForSelector('[data-screen="home"]', { visible: true, timeout: 60_000 });
    await second.$$eval('label', (labels) => labels.find((l) => l.textContent.trim() === 'Activity')?.click());
    await second.waitForSelector('[data-screen="home"] [data-progress="pending"]', { visible: true, timeout: 60_000 }).catch(() => check(false, 'a page that opens while a payment waits for a block does not show it on home'));
    check(((await second.$eval('[data-progress="pending"]', (el) => el.textContent).catch(() => '')) ?? '').includes('0.5'), 'the payment on the home of a new page does not show its amount');
    await second.locator('[data-progress="pending"] .prog-top').click();
    await second.waitForSelector('[data-screen="send-running"][data-phase="pending"]', { visible: true, timeout: 10_000 }).catch(() => check(false, 'the new page does not open the screen of the payment that runs'));
    // After the block, while the second page is in front.
    return async () => {
      await second.waitForSelector('[data-screen="send-done"]', { visible: true, timeout: 60_000 }).catch(() => check(false, 'the second page does not see the end of the payment'));
      await second.close();
    };
  });

  let paid = await feeOf(hash);
  check((await balanceOf(OUTSIDE)) === units('0.5', 18), `the receiver has ${await balanceOf(OUTSIDE)} wei, not 0.5 ETH`);
  check((await balanceOf(ANVIL_ADDRESS)) === before - units('0.5', 18) - paid, 'Account 1 did not pay exactly 0.5 ETH and the fee');
  check(!!fee && paid <= units(fee, 18), `the chain took a fee of ${paid} wei, more than the review's ${fee} ETH`);
  // The balances read again: the screen did not wait for that read.
  await page
    .waitForFunction(() => [...document.querySelectorAll('[data-list="tokens"] .row')].some((r) => r.textContent.includes('Anvil ETH') && !/\b3 ETH/.test(r.textContent)), { timeout: 60_000 })
    .catch(() => check(false, 'home still shows 3 ETH on Anvil a minute after the payment'));
  log('paid the native currency');

  // 2. The tokens, through the token's form, as a user adds a token by its contract: the refusals,
  // then what the wallet read, with the contract's address, before each one comes to Account 1.
  /** The token's form on Anvil: what the wallet read (`read`), or the refusal on the screen. */
  const tokenForm = async (contract) => {
    if (!(await onScreen('add-token'))) {
      if (!(await onScreen('tokens'))) {
        await view('Settings', 'settings');
        await click('Tokens', 'button.row');
        await screen('tokens');
      }
      await click('Add a token');
      await screen('add-token');
    }
    await page.locator('[data-pick="network"]').click();
    await page.waitForSelector(`${sheet} [data-sheet="network-list"]`, { visible: true });
    await click('Anvil', 'button', sheet);
    await sheetGone();
    await page.locator('[data-screen="add-token"] input[name="contract"]').fill(contract);
    await click('Read the token');
    const end = await new Promise((done) => {
      page.waitForSelector('[data-screen="add-token"] [data-problem]', { visible: true, timeout: 60_000 }).then(() => done('refused'), () => {});
      page.waitForSelector('[data-added]', { visible: true, timeout: 60_000 }).then(() => done('read'), () => {});
      setTimeout(() => done('timeout'), 61_000);
    });
    if (end === 'timeout') throw new Error(`the token's form gave no answer in 60 s for ${contract}`);
    return end === 'read' ? { read: await text('[data-added]') } : { refused: await text('[data-screen="add-token"] [data-problem]') };
  };
  // 5. An address with no code, a contract that is no token (Simple7702Account), and a token that the list has.
  for (const [contract, said] of [
    [OUTSIDE, 'That address is not an ERC-20 token on Anvil.'],
    [SIMPLE_7702_ACCOUNT, 'That address is not an ERC-20 token on Anvil.'],
  ]) {
    const { refused } = await tokenForm(contract);
    check(refused === said, `the token's form for ${contract} says "${refused}", not "${said}"`);
  }
  await shoot('token-form-refused');
  // 4. What the wallet read: the contract's words, its address whole, and that the wallet does not know it.
  const tst = await tokenForm(TST);
  for (const part of ['SymbolTST', 'Test Token', 'Decimals6', 'NetworkAnvil', TST, 'The wallet does not know this token']) check(!!tst.read?.includes(part), `what the wallet read of the test token does not have "${part}": ${tst.read}`);
  await shoot('token-form-read');
  await click('Done');
  await screen('tokens');
  const again = await tokenForm(TST);
  check(again.refused === 'That token is already in the list.', `a second add of the test token says "${again.refused ?? again.read}"`);
  // The copy that calls itself ETH: the form says that a built-in token has that symbol.
  const copy = await tokenForm(COPY);
  for (const part of ['SymbolETH', 'Ether Coin', COPY, 'A built-in token has the symbol ETH too']) check(!!copy.read?.includes(part), `what the wallet read of the copy does not have "${part}": ${copy.read}`);
  await shoot('token-form-copy');
  await click('Done');
  await screen('tokens');
  await back('settings');
  log('the token form');
  // Now they come to Account 1: 250 TST, and 1,234.5 of the copy.
  await sendToken(TST, ANVIL_ADDRESS, 250_000_000n);
  await sendToken(COPY, ANVIL_ADDRESS, 1_234_500_000n);
  await page.evaluate(() => {
    const port = chrome.runtime.connect({ name: 'ender-core' });
    port.postMessage({ type: 'call', id: 1, service: 'publicBalances', action: 'refresh', args: [] });
    setTimeout(() => port.disconnect(), 200);
  });
  await view('Home', 'home');
  await page
    .waitForFunction(() => [...document.querySelectorAll('[data-list="tokens"] .row')].some((r) => r.textContent.includes('Test Token') && r.textContent.includes('TST')), { timeout: 60_000 })
    .catch(() => {
      throw new Error('home does not show the test token a minute after its add');
    });
  check(((await text('[data-list="tokens"]')) ?? '').includes('250 TST'), `home does not show 250 TST: ${await text('[data-list="tokens"]')}`);
  // The copy has its own row: its contract, its exact amount from the chain, no dollar value, and never the row of ETH.
  const COPY_SHORT = `${COPY.slice(0, 6)}…${COPY.slice(-4)}`;
  await page.waitForFunction((c) => [...document.querySelectorAll('[data-list="tokens"] .row')].some((r) => r.textContent.includes(c) && r.textContent.includes('1,234.5 ETH')), { timeout: 60_000 }, COPY_SHORT).catch(() => {});
  const copyRows = await page.$$eval('[data-list="tokens"] .row', (rows, c) => rows.filter((r) => r.textContent.includes(c)).map((r) => [r.textContent, !!r.querySelector('[aria-label="Not a built-in token"]')]), COPY_SHORT);
  check(copyRows.length === 1 && copyRows[0][1] && copyRows[0][0].includes('Ether Coin') && copyRows[0][0].includes('1,234.5 ETH') && !copyRows[0][0].includes('$') && !copyRows[0][0].includes('Anvil ETH'), `home's row of the copy: ${JSON.stringify(copyRows)}`);
  check((await tokenOf(COPY, ANVIL_ADDRESS)) === 1_234_500_000n, 'the chain does not have 1,234.5 of the copy at Account 1');
  await page.$eval('[data-list="tokens"]', (el) => el.scrollIntoView({ block: 'end' }));
  await shoot('tokens-added-home');
  // Back to the top: the actions are there, and a long list (the test phrase has real tokens) keeps them out of view.
  await page.$eval('.layer.base > main', (el) => el.scrollTo(0, 0));
  await payForm(OUTSIDE, 'Test Token');
  await page.locator(amountField).fill('12.5');
  const tokenShown = await toReview();
  check(/12\.5 TST/.test(tokenShown) && !!(await feeIn()) && !!(await page.$(`${review} .review-amt [aria-label="Not a built-in token"]`)),`the review of a payment of 12.5 TST shows: ${tokenShown}`);
  await shoot('pay-token-review');
  await confirm('Send', 'pay-token');
  check((await tokenOf(TST, OUTSIDE)) === 12_500_000n && (await tokenOf(TST, ANVIL_ADDRESS)) === 237_500_000n, 'the token payment did not move exactly 12.5 TST');
  log('paid the token');

  // 3. What the wallet refuses sends nothing: an amount above the balance (in the form), the whole
  // balance with no room for the fee (in the review's check), a mixed-case address with a bad
  // checksum, and a private address from a public one (a toast).
  const nonce = await sent();
  const all = await balanceOf(ANVIL_ADDRESS);
  const allText = (all / 10n ** 18n).toString() + '.' + (all % 10n ** 18n).toString().padStart(18, '0').replace(/0+$/, '');
  await payForm(OUTSIDE, 'Anvil ETH');
  await page.locator(amountField).fill(String(all / 10n ** 18n + 1n));
  await page.waitForSelector('.amt.bad', { timeout: 10_000 });
  check(await page.$eval('.actions .btn', (b) => b.disabled), 'the form lets an amount above the balance go to the review');
  await page.locator(amountField).fill(allText);
  await click('Review');
  await page.waitForSelector('[data-problem]', { timeout: 60_000 });
  const problem = await text('[data-problem]');
  check(problem?.startsWith('There is not enough ETH for the amount and the network fee.'), `the whole balance says: ${problem}`);
  check(!(await page.$(review)), 'the review opened for an amount that the balance cannot pay with the fee');
  await shoot('pay-refused');
  await page.locator('button[aria-label="Back"]').click();
  await screen('home');
  // One letter of the checksummed address in the other case.
  const good = getAddress(OUTSIDE);
  const at = [...good].findIndex((c, i) => i > 1 && /[a-f]/i.test(c));
  const bad = good.slice(0, at) + (good[at] === good[at].toUpperCase() ? good[at].toLowerCase() : good[at].toUpperCase()) + good.slice(at + 1);
  await payForm(bad, 'Anvil ETH');
  await page.locator(amountField).fill('0.1');
  await click('Review');
  await page.waitForSelector('[data-problem]', { timeout: 30_000 });
  check((await text('[data-problem]')) === 'Invalid address, or its checksum does not match.', `a bad checksum says: ${await text('[data-problem]')}`);
  await page.locator('button[aria-label="Back"]').click();
  await screen('home');
  await payForm(zk, 'Anvil ETH');
  await page.locator(amountField).fill('0.1');
  await click('Review');
  // The wallet's own private address: the payment is a make private, which this network does not have.
  await page.waitForSelector('[data-problem]', { timeout: 30_000 });
  check((await text('[data-problem]')) === 'RAILGUN does not run on that network.', `a payment to the own private address says: ${await text('[data-problem]')}`);
  check(!(await page.$(review)), 'the review opened for a payment to a private address');
  await shoot('pay-own-private');
  await page.locator('button[aria-label="Back"]').click();
  await screen('home');
  check((await sent()) === nonce, 'a refused payment sent a transaction');
  log('refusals');

  // 4. "Max" of the native currency: the review's amount and most fee are the whole balance. After
  // it, the address keeps what the fee did not use: the most fee less the fee that the chain took.
  before = await balanceOf(ANVIL_ADDRESS);
  await payForm(OUTSIDE, 'Anvil ETH');
  await page.locator('[data-tool="max"]').click();
  const maxShown = await toReview();
  const maxFee = await feeIn();
  const maxAmount = /^([\d.]+) ETH/.exec((await text(`${review} .review-amt`)) ?? '')?.[1];
  check(!!maxFee && !!maxAmount && units(maxAmount, 18) + units(maxFee, 18) === before, `"Max" of ${before} wei shows ${maxAmount} ETH and a fee of ${maxFee} ETH`);
  await shoot('pay-max-review');
  hash = await confirm('Send', 'pay-max');
  paid = await feeOf(hash);
  const left = await balanceOf(ANVIL_ADDRESS);
  check(!!maxFee && left === units(maxFee, 18) - paid, `after "Max", Account 1 has ${left} wei, not the most fee less the fee that the chain took`);
  log(`"Max" left ${left} wei`);

  // 5. The activity: the three payments, newest first, each in a block. The test phrase also has
  // real private history on Sepolia (other people use it), which can be read by now: the check
  // counts the rows of the public payments only.
  await view('Home', 'home');
  await click('Activity', 'label');
  await page.waitForSelector('[data-list="activity"] .row', { timeout: 10_000 });
  const rows = await page.$$eval('[data-list="activity"] .row', (r) => r.map((x) => x.textContent).filter((t) => !/Private|Made private/.test(t)));
  check(rows.length === 3 && rows.every((r) => r.includes('Sent') && r.includes('0x1234…5678')), `the activity shows: ${rows.join(' | ')}`);
  await shoot('pay-activity');
  await page.locator('[data-list="activity"] .row').click();
  await page.waitForSelector(`${sheet} [data-sheet="activity"]`, { visible: true });
  // A confirmed transaction shows no "Status" line: its state is in `data-status`.
  check((await page.$eval(`${sheet} [data-sheet="activity"]`, (el) => el.dataset.status)) === 'confirmed' && !(await text(`${sheet} [data-sheet="activity"]`))?.includes('Status'), `the details say: ${await text(`${sheet} [data-sheet="activity"]`)}`);
  await shoot('pay-details');
  await page.keyboard.press('Escape');
  await sheetGone();
  log('public payments');

  // A lock: no state of the page has an address or a balance, the vault's included.
  await lock();
  const locked = (await fromCore([], 1_000)).states;
  const leak = JSON.stringify(locked).toLowerCase();
  check(!leak.includes(ANVIL_ADDRESS) && !leak.includes('0zk'), `a state of the page has an address after the lock: ${leak.slice(0, 400)}`);
  check(locked.transfer?.phase === 'idle' && locked.transfer?.draft === null, `the transaction of the page stays after the lock: ${JSON.stringify(locked.transfer)}`);
  check(
    !locked.accounts?.accounts.length && !locked.send?.transactions.length && !locked.publicBalances?.balances.length && !locked.balances?.balances.length && !locked.sites?.sites.length && !Object.keys(locked.prices?.prices ?? {}).length,
    'a state of the page has data after the lock',
  );
  // After an unlock, the address book still has the rename and the archive.
  const unlockedAt = Date.now();
  await unlock(PASSWORD);
  await screen('home', 180_000);
  log(`home ${((Date.now() - unlockedAt) / 1000).toFixed(1)} s after the unlock`);
  const after = await book();
  // The payments are still there, from the wallet database.
  const records = (await fromCore([], 300)).states.send?.transactions ?? [];
  check(records.length === 3 && records.every((r) => r.status === 'confirmed'), `the records after the lock: ${JSON.stringify(records.map((r) => [r.kind, r.status]))}`);
  await click('Activity', 'label');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-list="activity"] .row')].filter((r) => !/Private|Made private/.test(r.textContent)).length === 3, { timeout: 10_000 }).catch(() => check(false, 'the activity does not show the three payments after the lock'));
  await click('Tokens', 'label');
  check(after.some((a) => a.label === 'Rainy day' && a.archived) && after.length === 2, `the address book after the lock: ${JSON.stringify(after.map((a) => [a.label, a.archived]))}`);
  await view('Public addresses', 'public');
  await page.locator('button[aria-label="Archived addresses"]').click();
  await page.waitForSelector(`${sheet} [data-sheet="archive"]`, { visible: true });
  check((await text(`${sheet} [data-sheet="archive"]`))?.includes('Rainy day'), 'the archive does not have the renamed address after the lock');
  await page.keyboard.press('Escape');
  await sheetGone();

  // 8. After the lock and the unlock, the network and the tokens that the user added are there.
  const kept = (await fromCore([], 300)).states;
  check(!!kept.networks?.networks.some((n) => n.key === 'custom-31337' && n.rpcHost === '127.0.0.1:18545' && n.rpcUrls.length === 0), 'the local network is not there after the lock, with its host and no URL');
  check([TST, COPY].every((t) => kept.tokens?.tokens.some((x) => x.chainId === 31337 && x.address === t && !x.builtIn)), 'the added tokens are not there after the lock');

  // 7. A network that the user added has no private balance and no swap: a swap and a make private
  // do not offer its tokens, and the sheet of its token offers a payment only.
  for (const [open, name] of [
    [async () => (await view('Home', 'home'), await click('Swap', 'button', '.acts')), 'swap'],
    [async () => (await view('Public addresses', 'public'), await click('Make private', 'button', '.sum')), 'move'],
  ]) {
    await open();
    await screen(name);
    // What pays: Account 1, which has its funds on the local network. With no other asset, it is not a choice.
    if (await page.$('button[data-pick="source"]')) {
      await page.locator('button[data-pick="source"]').click();
      await page.waitForSelector(`${sheet} [data-sheet="source"]`, { visible: true });
      const account = await page.$$eval(`${sheet} .row`, (rows) => rows.map((r) => [r.textContent, r.disabled]).find(([t]) => t.includes('Account 1')));
      if (account?.[1] !== false) {
        check(!!account?.[0].includes('Nothing to send'), `the ${name} form's Account 1: ${account?.[0]}`);
        await page.keyboard.press('Escape');
      } else await click('Account 1', 'button', sheet);
      await sheetGone();
    }
    // The token that it offers, and each one in its list: none of the local network.
    const chosenAsset = (await text('[data-pick="asset"]')) ?? '';
    check(!chosenAsset.includes('Anvil') && !chosenAsset.includes(COPY_SHORT), `the ${name} form offers a token of the local network: ${chosenAsset}`);
    if (await page.$('button[data-pick="asset"]')) {
      await page.locator('button[data-pick="asset"]').click();
      await page.waitForSelector(`${sheet} [data-sheet="asset"]`, { visible: true });
      const offered = (await text(`${sheet} [data-sheet="asset"]`)) ?? '';
      check(!offered.includes('Anvil') && !offered.includes(COPY_SHORT), `the ${name} form's list offers a token of the local network: ${offered}`);
      await page.keyboard.press('Escape');
      await sheetGone();
    }
    await shoot(`user-network-${name}`);
    await page.locator('button[aria-label="Back"]').click();
  }
  await view('Home', 'home');
  await click('Test Token', 'button.row', '[data-list="tokens"]');
  await page.waitForSelector(`${sheet} [data-sheet="token"]`, { visible: true });
  const tstActs = await page.$$eval(`${sheet} .sheet-acts button`, (b) => b.map((x) => x.textContent));
  check(tstActs.join() === 'Send', `the sheet of the test token offers ${tstActs.join(', ')}`);
  await shoot('user-network-token-sheet');
  await page.keyboard.press('Escape');
  await sheetGone();
  log('what a network that the user added offers');

  // 6. The copy's removal, from its sheet: it leaves the lists, and the chain keeps its funds. A third
  // token comes to Account 1, which no one adds: the wallet's scan of the logs finds it after the
  // unlock, and so has read the copy's transfer again. The copy must not come back with it.
  const copyOnChain = await tokenOf(COPY, ANVIL_ADDRESS);
  await click(COPY_SHORT, 'button.row', '[data-list="tokens"]');
  await page.waitForSelector(`${sheet} [data-sheet="token"]`, { visible: true });
  await click('Remove it from the list', 'button', sheet);
  check(((await text(`${sheet} [data-part="remove"]`)) ?? '').includes('The funds stay on the chain'), 'the removal does not say that the funds stay on the chain');
  await shoot('token-remove');
  await click('Remove it', 'button', sheet);
  await sheetGone();
  await page.waitForFunction((c) => ![...document.querySelectorAll('[data-list="tokens"] .row')].some((r) => r.textContent.includes(c)), { timeout: 10_000 }, COPY_SHORT).catch(() => check(false, 'the copy is on home after its removal'));
  const FOUND = await deploy(TOKEN_CODE);
  await sendToken(FOUND, ANVIL_ADDRESS, 7_000_000n);
  await lock();
  await unlock(PASSWORD);
  await screen('home', 180_000);
  const tokenList = async () => (await fromCore([], 300)).states.tokens?.tokens ?? [];
  // The scan after an unlock waits for the scan of the unlock before, whose requests to the real
  // networks go through Nox and can hang for minutes: the check waits 90 s at most, and says so when
  // the scan did not come. The SDK's test proves the rule itself (`tokens: a removed token does not come back`).
  const foundAt = Date.now();
  let scanned = false;
  while (Date.now() - foundAt < 90_000 && !(scanned = (await tokenList()).some((t) => t.address === FOUND))) await new Promise((r) => setTimeout(r, 2_000));
  log(scanned ? `the scan of the logs found the third token ${((Date.now() - foundAt) / 1000).toFixed(0)} s after the unlock: it read the copy's transfer again` : "NOT PROVED in this run: the scan of the logs did not come in 90 s after the unlock (it waits for the scan of the real networks through Nox); the list is the wallet database's");
  check(!(await tokenList()).some((t) => t.address === COPY), 'the removed copy came back after the lock');
  check(!(((await text('[data-list="tokens"]')) ?? '').includes(COPY_SHORT)), 'home shows the removed copy after the lock');
  check((await tokenOf(COPY, ANVIL_ADDRESS)) === copyOnChain, "the removal changed the copy's balance on the chain");
  log('a removed token stays away');
  // Sites: a page of the web finds Ender, connects, reads, changes its network and asks for
  // signatures. The check answers each request of a made-up `.test` host itself (no real site, no
  // server): Chrome takes it as an https page, so the manifest's content scripts run in it. The
  // wallet's own page is `sidepanel.html` in a tab: while it is open, the core counts it as the open
  // side panel (its port), as it counts the real one.
  let helper;
  const accountAddresses = after.map((a) => a.address.toLowerCase());
  // Each page names its icon as a `data:` image: the wallet reads an icon's URL through Nox, and a check
  // sends no request to an outside host. A page with no icon would name `/favicon.ico` of its `.test` host.
  const siteIcon = (host) => `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='7' fill='%23${host === 'site-a.test' ? 'e8590c' : '1c7ed6'}'/%3E%3C/svg%3E`;
  const siteHtml = (title, host) => `<!doctype html><html><head><title>${title}</title><link rel="icon" href="${siteIcon(host)}"></head><body><script>
window.found = []; window.events = []; window.answers = {}; window.posts = [];
window.addEventListener('eip6963:announceProvider', (e) => window.found.push(e.detail));
window.addEventListener('message', (e) => { if (e.data && e.data.ender === 'answer') window.posts.push(e.data); });
window.dispatchEvent(new Event('eip6963:requestProvider'));
</script></body></html>`;
  /** The page's provider, its events and its answers, as a dapp keeps them. A page in the background runs no animation frames: each wait on a site's page polls. */
  const prepare = async (p) => {
    await p.waitForFunction(() => window.found.length > 0, { timeout: 10_000, polling: 100 });
    await p.evaluate(() => {
      const eth = window.found.find((f) => f.info.rdns === 'money.ender.wallet')?.provider;
      window.eth = eth;
      eth.on('accountsChanged', (a) => window.events.push(['accounts', a]));
      eth.on('chainChanged', (c) => window.events.push(['chain', c]));
      let n = 0;
      window.ask = (method, params) => {
        const key = `k${++n}`;
        window.answers[key] = eth.request({ method, params }).then(
          (result) => ({ result }),
          (e) => ({ code: e.code, message: e.message }),
        );
        return key;
      };
    });
  };
  const openSite = async (host) => {
    const p = await browser.newPage();
    p.on('pageerror', (e) => errors.push(`${host} page error: ${e.message}`));
    await p.setRequestInterception(true);
    p.on('request', (r) => {
      const u = new URL(r.url());
      if (!u.hostname.endsWith('.test')) return void r.abort();
      void r.respond(u.pathname === '/' ? { status: 200, contentType: 'text/html', body: siteHtml(`Site ${u.hostname}`, u.hostname) } : { status: 404, body: '' });
    });
    await p.goto(`https://${host}/`);
    await prepare(p);
    return p;
  };
  const ask = (p, method, params = []) => p.evaluate((method, params) => window.ask(method, params), method, params);
  /** The page's answer, or `{ timeout: true }` after `ms`. */
  const answerOf = (p, key, ms = 30_000) => p.evaluate((key, ms) => Promise.race([window.answers[key], new Promise((done) => setTimeout(() => done({ timeout: true }), ms))]), key, ms);
  const callOn = async (p, method, params = [], ms) => answerOf(p, await ask(p, method, params), ms);
  const eventsOf = (p) => p.evaluate(() => window.events);
  const requestWindows = () => browser.targets().filter((t) => t.url().includes('/request.html'));
  /** The request window that opens next. */
  const nextWindow = async () => {
    const target = await browser.waitForTarget((t) => t.url().includes('/request.html'), { timeout: 20_000 }).catch(async () => {
      const waiting = await fromCore([], 300, helper).catch(() => null);
      throw new Error(`no request window opened: the core has ${JSON.stringify(waiting?.states.siteRequests)}; the targets are ${browser.targets().map((t) => t.url()).join(' ')}`);
    });
    const popup = await target.asPage();
    popup.on('pageerror', (e) => errors.push(`request window error: ${e.message}`));
    await popup.setViewport({ width: 380, height: 600 });
    return popup;
  };
  const closedIn = (p, ms) => new Promise((done) => (p.isClosed() ? done(true) : (p.once('close', () => done(true)), setTimeout(() => done(false), ms))));
  const sheetOrigin = (on, within) => on.$eval(`${within} [data-origin]`, (el) => el.textContent.trim()).catch(() => null);

  // 1. A page finds Ender through EIP-6963, and has no account before a connect.
  const siteA = await openSite('site-a.test');
  check((await siteA.evaluate(() => window.found.map((f) => f.info.rdns))).includes('money.ender.wallet'), 'the page did not find Ender through EIP-6963');
  check(await siteA.evaluate(() => window.ethereum === window.eth), 'Ender did not take a free window.ethereum');
  const firstAccounts = await callOn(siteA, 'eth_accounts');
  check(Array.isArray(firstAccounts.result) && firstAccounts.result.length === 0, `eth_accounts before a connect: ${JSON.stringify(firstAccounts)}`);

  // 2, 3. A connect asks the user in the open side panel, with the origin that Chrome gave. A second
  // connect of the same site gets the same answer, with no second question.
  const connectA = await ask(siteA, 'eth_requestAccounts');
  const connectA2 = await ask(siteA, 'eth_requestAccounts');
  await page.bringToFront();
  await page.waitForSelector(`${sheet} [data-request="connect"]`, { visible: true, timeout: 30_000 });
  check((await sheetOrigin(page, sheet)) === 'site-a.test', `the connect in the side panel shows the origin "${await sheetOrigin(page, sheet)}"`);
  check(requestWindows().length === 0, 'a request window opened while the side panel is open');
  // The page names an icon. The question goes to a wallet page without the icon's URL, and shows no
  // icon: a fake site can copy the logo of a known one.
  const connectAsked = (await fromCore([], 300)).states.siteRequests?.requests ?? [];
  check(connectAsked.length === 1 && connectAsked[0].kind === 'connect' && connectAsked[0].iconUri === null, `the connect question, as a page gets it: ${JSON.stringify(connectAsked)}`);
  check(!(await page.$(`${sheet} [data-site-icon]`)), "the connect question shows the site's icon");
  await shoot('site-connect-panel');
  await click('Connect', 'button', sheet);
  await sheetGone();
  const gotA = await answerOf(siteA, connectA);
  const A = gotA.result?.[0];
  check(gotA.result?.length === 1 && /^0x[0-9a-f]{40}$/.test(A ?? ''), `the connect gave ${JSON.stringify(gotA)}`);
  check(!accountAddresses.includes(A), "the site got an account's address");
  check(JSON.stringify((await answerOf(siteA, connectA2)).result) === JSON.stringify([A]), 'the second connect of the site did not get the same address');
  check(!(await page.$(`${sheet} [data-request]`)), 'the second connect of the site asked again');
  const sitesNow = async (on = page) => (await fromCore([], 300, on)).states.sites?.sites ?? [];
  check((await sitesNow()).some((x) => x.origin === 'site-a.test' && x.address === A && x.connected), 'the sites list does not have site-a.test with its address');
  await siteA.waitForFunction((a) => window.events.some(([e, v]) => e === 'accounts' && v[0] === a), { timeout: 10_000, polling: 100 }, A).catch(() => check(false, 'the page did not get accountsChanged after the connect'));
  log('a site connected in the side panel');

  // 4. A refusal: 4001, and no site.
  const siteB = await openSite('site-b.test');
  const refusedB = await ask(siteB, 'eth_requestAccounts');
  await page.bringToFront();
  await page.waitForSelector(`${sheet} [data-request="connect"]`, { visible: true, timeout: 30_000 });
  check((await sheetOrigin(page, sheet)) === 'site-b.test', `the second connect shows the origin "${await sheetOrigin(page, sheet)}"`);
  await click('Reject', 'button', sheet);
  await sheetGone();
  check((await answerOf(siteB, refusedB)).code === 4001, 'a refused connect did not give 4001');
  check(!(await sitesNow()).some((x) => x.origin === 'site-b.test'), 'a refused connect added the site');

  // 2. With no side panel, the request's own window: one, for two questions. Every page of the side
  // panel closes.
  const closePanels = async () => {
    const panels = (await browser.pages()).filter((p) => p.url().includes('/sidepanel.html'));
    log(`closing ${panels.length} side panel pages`);
    for (const p of panels) await p.close();
  };
  await closePanels();
  helper = await browser.newPage();
  await helper.goto(`${origin}/gallery.html`);
  const connectB = await ask(siteB, 'eth_requestAccounts');
  let popup = await nextWindow();
  await popup.waitForSelector('[data-request="connect"]', { visible: true, timeout: 30_000 });
  check((await sheetOrigin(popup, '.request')) === 'site-b.test', `the request window shows the origin "${await sheetOrigin(popup, '.request')}"`);
  await shoot('site-connect-window', popup);
  const SIGNED_TEXT = 'Sign in to site-a.test\n\nNonce: 42';
  const signA = await ask(siteA, 'personal_sign', [SIGNED_TEXT, A]);
  await new Promise((done) => setTimeout(done, 1_500));
  check(requestWindows().length === 1, `a second question opened ${requestWindows().length} request windows`);
  await popup.locator('.request .btn-primary').click();
  // 5. The second site gets another address, and never the first one's.
  const gotB = await answerOf(siteB, connectB);
  const B = gotB.result?.[0];
  check(gotB.result?.length === 1 && B !== A && !accountAddresses.includes(B), `the second site got ${JSON.stringify(gotB)}`);
  // 6. personal_sign shows the text; the signature recovers to the site's address.
  await popup.waitForSelector('[data-request="sign"]', { visible: true, timeout: 30_000 });
  check((await popup.$eval('[data-part="message"]', (el) => el.textContent)) === SIGNED_TEXT, 'the request window does not show the text to sign');
  await shoot('site-sign-message', popup);
  const closing = closedIn(popup, 15_000);
  await popup.locator('.request .btn-primary').click();
  const signature = (await answerOf(siteA, signA)).result;
  check(!!signature && verifyMessage(SIGNED_TEXT, signature).toLowerCase() === A, "the message's signature does not recover to the site's address");
  check(await closing, 'the request window did not close after the last answer');
  log('a second site in the request window, and a signature');

  // 6. Typed data: its domain, type and message show; the signature recovers to the site's address.
  const chainA = Number((await callOn(siteA, 'eth_chainId')).result);
  const domain = { name: 'Test Token', version: '1', chainId: chainA, verifyingContract: '0x00000000000000000000000000000000000c0ffe' };
  const types = { Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' }] };
  const permit = { owner: A, spender: OUTSIDE, value: '1000000', nonce: '0', deadline: '4102444800' };
  const typed = JSON.stringify({ types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], ...types }, primaryType: 'Permit', domain, message: permit });
  const signTyped = await ask(siteA, 'eth_signTypedData_v4', [A, typed]);
  popup = await nextWindow();
  await popup.waitForSelector('[data-request="sign"] [data-part="domain"]', { visible: true, timeout: 30_000 });
  const shownTyped = await popup.$eval('.request', (el) => el.textContent);
  check(shownTyped.includes('Permit') && shownTyped.includes(domain.verifyingContract) && shownTyped.includes(OUTSIDE) && shownTyped.includes('4102444800'), `the typed data does not show whole: ${shownTyped}`);
  await shoot('site-sign-typed', popup);
  const typedClosed = closedIn(popup, 15_000);
  await popup.locator('.request .btn-primary').click();
  const typedSignature = (await answerOf(siteA, signTyped)).result;
  check(!!typedSignature && verifyTypedData(domain, types, permit, typedSignature).toLowerCase() === A, "the typed data's signature does not recover to the site's address");
  await typedClosed;
  // A refused signature: 4001.
  const refuseSign = await ask(siteA, 'personal_sign', ['Do not sign this', A]);
  popup = await nextWindow();
  await popup.waitForSelector('[data-request="sign"]', { visible: true, timeout: 30_000 });
  await popup.locator('.request .btn-secondary').click();
  check((await answerOf(siteA, refuseSign)).code === 4001, 'a refused signature did not give 4001');
  await closedIn(popup, 10_000);
  log('typed data, and a refusal');

  // 7. A frame of another origin inside a connected page gets no wallet, and its message to the
  // page is not the page's. A message that claims another origin changes nothing.
  await siteA.evaluate(() => {
    window.posts = [];
    window.frameSaid = [];
    window.addEventListener('message', (e) => e.data?.frame && window.frameSaid.push(e.data.frame));
    const raw = JSON.stringify({ tag: 'ender:eip1193', token: 'extension', id: 'frame-1', method: 'eth_requestAccounts', params: [] });
    const frame = document.createElement('iframe');
    frame.sandbox = 'allow-scripts';
    frame.srcdoc = `<script>parent.postMessage({ frame: typeof window.ethereum }, '*'); parent.postMessage({ ender: 'request', raw: ${JSON.stringify(raw)} }, '*');<\/script>`;
    document.body.append(frame);
  });
  await siteA.waitForFunction(() => window.frameSaid.length > 0, { timeout: 10_000, polling: 100 });
  check((await siteA.evaluate(() => window.frameSaid[0])) === 'undefined', 'a frame of another origin has window.ethereum');
  await new Promise((done) => setTimeout(done, 2_000));
  check(!(await siteA.evaluate(() => window.posts.some((p) => p.args?.[0] === 'frame-1'))), "the frame's request was answered");
  check(requestWindows().length === 0, "the frame's request asked the user");
  await siteB.evaluate(() => {
    window.claimed = new Promise((done) => window.addEventListener('message', (e) => e.data?.ender === 'answer' && e.data.args?.[0] === 'claim-1' && done(e.data.args[1])));
    const raw = JSON.stringify({ tag: 'ender:eip1193', token: 'extension', id: 'claim-1', method: 'eth_accounts', params: [], origin: 'https://site-a.test', url: 'https://site-a.test/' });
    window.postMessage({ ender: 'request', raw, origin: 'https://site-a.test', url: 'https://site-a.test/' }, location.origin);
  });
  const claimed = await siteB.evaluate(() => Promise.race([window.claimed, new Promise((done) => setTimeout(() => done('no answer'), 10_000))]));
  check(JSON.stringify(claimed) === JSON.stringify([B]), `a page that claims another origin got ${JSON.stringify(claimed)}`);
  const bSaw = JSON.stringify([await eventsOf(siteB), await siteB.evaluate(() => window.posts)]).toLowerCase();
  check(!bSaw.includes(A), "the second site got the first site's address");

  // 11. A read goes to the site's network: after a switch to the local chain, its values.
  const switched = await callOn(siteA, 'wallet_switchEthereumChain', [{ chainId: '0x7a69' }]);
  check(switched.result === null, `the switch to the local chain gave ${JSON.stringify(switched)}`);
  await siteA.waitForFunction(() => window.events.some(([e, v]) => e === 'chain' && v === '0x7a69'), { timeout: 10_000, polling: 100 }).catch(() => check(false, 'the page did not get chainChanged'));
  check((await callOn(siteA, 'eth_chainId')).result === '0x7a69', 'eth_chainId is not the local chain after the switch');
  const block = (await callOn(siteA, 'eth_blockNumber')).result;
  check(block === (await rpc('eth_blockNumber')), `eth_blockNumber gave ${block}, not the local chain's`);
  check((await callOn(siteA, 'eth_getBalance', [OUTSIDE, 'latest'])).result === (await rpc('eth_getBalance', [OUTSIDE, 'latest'])), "eth_getBalance is not the local chain's");
  check((await callOn(siteB, 'eth_chainId')).result !== '0x7a69', "the first site's switch changed the second site's network");

  log('frames, a claimed origin, a read');

  // 14. The limit on the questions of one site, and a closed tab: its questions go.
  const many = [];
  for (let i = 0; i < 4; i++) many.push(await ask(siteA, 'personal_sign', [`Question ${i}`, A]));
  check((await answerOf(siteA, many[3], 5_000)).code === -32002, 'a fourth waiting question of one site was not refused');
  popup = await nextWindow();
  await popup.waitForSelector('[data-request="sign"]', { visible: true, timeout: 30_000 });
  check((await fromCore([], 300, helper)).states.siteRequests?.requests.length === 3, 'three questions of the site do not wait');
  const gone = closedIn(popup, 15_000);
  await siteA.close();
  check(await gone, 'the request window stayed after the tab of its questions closed');
  check(!(await fromCore([], 300, helper)).states.siteRequests?.requests.length, 'the questions of a closed tab still wait');
  // A page that goes to another site: its question goes, and the new site gets nothing of it.
  await ask(siteB, 'personal_sign', ['Before I leave', B]);
  popup = await nextWindow();
  await popup.waitForSelector('[data-request="sign"]', { visible: true, timeout: 30_000 });
  const leftSite = closedIn(popup, 15_000);
  await siteB.goto('https://site-d.test/');
  check(await leftSite, 'the request window stayed after its page went to another site');
  check(!(await fromCore([], 300, helper)).states.siteRequests?.requests.length, 'the question of a page that left still waits');
  // A closed request window says no to its question.
  await siteB.goto('https://site-b.test/');
  await prepare(siteB);
  const dismissed = await ask(siteB, 'personal_sign', ['Close the window', B]);
  popup = await nextWindow();
  await popup.waitForSelector('[data-request="sign"]', { visible: true, timeout: 30_000 });
  // The time to read it: a question that came just before its window closed is not refused.
  await new Promise((done) => setTimeout(done, 1_000));
  await popup.close();
  check((await answerOf(siteB, dismissed, 10_000)).code === 4001, 'a closed request window did not refuse its question');
  log('the limit, a closed tab, a page that left, a closed window');

  // 9. A disconnect in the wallet: the page gets an empty list.
  const siteA2 = await openSite('site-a.test');
  check(JSON.stringify((await callOn(siteA2, 'eth_accounts')).result) === JSON.stringify([A]), 'site-a.test does not have its address in a new tab');
  page = await browser.newPage();
  await page.setViewport({ width: 360, height: 720 });
  page.on('pageerror', (e) => errors.push(`page error: ${e.message}`));
  await page.goto(`${origin}/sidepanel.html`);
  await screen('home', 60_000);
  await view('Settings', 'settings');
  await click('Connected sites');
  await screen('sites');
  await page.waitForFunction(() => document.querySelectorAll('[data-screen="sites"] .row').length === 2, { timeout: 10_000 }).catch(() => {});
  const listed = await page.$$eval('[data-screen="sites"] .row', (rows) => rows.map((r) => r.textContent));
  check(listed.some((r) => r.includes('site-a.test') && r.includes(`${A.slice(0, 6)}…${A.slice(-4)}`)) && listed.some((r) => r.includes('site-b.test')), `the connected sites: ${listed.join(' | ')}`);
  // The icon of each site, in the list: the image that the core made from what the site's page named,
  // in an <img>. A page gets the image by the site's name, and never the URL that the site chose.
  await page.waitForFunction(() => document.querySelectorAll('[data-screen="sites"] [data-site-icon] img').length === 2, { timeout: 10_000 }).catch(() => {});
  const iconsShown = await page.$$eval('[data-screen="sites"] .row', (rows) => rows.map((r) => [r.querySelector('.row-title').textContent, r.querySelector('[data-site-icon] img')?.getAttribute('src') ?? null]));
  check(iconsShown.length === 2 && iconsShown.every(([host, src]) => src === siteIcon(host)), `the icons of the connected sites: ${JSON.stringify(iconsShown)}`);
  const sitesForPage = (await fromCore([['sites', 'icon', ['site-a.test']], ['sites', 'icon', ['site-c.test']]], 300));
  check(sitesForPage.answers[1]?.value === siteIcon('site-a.test'), `the core's icon of site-a.test: ${JSON.stringify(sitesForPage.answers[1])}`);
  check(sitesForPage.answers[2]?.value === null, `the core's icon of a site that never connected: ${JSON.stringify(sitesForPage.answers[2])}`);
  check((sitesForPage.states.sites?.sites ?? []).length >= 2 && sitesForPage.states.sites.sites.every((x) => x.iconUri === null), "a page got the URL of a site's icon");
  await shoot('site-sites');
  await page.$$eval('[data-screen="sites"] .row', (rows) => rows.find((r) => r.textContent.includes('site-a.test')).querySelector('button.link').click());
  await siteA2.waitForFunction(() => window.events.some(([e, v]) => e === 'accounts' && v.length === 0), { timeout: 10_000, polling: 100 }).catch(() => check(false, 'the page did not get an empty accountsChanged after the disconnect'));
  check(JSON.stringify((await callOn(siteA2, 'eth_accounts')).result) === '[]', 'eth_accounts is not empty after the disconnect');
  await back('settings');
  await view('Home', 'home');

  // 10, 13. A lock: a connected page gets an empty list. A connect while locked waits: the request
  // window has the lock screen, and the question comes after the unlock. After it the connected
  // site has the same address, and the site that connects again gets its address of before.
  await siteB.evaluate(() => (window.events = []));
  await lock();
  await siteB.waitForFunction(() => window.events.some(([e, v]) => e === 'accounts' && v.length === 0), { timeout: 10_000, polling: 100 }).catch(() => check(false, 'a connected page did not get an empty accountsChanged at the lock'));
  await closePanels();
  const lockedConnect = await ask(siteA2, 'eth_requestAccounts');
  popup = await nextWindow();
  await popup.waitForSelector('[data-screen="unlock"]', { visible: true, timeout: 30_000 });
  check(((await popup.$eval('[data-held]', (el) => el.textContent).catch(() => '')) ?? '').includes('site-a.test'), 'the lock screen of the request window does not name the site');
  await shoot('site-locked-window', popup);
  await popup.locator('input[type="password"]').fill(PASSWORD);
  await popup.locator('[data-screen="unlock"] button[type="submit"]:not([disabled])').click();
  await popup.waitForSelector('[data-request="connect"]', { visible: true, timeout: 180_000 });
  check(((await popup.$eval('.request', (el) => el.textContent)) ?? '').includes('Its address, as before'), 'the connect after the unlock does not say that the site had the address before');
  await popup.locator('.request .btn-primary').click();
  check(JSON.stringify((await answerOf(siteA2, lockedConnect)).result) === JSON.stringify([A]), 'the site that connected after the unlock did not get its address of before');
  check(JSON.stringify((await callOn(siteB, 'eth_accounts')).result) === JSON.stringify([B]), 'the connected site does not have its address after the unlock');
  await siteB.waitForFunction((b) => window.events.some(([e, v]) => e === 'accounts' && v[0] === b), { timeout: 10_000, polling: 100 }, B).catch(() => check(false, 'the connected page did not get its address again after the unlock'));
  log('a lock, a connect while locked, an unlock');
  await siteA2.close();
  await siteB.close();
  await helper.close();
  page = await browser.newPage();
  await page.setViewport({ width: 360, height: 720 });
  page.on('pageerror', (e) => errors.push(`page error: ${e.message}`));
  await page.goto(`${origin}/sidepanel.html`);
  await screen('home', 60_000);

  // A site's transactions (7b): the site's own address pays, the question shows what it sends and
  // what it would do, the network's answer comes back, and the activity has it. The check reads the
  // chain from anvil, not from the screen. Every question here shows in the side panel's page,
  // except one that shows in the request window.
  const short4 = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
  // Every state of the questions that a wallet page gets: a preview that goes from pending to done,
  // and no account's address in any of them.
  const recorder = await browser.newPage();
  await recorder.goto(`${origin}/gallery.html`);
  await recorder.evaluate(() => {
    window.seen = [];
    const port = chrome.runtime.connect({ name: 'ender-core' });
    port.onMessage.addListener((m) => m.type === 'state' && m.service === 'siteRequests' && window.seen.push(m.state));
  });
  helper = recorder;
  const questionsNow = async () => (await fromCore([], 300, recorder)).states.siteRequests?.requests ?? [];
  const siteT = await openSite('site-a.test');
  check(JSON.stringify((await callOn(siteT, 'eth_accounts')).result) === JSON.stringify([A]), 'site-a.test is not connected for its transactions');
  await callOn(siteT, 'wallet_switchEthereumChain', [{ chainId: '0x7a69' }]);
  await rpc('anvil_setBalance', [A, '0xde0b6b3a7640000']); // 1 ETH, to the site's address
  /** A question in the side panel's page, with its preview done. */
  const questionIn = async (kind) => {
    await page.bringToFront();
    await page.waitForSelector(`${sheet} [data-request="${kind}"]`, { visible: true, timeout: 60_000 });
    await page.waitForSelector(`${sheet} [data-preview="done"]`, { visible: true, timeout: 60_000 });
    return page.$eval(`${sheet} .request`, (el) => el.textContent);
  };
  const part = (name, on = page, within = sheet) => on.$eval(`${within} [data-part="${name}"]`, (el) => el.textContent.trim()).catch(() => null);

  // 1. The native currency to an address outside the wallet, in the side panel.
  const R = '0x00000000000000000000000000000000000b0b01';
  const startNonce = await nonceOf(A);
  const sendKey = await ask(siteT, 'eth_sendTransaction', [{ from: A, to: R, value: '0x2386f26fc10000' }]);
  const shownTx = await questionIn('transaction');
  check((await sheetOrigin(page, sheet)) === 'site-a.test', `the transaction shows the origin "${await sheetOrigin(page, sheet)}"`);
  check((await part('from')) === short4(A), `the transaction's payer is ${await part('from')}, not the site's address`);
  check(shownTx.includes('Your accounts and your private balance do not pay'), 'the transaction does not say that no account and no private balance pays');
  check((await part('to')) === short4(R), `the transaction's receiver is ${await part('to')}`);
  check((await part('value'))?.startsWith('0.01 ETH'), `the transaction's value is ${await part('value')}`);
  check(shownTx.includes('NetworkAnvil'), 'the transaction does not name its network');
  // The text rounds the most fee up; `data-fee` has it exact.
  const mostFee = units((await page.$eval(`${sheet} [data-part="fee"] [data-fee]`, (el) => el.dataset.fee).catch(() => null)) ?? '0', 18);
  check(mostFee > 0n && /^≤ .+ ETH$/.test((await part('fee')) ?? ''), `the most fee is ${await part('fee')}`);
  check(shownTx.includes(`Send 0.01 ETH to ${getAddress(R).slice(0, 6)}`) && shownTx.includes('Lose 0.01 ETH'), `the preview does not show the send and what the address loses: ${shownTx}`);
  const seenTx = await recorder.evaluate(() => window.seen.flatMap((s) => s.requests).filter((r) => r.kind === 'transaction').map((r) => r.preview.status));
  check(seenTx[0] === 'pending' && seenTx.includes('done'), `the preview did not go from pending to done: ${seenTx}`);
  await shoot('site-transaction-panel');
  await click('Send', 'button', sheet);
  await sheetGone();
  const sentTx = await answerOf(siteT, sendKey);
  check(/^0x[0-9a-f]{64}$/.test(sentTx.result ?? ''), `the site got ${JSON.stringify(sentTx)}, not a hash`);
  const receipt = await receiptOf(sentTx.result);
  check(receipt.from.toLowerCase() === A && receipt.status === '0x1', `the transaction on the chain is from ${receipt.from}, with the status ${receipt.status}`);
  check((await balanceOf(R)) === 10n ** 16n, `the receiver has ${await balanceOf(R)} on the chain, not 0.01 ETH`);
  check(BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice) <= mostFee, 'the chain took more fee than the most that the question showed');
  check((await nonceOf(A)) === startNonce + 1, "the site's address sent more than one transaction");
  log("a site's transaction, sent from its own address");

  // 2. A refusal: 4001, and nothing is sent.
  const refuseKey = await ask(siteT, 'eth_sendTransaction', [{ from: A, to: R, value: '0x1' }]);
  await questionIn('transaction');
  await click('Reject', 'button', sheet);
  await sheetGone();
  check((await answerOf(siteT, refuseKey)).code === 4001, 'a refused transaction did not give 4001');
  await new Promise((done) => setTimeout(done, 1_000));
  check((await nonceOf(A)) === startNonce + 1, 'a refused transaction changed the nonce of the address');

  // 4, 5. Another `from`, another network, and a site that is not connected: refused, with no question.
  const siteC = await openSite('site-c.test');
  const quick = Date.now();
  const otherFrom = await callOn(siteT, 'eth_sendTransaction', [{ from: ANVIL_ADDRESS, to: R, value: '0x1' }], 5_000);
  const otherChain = await callOn(siteT, 'eth_sendTransaction', [{ from: A, to: R, value: '0x1', chainId: '0x1' }], 5_000);
  const otherCalls = await callOn(siteT, 'wallet_sendCalls', [{ version: '2.0.0', chainId: '0x1', from: A, atomicRequired: true, calls: [{ to: R, value: '0x1' }] }], 5_000);
  const strangerTx = await callOn(siteC, 'eth_sendTransaction', [{ to: R, value: '0x1' }], 5_000);
  const strangerCalls = await callOn(siteC, 'wallet_sendCalls', [{ version: '2.0.0', chainId: '0x7a69', atomicRequired: true, calls: [{ to: R, value: '0x1' }] }], 5_000);
  check(otherFrom.code === -32602 && otherChain.code === -32602 && otherCalls.code === 5710, `another from or another network gave ${JSON.stringify([otherFrom, otherChain, otherCalls])}`);
  check(strangerTx.code === 4100 && strangerCalls.code === 4100, `a site that is not connected got ${JSON.stringify([strangerTx, strangerCalls])}`);
  check(Date.now() - quick < 10_000 && !(await questionsNow()).length && requestWindows().length === 0, 'a refused transaction made a question wait');
  await siteC.close();

  // 3. Calls of contracts: a token's transfer shows what the address loses; an unlimited approve
  // shows its danger, and takes a second step. The approve shows in the request window.
  const APPROVER = (await receiptOf(await rpc('eth_sendTransaction', [{ from: deployer, data: APPROVER_CODE }]))).contractAddress.toLowerCase();
  await receiptOf(await rpc('eth_sendTransaction', [{ from: deployer, to: TST, data: `0xa9059cbb${word(A)}${word((5_000_000n).toString(16))}` }]));
  const tstBefore = await tokenOf(TST, OUTSIDE);
  const transferKey = await ask(siteT, 'eth_sendTransaction', [{ from: A, to: TST, data: `0xa9059cbb${word(OUTSIDE)}${word((1_000_000n).toString(16))}` }]);
  const shownTransfer = await questionIn('transaction');
  check(shownTransfer.includes('Lose 1 TST'), `the transfer does not show what the address loses: ${shownTransfer}`);
  check(!(await page.$(`${sheet} [data-warning="danger"]`)), 'a token transfer shows a danger warning');
  await click('Send', 'button', sheet);
  await sheetGone();
  await receiptOf((await answerOf(siteT, transferKey)).result);
  check((await tokenOf(TST, OUTSIDE)) === tstBefore + 1_000_000n && (await tokenOf(TST, A)) === 4_000_000n, 'the transfer did not move 1 TST from the site address');
  await closePanels();
  const approveKey = await ask(siteT, 'eth_sendTransaction', [{ from: A, to: APPROVER, data: `0x095ea7b3${word(OUTSIDE)}${'f'.repeat(64)}` }]);
  popup = await nextWindow();
  await popup.waitForSelector('[data-request="transaction"] [data-preview="done"]', { visible: true, timeout: 60_000 });
  const danger = await popup.$eval('[data-warning="danger"]', (el) => el.textContent).catch(() => '');
  check(danger.startsWith('Unlimited') && danger.includes(short4(getAddress(OUTSIDE))), `the unlimited approve has no danger warning: "${danger}"`);
  check(!!(await popup.$('.request .btn-primary[disabled]')), 'the approve with a danger warning takes a yes in one click');
  await shoot('site-transaction-danger-window', popup);
  const approveClosed = closedIn(popup, 30_000);
  await popup.locator('.request .check input').click();
  await popup.locator('.request .btn-primary:not([disabled])').click();
  const approved = await answerOf(siteT, approveKey);
  check((await receiptOf(approved.result)).status === '0x1', `the approve after the second step gave ${JSON.stringify(approved)}`);
  check(await approveClosed, 'the request window did not close after the network took the transaction');
  page = await browser.newPage();
  await page.setViewport({ width: 360, height: 720 });
  page.on('pageerror', (e) => errors.push(`page error: ${e.message}`));
  await page.goto(`${origin}/sidepanel.html`);
  await screen('home', 60_000);
  log('a transfer and an unlimited approve of a site');

  // 6. A batch of two calls: one transaction through the address's EIP-7702 account. The address
  // gets the account's code with it. The wallet's own payment runs at the same time: a block that
  // waits takes both (the wallet's rule of one at a time is for its own forms; a site's transaction
  // has its own address and nonces).
  const R2 = '0x00000000000000000000000000000000000b0b02';
  const caps = await callOn(siteT, 'wallet_getCapabilities', [A, ['0x7a69', '0xaa36a7']]);
  check(JSON.stringify(caps.result) === JSON.stringify({ '0x7a69': { atomic: { status: 'unsupported' } }, '0xaa36a7': { atomic: { status: 'ready' } } }), `wallet_getCapabilities gave ${JSON.stringify(caps)}`);
  const batchNonce = await nonceOf(A);
  const batch = { version: '2.0.0', chainId: '0x7a69', from: A, atomicRequired: true, calls: [{ to: R2, value: '0x5' }, { to: TST, data: `0xa9059cbb${word(OUTSIDE)}${word('1')}` }] };
  const batchKey = await ask(siteT, 'wallet_sendCalls', [batch]);
  const shownBatch = await questionIn('calls');
  check((await page.$$(`${sheet} [data-call]`)).length === 2 && shownBatch.includes(short4(R2)) && shownBatch.includes(short4(TST)), `the batch does not show both calls: ${shownBatch}`);
  check(!!(await part('delegates'))?.includes('Simple7702Account'), "the first batch does not say that the address gets the account's code");
  await shoot('site-calls-panel');
  // The earlier "Max" left Account 1 with almost nothing.
  await rpc('anvil_setBalance', [ANVIL_ADDRESS, '0xde0b6b3a7640000']);
  const ownPreview = (await fromCore([['send', 'preview', [{ from: { network: 'custom-31337', at: 0 }, to: { network: 'custom-31337', at: getAddress(OUTSIDE) }, token: null, amount: '0.001' }]]])).answers[1];
  const ownReview = ownPreview?.value;
  check(!!ownReview?.id, `the wallet's own payment has no review: ${JSON.stringify(ownPreview)}`);
  // From here, a block waits for `evm_mine`: both transactions wait in anvil's pool.
  await rpc('evm_setAutomine', [false]);
  check(!(await fromCore([['send', 'confirm', [ownReview.id]]])).answers[1]?.error, "the wallet's own payment did not start");
  await page.bringToFront();
  await click('Send', 'button', sheet);
  await sheetGone();
  const batchId = (await answerOf(siteT, batchKey)).result?.id;
  check(typeof batchId === 'string', 'wallet_sendCalls gave no ID');
  const waiting = await callOn(siteT, 'wallet_getCallsStatus', [batchId]);
  check(waiting.result?.status === 100 && !waiting.result.receipts, `before its block, wallet_getCallsStatus gave ${JSON.stringify(waiting)}`);
  await rpc('evm_mine');
  await rpc('evm_setAutomine', [true]);
  const status = await callOn(siteT, 'wallet_getCallsStatus', [batchId]);
  const batchHash = status.result?.receipts?.[0]?.transactionHash;
  check(status.result?.status === 200 && status.result.atomic === true && !!batchHash, `after its block, wallet_getCallsStatus gave ${JSON.stringify(status)}`);
  const batchReceipt = await receiptOf(batchHash);
  const batchTx = await rpc('eth_getTransactionByHash', [batchHash]);
  check(batchTx.type === '0x4' && batchTx.from.toLowerCase() === A && batchTx.to.toLowerCase() === A && batchReceipt.status === '0x1', `the batch on the chain: ${JSON.stringify({ type: batchTx.type, from: batchTx.from, to: batchTx.to, status: batchReceipt.status })}`);
  check((await balanceOf(R2)) === 5n && (await tokenOf(TST, A)) === 3_999_999n, 'one transaction did not make both calls');
  check((await nonceOf(A)) === batchNonce + 2, 'the batch did not take two nonces (its own and its authorization)');
  check((await rpc('eth_getCode', [A, 'latest'])) === `0xef0100${SIMPLE_7702_ACCOUNT.slice(2).toLowerCase()}`, "the site's address does not have the account's code");
  const ownPayment = (await rpc('eth_getBlockByNumber', ['latest', false])).transactions.map((h) => h.toLowerCase());
  check(ownPayment.length === 2 && ownPayment.includes(batchHash.toLowerCase()), `the wallet's payment and the site's batch are not in one block: ${ownPayment}`);
  await fromCore([['transfer', 'clear']]);
  // A second batch: the address has the code already, and the question does not say it again.
  const againKey = await ask(siteT, 'wallet_sendCalls', [{ ...batch, calls: [{ to: R2, value: '0x1' }] }]);
  await questionIn('calls');
  check(!(await page.$(`${sheet} [data-part="delegates"]`)), "a second batch says again that the address gets the account's code");
  await click('Reject', 'button', sheet);
  await sheetGone();
  check((await answerOf(siteT, againKey)).code === 4001, 'a refused batch did not give 4001');
  log("a batch through the site address's account, with the wallet's own payment in the same block");

  // 7, 8. The limit: five transactions at once, each priced before its question: three wait, and the
  // others are refused at once. Their tab closes: the questions go, and nothing is sent.
  const limitNonce = await nonceOf(A);
  const siteL = await openSite('site-a.test');
  const five = await siteL.evaluate((A, R) => [0, 1, 2, 3, 4].map((i) => window.ask('eth_sendTransaction', [{ from: A, to: R, value: `0x${(i + 1).toString(16)}` }])), A, R);
  const refusedNow = await Promise.all(five.map((k) => answerOf(siteL, k, 5_000)));
  check(refusedNow.filter((a) => a.code === -32002).length === 2 && refusedNow.filter((a) => a.timeout).length === 3, `five transactions at once gave ${JSON.stringify(refusedNow)}`);
  await page.bringToFront();
  await page.waitForSelector(`${sheet} [data-request="transaction"]`, { visible: true, timeout: 60_000 });
  check((await questionsNow()).length === 3, `${(await questionsNow()).length} questions wait, not 3`);
  await siteL.close();
  await sheetGone();
  check(!(await questionsNow()).length, 'the questions of a closed tab still wait');
  await new Promise((done) => setTimeout(done, 1_000));
  check((await nonceOf(A)) === limitNonce, 'a transaction of a closed tab was sent');
  log('the limit, and a closed tab');

  // 10. A site's address with no funds. A batch is refused before its question (the SDK checks the
  // balance). Anvil prices a transaction that the address cannot pay (a real node's estimate
  // refuses it): its question shows, and after the yes the network refuses it, which the question
  // shows with the way to add funds.
  const siteN = await openSite('site-b.test');
  await callOn(siteN, 'wallet_switchEthereumChain', [{ chainId: '0x7a69' }]);
  check((await balanceOf(B)) === 0n, "the second site's address has funds");
  const poorCalls = await callOn(siteN, 'wallet_sendCalls', [{ version: '2.0.0', chainId: '0x7a69', from: B, atomicRequired: true, calls: [{ to: R2, value: '0x1' }] }], 10_000);
  check(poorCalls.code === -32603 && /not enough ETH/.test(poorCalls.message) && !(await questionsNow()).length, `a batch with no funds gave ${JSON.stringify(poorCalls)}`);
  const poorKey = await ask(siteN, 'eth_sendTransaction', [{ from: B, to: R2, value: '0x1' }]);
  await questionIn('transaction');
  // A simulation can say that it would fail: then the yes takes the box too.
  if (await page.$(`${sheet} .request .check`)) await page.locator(`${sheet} .request .check input`).click();
  await click('Send', 'button', sheet);
  await page.waitForSelector(`${sheet} [data-part="refused"]`, { visible: true, timeout: 30_000 });
  const refusedText = await page.$eval(`${sheet} .request`, (el) => el.textContent);
  check(/insufficient funds/i.test(refusedText) && refusedText.includes('open Send, pay from one of your accounts') && refusedText.includes(B), `the refusal of a transaction with no funds says: ${refusedText}`);
  await shoot('site-transaction-no-funds');
  const poor = await answerOf(siteN, poorKey);
  check(typeof poor.code === 'number' && poor.code !== 4001 && /insufficient funds/i.test(poor.message), `the site with no funds got ${JSON.stringify(poor)}`);
  // The core keeps the refusal: a page that opens later shows it, until the user closes it.
  await page.reload();
  await page.waitForSelector(`${sheet} [data-part="refused"]`, { visible: true, timeout: 30_000 });
  await click('Close', 'button', sheet);
  await sheetGone();
  check((await nonceOf(B)) === 0, 'the address with no funds sent a transaction');
  await siteN.close();
  log('an address with no funds');

  // 9. The activity has the site's transactions, with the site's name and their state, also after a
  // lock and an unlock. A locked wallet refuses a site's transaction with no question. The Send form
  // offers no contract and no receiver of a site's transaction.
  const activityRows = async () => {
    await view('Home', 'home');
    await click('Activity', 'label');
    await page.waitForSelector('[data-list="activity"]', { visible: true });
    await page.waitForFunction(() => [...document.querySelectorAll('[data-list="activity"] .row')].filter((r) => r.textContent.includes('site-a.test')).length >= 4, { timeout: 30_000 }).catch(() => {});
    return page.$$eval('[data-list="activity"] .row', (rows) => rows.map((r) => r.textContent).filter((t) => t.includes('site-a.test')));
  };
  const siteRowsBefore = await activityRows();
  check(siteRowsBefore.length === 4 && siteRowsBefore[0].includes('Calls for a site') && siteRowsBefore.slice(1).every((r) => r.includes('For a site')), `the activity has the site's transactions as ${JSON.stringify(siteRowsBefore)}`);
  await shoot('site-activity');
  await page.$$eval('[data-list="activity"] .row', (rows) => rows.find((r) => r.textContent.includes('site-a.test') && r.textContent.includes('Calls')).click());
  await page.waitForSelector(`${sheet} [data-sheet="activity"]`, { visible: true });
  const details = await page.$eval(sheet, (el) => el.textContent);
  check(details.includes('Sent for a site') && details.includes('Sitesite-a.test') && details.includes('ToIts calls, through the address itself') && (await page.$eval(`${sheet} [data-sheet="activity"]`, (el) => el.dataset.status)) === 'confirmed' && !details.includes('Status') && details.includes(short4(batchHash)), `the details of the batch: ${details}`);
  await shoot('site-activity-sheet');
  await page.keyboard.press('Escape');
  await sheetGone();
  await lock();
  const lockedTx = await callOn(siteT, 'eth_sendTransaction', [{ to: R, value: '0x1' }], 10_000);
  check(lockedTx.code === 4100 && requestWindows().length === 0, `a locked wallet gave a site's transaction ${JSON.stringify(lockedTx)}`);
  await unlock(PASSWORD);
  await screen('home', 180_000);
  const siteRowsAfter = await activityRows();
  check(siteRowsAfter.length === 4 && siteRowsAfter.every((r) => r.includes('site-a.test')), `after the unlock, the activity has the site's transactions as ${JSON.stringify(siteRowsAfter)}`);
  await view('Home', 'home');
  await click('Send', 'button', '.acts');
  await screen('send');
  await new Promise((done) => setTimeout(done, 500));
  // The recent receivers: the wallet's own payments only (OUTSIDE), never a site's contract or receiver.
  const recent = (await text('[data-screen="send"] section[aria-label="Recent"]')) ?? '';
  check(recent.toLowerCase().includes(short4(OUTSIDE)), `the Send form does not offer the receiver of the wallet's own payments: ${recent}`);
  for (const no of [R, R2, APPROVER, TST, A]) check(!recent.toLowerCase().includes(short4(no.toLowerCase())), `the Send form offers ${no}, of a site's transaction`);
  await back('home');
  log("the site's transactions in the activity, after a lock too");

  // 11. Nothing of an account: no question that a wallet page got, and no answer that the site got,
  // has an account's address.
  const everything = JSON.stringify([await recorder.evaluate(() => window.seen), await siteT.evaluate(() => Promise.all(Object.values(window.answers))), await siteT.evaluate(() => window.posts)]).toLowerCase();
  for (const account of accountAddresses) check(!everything.includes(account.slice(2)), `a question or an answer of a site has the account ${account}`);
  await siteT.close();
  await recorder.close();
  log("a site's transactions");

  // The NFTs (step 8b), on the local chain: the SDK's test contracts, which anvil's last test account
  // deploys and mints, with each metadata as a `data:application/json` URI and each image as a
  // `data:image/svg+xml` URI: no server, no real site. From here to the end of this part, every
  // request of the side panel's page is recorded: none may go to a server.
  const nftRequests = [];
  const onNftRequest = (r) => nftRequests.push(r.url());
  page.on('request', onNftRequest);
  const nftDialogs = [];
  const onNftDialog = (d) => (nftDialogs.push(d.message()), void d.dismiss());
  page.on('dialog', onNftDialog);
  for (const p of await browser.pages()) if (p !== page) p.on('dialog', onNftDialog);
  const NFT_ABI = new Interface([
    'function mint(address to, uint256 id, string u)',
    'function mint(address to, uint256 id, uint256 v)',
    'function ownerOf(uint256 id) view returns (address)',
    'function balanceOf(address a, uint256 id) view returns (uint256)',
  ]);
  const deployNft = (code, arg) => deploy(code + AbiCoder.defaultAbiCoder().encode(['string'], [arg]).slice(2));
  const fromDeployer = async (to, data) => receiptOf(await rpc('eth_sendTransaction', [{ from: deployer, to, data, gas: '0x1c9c380' }]));
  const svg = (mark, inside = '') =>
    `data:image/svg+xml;base64,${Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${inside}<rect width="64" height="64" fill="#2f6f73"/><text x="32" y="40" font-family="sans-serif" font-size="18" text-anchor="middle" fill="#fff">${mark}</text></svg>`).toString('base64')}`;
  const meta = (o) => `data:application/json;base64,${Buffer.from(JSON.stringify(o)).toString('base64')}`;
  const mint721 = (c, id, to, m) => fromDeployer(c, NFT_ABI.encodeFunctionData('mint(address,uint256,string)', [to, id, meta(m)]));
  const ownerOf = async (c, id) => NFT_ABI.decodeFunctionResult('ownerOf', await rpc('eth_call', [{ to: c, data: NFT_ABI.encodeFunctionData('ownerOf', [id]) }, 'latest']))[0].toLowerCase();
  const held1155 = async (c, who, id) => NFT_ABI.decodeFunctionResult('balanceOf', await rpc('eth_call', [{ to: c, data: NFT_ABI.encodeFunctionData('balanceOf', [who, id]) }, 'latest']))[0];
  await rpc('anvil_setBalance', [ANVIL_ADDRESS, '0x29a2241af62c0000']); // 3 ETH
  // A second account of the wallet, with no ETH on the local chain: anvil gives its test accounts funds.
  const empty = (await fromCore([['accounts', 'create', ['No ETH']]])).answers[1]?.value?.address?.toLowerCase();
  check(!!empty, 'the second account for the NFTs was not made');
  await rpc('anvil_setBalance', [empty, '0x0']);
  const ART = await deployNft(NFT721_CODE, 'Harbor Art');
  const TICKETS = await deployNft(NFT1155_CODE, meta({ name: 'Harbor Ticket', image: svg('5') }));
  const TILES = await deployNft(NFT721_CODE, 'Tiles');
  // A script and a request inside an SVG: an <img> runs neither.
  const TRAP_SVG = svg('S', '<script>alert("svg");fetch("https://img.nft-a.test/svg")</script><image href="https://img.nft-a.test/2.png" width="8" height="8"/>');
  const HTML_NAME = '<img src=x onerror=alert(1)>';
  await mint721(ART, 1n, ANVIL_ADDRESS, { name: 'Harbor #1', image: svg('H1') });
  await mint721(ART, 2n, ANVIL_ADDRESS, { name: 'Far image', image: 'https://img.nft-a.test/1.png' });
  await mint721(ART, 3n, ANVIL_ADDRESS, { name: HTML_NAME, image: TRAP_SVG });
  await mint721(ART, 4n, OUTSIDE, { name: 'Not ours', image: svg('4') });
  await mint721(ART, 5n, empty, { name: 'No fee', image: svg('5') });
  await fromDeployer(TICKETS, NFT_ABI.encodeFunctionData('mint(address,uint256,uint256)', [ANVIL_ADDRESS, 7n, 5n]));
  for (let i = 1n; i <= 20n; i++) await mint721(TILES, i, ANVIL_ADDRESS, { name: `Tile ${i}`, image: svg(`T${i}`) });
  const ART_SHORT = short4(ART);
  log('the test NFTs are on the local chain');

  const nftState = async () => (await fromCore([], 300)).states.nfts;
  const nftKeysNow = async () => ((await nftState())?.nfts ?? []).filter((x) => x.chainId === 31337).map((x) => `${x.contract}:${x.tokenId}:${x.owner}:${x.balance}`).sort();
  /** The NFT's form on Anvil: what the wallet read, or the refusal on the screen. */
  const nftForm = async (contract, tokenId) => {
    if (!(await onScreen('add-nft'))) {
      await view('Home', 'home');
      await click('NFTs', 'label');
      // Below a long list: in the middle of the screen first, as it can be behind the dock.
      await page.waitForSelector('[data-list="nfts"]', { visible: true });
      await page.$$eval('button.row', (rows) => rows.find((r) => r.textContent.startsWith('Add an NFT') && r.checkVisibility())?.scrollIntoView({ block: 'center' }));
      await click('Add an NFT', 'button.row');
      await screen('add-nft');
      await page.locator('[data-pick="network"]').click();
      await page.waitForSelector(`${sheet} [data-sheet="network-list"]`, { visible: true });
      await click('Anvil', 'button', sheet);
      await sheetGone();
    }
    await page.locator('[data-screen="add-nft"] input[name="contract"]').fill(contract);
    await page.locator('[data-screen="add-nft"] input[name="tokenId"]').fill(tokenId);
    await click('Read the NFT');
    const end = await new Promise((done) => {
      page.waitForSelector('[data-screen="add-nft"] [data-problem]', { visible: true, timeout: 60_000 }).then(() => done('refused'), () => {});
      page.waitForSelector('[data-added]', { visible: true, timeout: 60_000 }).then(() => done('read'), () => {});
      setTimeout(() => done('timeout'), 61_000);
    });
    if (end === 'timeout') throw new Error(`the NFT's form gave no answer in 60 s for ${contract} ${tokenId}`);
    return end === 'refused' ? { refusal: await text('[data-screen="add-nft"] [data-problem]') } : { read: await text('[data-added]') };
  };
  /** Home's NFTs, with the picture of each: an `<img>` and its `src`, or the placeholder. */
  const nftRows = async () => {
    await view('Home', 'home');
    await click('NFTs', 'label');
    await page.waitForSelector('[data-list="nfts"]', { visible: true });
    return page.$$eval('[data-list="nfts"] .row', (rows) => rows.map((r) => ({ text: r.textContent, src: r.querySelector('img')?.getAttribute('src') ?? null, picture: r.querySelector('[data-picture]')?.getAttribute('data-picture') })));
  };
  const rowOf = async (name) => (await nftRows()).find((r) => r.text.startsWith(name));
  /** Opens the sheet of home's NFT `name`, in the middle of the screen first: a long list has rows behind the dock. */
  const nftSheet = async (name) => {
    await nftRows();
    await page.$$eval('[data-list="nfts"] button.row', (rows, name) => rows.find((r) => r.textContent.startsWith(name))?.scrollIntoView({ block: 'center' }), name);
    await click(name, 'button.row', '[data-list="nfts"]');
    await page.waitForSelector(`${sheet} [data-sheet="nft"]`, { visible: true });
  };
  /** Waits until home's row of `name` passes `ok`, for `ms` at most. */
  const rowUntil = async (name, ok, ms = 30_000) => {
    const until = Date.now() + ms;
    let row = await rowOf(name);
    while (!ok(row) && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 500));
      row = await rowOf(name);
    }
    return row;
  };

  // 2. The refusals: each one shows its reason, and the list does not change.
  const listBefore = await nftKeysNow();
  await view('Home', 'home');
  await click('NFTs', 'label');
  await page.waitForSelector('[data-list="nfts"]', { visible: true });
  await shoot('nft-list-before');
  for (const [contract, tokenId, said] of [
    [OUTSIDE, '1', 'That address is not an ERC-721 or ERC-1155 contract on Anvil.'],
    [TST, '1', 'That address is not an ERC-721 or ERC-1155 contract on Anvil.'],
    [ART, '4', "None of the wallet's addresses holds that NFT."],
    [ART, '1e3', 'The token ID must be a whole number.'],
  ]) {
    const { refusal } = await nftForm(contract, tokenId);
    check(refusal === said, `the NFT's form with ${contract} ${tokenId} says "${refusal}", not "${said}"`);
    if (tokenId === '4') await shoot('add-nft-refused');
  }
  check(JSON.stringify(await nftKeysNow()) === JSON.stringify(listBefore), `a refused NFT changed the list: ${await nftKeysNow()}`);
  // 1. The form adds an ERC-721 of Account 1: what it read, then the list and the sheet.
  const artRead = (await nftForm(ART, '1')).read ?? '';
  // The name and the collection are the title and the line under it: no rows repeat them.
  check(artRead.startsWith('Harbor #1Harbor Art') && !artRead.includes('NameHarbor') && !artRead.includes('CollectionHarbor'), `what the wallet read of the NFT repeats or misses its name: ${artRead}`);
  for (const part of ['NetworkAnvil', 'Held byAccount 1', 'StandardERC-721', 'Token ID1', ART, 'The wallet does not know this NFT']) check(artRead.includes(part), `what the wallet read of the NFT does not have "${part}": ${artRead}`);
  await shoot('add-nft-read');
  await click('Done');
  await screen('home');
  const art1 = await rowUntil('Harbor #1', (r) => !!r?.src);
  check(!!art1?.text.includes('Harbor Art · Account 1') && !!art1.src?.startsWith('data:image/'), `home's row of the added NFT: ${JSON.stringify(art1)}`);
  await nftSheet('Harbor #1');
  const artSheet = (await text(`${sheet} [data-sheet="nft"]`)) ?? '';
  check(artSheet.includes(`Contract${ART}`) && artSheet.includes('Token ID1') && artSheet.includes(`Held byAccount 1 · ${SHORT}`) && artSheet.includes('NetworkAnvil'), `the sheet of the added NFT: ${artSheet}`);
  await shoot('nft-sheet');
  await page.keyboard.press('Escape');
  await sheetGone();
  // 3. An ERC-1155 of which Account 1 holds 5.
  await nftForm(TICKETS, '7');
  await click('Done');
  await screen('home');
  const ticket = await rowUntil('Harbor Ticket', (r) => !!r?.src);
  check(!!ticket?.text.includes('×5'), `home's row of the ERC-1155: ${ticket?.text}`);
  await nftSheet('Harbor Ticket');
  check(((await text(`${sheet} [data-sheet="nft"]`)) ?? '').includes('How many5') && ((await text(`${sheet} [data-sheet="nft"]`)) ?? '').includes('StandardERC-1155'), `the sheet of the ERC-1155: ${await text(`${sheet} [data-sheet="nft"]`)}`);
  await page.keyboard.press('Escape');
  await sheetGone();
  // The rest come in through the same action that the form calls: the image of another host, the name with markup, the NFT of the account with no ETH, and the 20 tiles.
  const adds = [[ART, '2'], [ART, '3'], [ART, '5'], ...Array.from({ length: 20 }, (_, i) => [TILES, String(i + 1)])];
  const added = await fromCore(adds.map(([c, id]) => ['nfts', 'add', [31337, c, id]]));
  check(Object.values(added.answers).every((a) => !a.error && a.value?.length === 1 && a.value[0].image === true), `the adds of the other NFTs: ${JSON.stringify(Object.values(added.answers).filter((a) => a.error))}`);
  // No state of the NFTs has a URL of an image: a page names the NFT.
  const pageNfts = JSON.stringify(await nftState());
  check(!pageNfts.includes('nft-a.test') && !pageNfts.includes('data:image') && !pageNfts.includes('ipfs'), 'the state of the NFTs that a page gets has an image URL');
  // 4, 5. The image of a made-up host is never asked by a page: its row has the placeholder. The name with markup is text, and the SVG's script runs no script.
  const rows20 = await nftRows();
  await page.waitForFunction(() => [...document.querySelectorAll('[data-list="nfts"] .row')].filter((r) => /^Tile \d+/.test(r.textContent) && r.querySelector('img')).length === 20, { timeout: 60_000 }).catch(() => check(false, 'the 20 tiles do not all have their picture'));
  check(rows20.filter((r) => /^Tile \d+/.test(r.text)).length === 20, 'home does not list the 20 tiles');
  const htmlRow = await rowUntil(HTML_NAME, (r) => !!r?.src);
  check(!!htmlRow && htmlRow.text.startsWith(HTML_NAME) && !!htmlRow.src?.startsWith('data:image/svg+xml'), `the row of the NFT whose name is markup: ${JSON.stringify(htmlRow)}`);
  check(!(await page.$('img[src="x"]')) && !(await page.$('[data-screen="home"] :is(object, iframe, embed)')), 'the name of an NFT became an element, or a page has an object, a frame or an embed');
  const farAnswer = (await fromCore([['nfts', 'image', [31337, ART, '2']]])).answers[1];
  check(farAnswer && !farAnswer.error && farAnswer.value === null, `the core gave an image for the made-up host: ${JSON.stringify(farAnswer).slice(0, 200)}`);
  const far = await rowOf('Far image');
  check(!!far && far.picture === 'none' && far.src === null, `the row of the NFT of the made-up host: ${JSON.stringify(far)}`);
  const srcs = await page.$$eval('[data-picture] img', (imgs) => imgs.map((i) => i.getAttribute('src')));
  check(srcs.length >= 22 && srcs.every((src) => src.startsWith('data:image/')), `an NFT's picture is not a data:image URL: ${srcs.filter((x) => !x.startsWith('data:image/')).join(' | ')}`);
  await page.$eval('[data-list="nfts"]', (el) => el.scrollIntoView({ block: 'start' }));
  await shoot('nft-list');
  // The size: one image for each call, and every state without images. The largest message of this page's port, for the 20 tiles.
  const sizes = await page.evaluate(
    (tiles) =>
      new Promise((done) => {
        const port = chrome.runtime.connect({ name: 'ender-core' });
        let largest = 0;
        let state = 0;
        let image = 0;
        let left = tiles.length;
        port.onMessage.addListener((m) => {
          const n = JSON.stringify(m).length;
          largest = Math.max(largest, n);
          if (m.type === 'state') state = Math.max(state, n);
          if (m.type === 'result') {
            image = Math.max(image, n);
            if (--left === 0) setTimeout(() => (port.disconnect(), done({ largest, state, image })), 300);
          }
        });
        tiles.forEach((id, i) => port.postMessage({ type: 'call', id: i + 1, service: 'nfts', action: 'image', args: [31337, ...id] }));
      }),
    Array.from({ length: 20 }, (_, i) => [TILES, String(i + 1)]),
  );
  log(`the largest message of a page with 20 NFTs with images: ${sizes.largest} characters (the largest state ${sizes.state}, the largest image ${sizes.image})`);
  check(sizes.image < 10_000 && sizes.state < 400_000, `the messages of the NFTs are too large: ${JSON.stringify(sizes)}`);

  // 6. The hide, from the sheet: the NFT leaves the list and stays away after a lock and an unlock,
  // also after a scan that reads its transfer again; the chain does not change. An add brings it back.
  await nftSheet('Harbor #1');
  await click('Hide it from the list', 'button', sheet);
  check(((await text(`${sheet} [data-part="hide"]`)) ?? '').includes('The NFT stays on the chain, at the same address.'), 'the hide does not say that the NFT stays on the chain');
  await shoot('nft-hide');
  await click('Hide it', 'button', `${sheet} [data-part="hide"]`);
  await sheetGone();
  const hiddenKey = (k) => k.startsWith(`${ART}:1:`);
  check(!(await nftKeysNow()).some(hiddenKey) && !(await rowOf('Harbor #1')), 'the hidden NFT is still in the list');
  // A new NFT that no one adds: the scan of the logs after the unlock finds it, and so has read the hidden one's transfer again.
  await mint721(ART, 6n, ANVIL_ADDRESS, { name: 'Found later', image: svg('6') });
  const keysBeforeLock = (await nftKeysNow()).filter((k) => !k.startsWith(`${ART}:6:`));
  await lock();
  const lockedNfts = await nftState();
  check(!lockedNfts?.nfts.length, 'the page has NFTs while the wallet is locked');
  await unlock(PASSWORD);
  await screen('home', 180_000);
  const nftFoundAt = Date.now();
  let nftScanned = false;
  while (Date.now() - nftFoundAt < 90_000 && !(nftScanned = (await nftKeysNow()).some((k) => k.startsWith(`${ART}:6:`)))) await new Promise((r) => setTimeout(r, 2_000));
  log(nftScanned ? `the scan of the logs found the new NFT ${((Date.now() - nftFoundAt) / 1000).toFixed(0)} s after the unlock: it read the hidden one's transfer again` : "NOT PROVED in this run: the NFTs' scan of the logs did not come in 90 s after the unlock (it waits for the scan of the real networks through Nox); the list is the wallet database's");
  check(!(await nftKeysNow()).some(hiddenKey), 'the hidden NFT came back after the lock');
  check((await ownerOf(ART, 1n)) === ANVIL_ADDRESS, 'the hide changed the owner on the chain');
  // 10. After the lock and the unlock, the same NFTs, and the images come again (the core forgot them at the lock).
  const keysAfter = (await nftKeysNow()).filter((k) => !k.startsWith(`${ART}:6:`));
  check(JSON.stringify(keysAfter) === JSON.stringify(keysBeforeLock), `the NFTs after the lock: ${keysAfter.length}, before: ${keysBeforeLock.length}`);
  const ticketAgain = await rowUntil('Harbor Ticket', (r) => !!r?.src?.startsWith('data:image/'), 60_000);
  check(!!ticketAgain?.src?.startsWith('data:image/'), `the image of the ERC-1155 did not come again after the unlock: ${JSON.stringify(ticketAgain)}`);
  await shoot('nft-list-unlocked');
  const back1 = (await nftForm(ART, '1')).read ?? '';
  check(back1.includes('Harbor #1') && (await nftKeysNow()).some(hiddenKey), 'an add does not bring the hidden NFT back');
  await click('Done');
  await screen('home');
  log('the NFTs: the form, the list, the pictures, the hide');

  // 9. The send's refusals, each with a reason and no transaction.
  const openSend = async (name) => {
    await nftSheet(name);
    await click('Send', 'button', sheet);
    await screen('send-nft');
  };
  const nftTo = '[data-screen="send-nft"] input[aria-label="To"]';
  const nftReview = `${sheet} [data-sheet="review-nft"]`;
  /** Review: the text of the review, or the refusal under the form. */
  const reviewNft = async () => {
    await click('Review');
    const end = await new Promise((done) => {
      page.waitForSelector(nftReview, { visible: true, timeout: 60_000 }).then(() => done('review'), () => {});
      page.waitForSelector('[data-screen="send-nft"] [data-problem]', { visible: true, timeout: 60_000 }).then(() => done('refused'), () => {});
      setTimeout(() => done('timeout'), 61_000);
    });
    if (end === 'timeout') throw new Error('the review of an NFT gave no answer in 60 s');
    return end === 'review' ? { review: await text(nftReview) } : { refusal: await text('[data-screen="send-nft"] [data-problem]') };
  };
  const noncesBefore = [await nonceOf(ANVIL_ADDRESS), await nonceOf(empty)];
  await openSend('Harbor #1');
  await page.type(nftTo, '0zk1qy8f3mpl0x7vd2c9h4ks6t5wajr8eun3zgq0y2x7lc5v9d4hm6tk8s3pqqqw0fj2ar7ne5zq4yx9lg6cv3dh8mt2ks5pw7fj0ar4ne9zq6yx3lg8cv5dh2mk4x9');
  await page.waitForFunction(() => document.querySelector('[data-screen="send-nft"] .send-hint.bad')?.textContent.includes('An NFT cannot go to a private address.'), { timeout: 10_000 }).catch(() => check(false, 'the form does not refuse a private receiver of an NFT'));
  check(!(await page.$('[data-screen="send-nft"] ~ .actions button[type="submit"]:not([disabled])')), 'the send of an NFT to a private address can go to its review');
  await shoot('send-nft-private');
  await page.locator('[data-screen="send-nft"] button[aria-label="Change the receiver"]').click();
  // The address of the payments' check, with one letter in the other case (`bad`).
  await page.type(nftTo, bad);
  const sumRefusal = await reviewNft();
  check(sumRefusal.refusal === 'Invalid address, or its checksum does not match.', `the send of an NFT to an address with a bad checksum: ${JSON.stringify(sumRefusal)}`);
  await back('home');
  await openSend('No fee');
  await page.type(nftTo, OUTSIDE);
  const feeRefusal = await reviewNft();
  check(feeRefusal.refusal === 'There is not enough ETH to pay the network fee.', `the send of an NFT from an address with no ETH: ${JSON.stringify(feeRefusal)}`);
  await shoot('send-nft-no-fee');
  await back('home');
  await openSend('Harbor Ticket');
  await page.type(nftTo, OUTSIDE);
  await page.locator('[data-screen="send-nft"] input[name="count"]').fill('6');
  await page.waitForFunction(() => document.querySelector('[data-screen="send-nft"] .field-note-bad')?.textContent === 'Account 1 holds 5.', { timeout: 10_000 }).catch(() => check(false, 'the form does not refuse more than the address holds'));
  check(!(await page.$('[data-screen="send-nft"] ~ .actions button[type="submit"]:not([disabled])')), 'the send of more than the address holds can go to its review');
  const coreOver = (await fromCore([['send', 'previewNft', [{ network: 'custom-31337', from: 0, to: OUTSIDE, contract: TICKETS, tokenId: '7', amount: '6' }]]])).answers[1];
  check(coreOver?.error === 'The address holds 5 of it.', `the core's refusal of more than the address holds: ${JSON.stringify(coreOver)}`);
  await back('home');
  check(JSON.stringify([await nonceOf(ANVIL_ADDRESS), await nonceOf(empty)]) === JSON.stringify(noncesBefore), 'a refused send of an NFT sent a transaction');

  // 7. The ERC-721 to an address outside the wallet: the review names the NFT, the account that pays, the receiver whole and the most fee.
  const ethBefore = await balanceOf(ANVIL_ADDRESS);
  await openSend('Harbor #1');
  await page.type(nftTo, OUTSIDE);
  await page.waitForSelector('[data-screen="send-nft"] .send-rest', { timeout: 10_000 });
  await shoot('send-nft');
  const artReview = (await reviewNft()).review ?? '';
  const nftFee = await feeIn();
  // The "From" line names the account that pays; one of an ERC-721 needs no "How many".
  check(!!nftFee && artReview.includes('Harbor #1') && artReview.includes(`To${getAddress(OUTSIDE)}`) && artReview.includes('FromAccount 1 · Anvil') && !artReview.includes('How many'), `the review of the NFT's send: ${artReview}`);
  await shoot('send-nft-review');
  await click('Send', 'button', sheet);
  await page.waitForSelector('[data-screen="nft-done"]', { timeout: 90_000 }).catch(async () => check(false, `the NFT's send did not end in a block: ${await text('.run')}`));
  await shoot('send-nft-done');
  const nftHash = (await fromCore([], 300)).states.send?.transactions?.find((t) => t.kind === 'nft')?.hash;
  await click('Done');
  await screen('home');
  check((await ownerOf(ART, 1n)) === OUTSIDE.toLowerCase(), 'the NFT is not the receiver\'s on the chain');
  const tookNft = nftHash ? await feeOf(nftHash) : null;
  check(tookNft !== null && tookNft <= units(nftFee ?? '0', 18) && ethBefore - (await balanceOf(ANVIL_ADDRESS)) === tookNft, `the NFT's send took ${tookNft} wei, more than the review's ${nftFee} ETH, or another amount`);
  // The SDK reads the list again after a confirmed send of an NFT.
  await page.waitForFunction(() => ![...document.querySelectorAll('[data-list="nfts"] .row')].some((r) => r.textContent.startsWith('Harbor #1')), { timeout: 120_000 }).catch(() => check(false, 'the list has the sent NFT 120 s after its confirmation'));
  check(!(await nftKeysNow()).some(hiddenKey), 'the state of the NFTs has the sent one');
  // 8. Two of the five of the ERC-1155.
  await openSend('Harbor Ticket');
  await page.type(nftTo, OUTSIDE);
  await page.locator('[data-screen="send-nft"] input[name="count"]').fill('2');
  const ticketReview = (await reviewNft()).review ?? '';
  check(ticketReview.includes('2 of 5'), `the review of 2 of the ERC-1155: ${ticketReview}`);
  await click('Send', 'button', sheet);
  await page.waitForSelector('[data-screen="nft-done"]', { timeout: 90_000 }).catch(async () => check(false, `the send of 2 did not end in a block: ${await text('.run')}`));
  await click('Done');
  await screen('home');
  check((await held1155(TICKETS, ANVIL_ADDRESS, 7n)) === 3n && (await held1155(TICKETS, OUTSIDE, 7n)) === 2n, 'the chain does not have 3 at Account 1 and 2 at the receiver');
  const ticket3 = await rowUntil('Harbor Ticket', (r) => !!r?.text.includes('×3'), 120_000);
  check(!!ticket3?.text.includes('×3'), `home's row of the ERC-1155 after the send of 2: ${ticket3?.text}`);
  // The activity has both rows: the NFT and the receiver, with no dollar value.
  await click('Activity', 'label');
  await page.waitForSelector('[data-list="activity"] .row', { timeout: 10_000 });
  const nftActivity = await page.$$eval('[data-list="activity"] .row', (rows) => rows.map((r) => r.textContent).filter((t) => t.includes('NFT sent')));
  check(nftActivity.length === 2 && nftActivity.some((t) => t.startsWith('Harbor Art #1') && t.includes('NFT sent to 0x1234…5678')) && nftActivity.some((t) => t.startsWith('Harbor Ticket #7') && t.includes('−2')) && !nftActivity.some((t) => /\$/.test(t)), `the activity's rows of the NFTs: ${nftActivity.join(' | ')}`);
  await shoot('nft-activity');
  // 11. The Send form's receivers never have an NFT's contract.
  await view('Home', 'home');
  await click('Send', 'button', '.acts');
  await screen('send');
  await new Promise((done) => setTimeout(done, 500));
  const recentNow = ((await text('[data-screen="send"]')) ?? '').toLowerCase();
  for (const c of [ART, TICKETS, TILES]) check(!recentNow.includes(short4(c)), `the Send form offers the NFT contract ${c}`);
  await back('home');
  // 4. No request of the side panel's page went to a server.
  page.off('request', onNftRequest);
  page.off('dialog', onNftDialog);
  const outsideRequests = nftRequests.filter((u) => !u.startsWith(`${origin}/`) && !u.startsWith('data:'));
  check(nftRequests.length > 0 && outsideRequests.length === 0, `the side panel asked a server: ${outsideRequests.join(' | ')}`);
  check(!nftRequests.some((u) => u.includes('nft-a.test')), 'a page asked the made-up host of an NFT');
  check(nftDialogs.length === 0, `a dialog opened: ${nftDialogs.join(' | ')}`);
  log(`the NFTs: the send, its refusals and its rows; the side panel made ${nftRequests.length} requests, each to the extension or a data: URL`);

  // 6. The local network's removal, from its sheet: its tokens, its balances and its rows in the
  // activity go from the lists, also after a lock; the chain keeps the funds (anvil says).
  const chainBefore = [await balanceOf(ANVIL_ADDRESS), await tokenOf(TST, ANVIL_ADDRESS), await tokenOf(FOUND, ANVIL_ADDRESS)];
  await view('Settings', 'settings');
  await click('Networks');
  await screen('networks');
  await click('Anvil', 'button.row');
  await page.waitForSelector(`${sheet} [data-sheet="network"]`, { visible: true });
  await shoot('network-remove');
  await click('Remove the network', 'button', sheet);
  await click('Remove', 'button', '[data-sheet="confirm-change"]');
  await sheetGone();
  await page.waitForFunction(() => !document.querySelector('[data-screen="networks"]').textContent.includes('Anvil'), { timeout: 10_000 }).catch(() => check(false, 'the local network is in the list after its removal'));
  await back('settings');
  /** Nothing of the local network on home: no token, no row of the activity. */
  const goneFromHome = async (when) => {
    await view('Home', 'home');
    await click('Tokens', 'label');
    const tokensNow = (await text('[data-list="tokens"]')) ?? '';
    check(!['Anvil ETH', 'Test Token', COPY_SHORT].some((t) => tokensNow.includes(t)), `${when}, home's tokens have the local network's: ${tokensNow}`);
    await click('Activity', 'label');
    await page.waitForSelector('[data-list="activity"]', { visible: true });
    const rowsNow = await page.$$eval('[data-list="activity"] .row', (rows) => rows.map((r) => r.textContent));
    check(!rowsNow.some((t) => t.includes('0x1234…5678') || t.includes('site-a.test')), `${when}, the activity has the local network's rows: ${rowsNow.join(' | ')}`);
    await click('Tokens', 'label');
    check(!(await networkKeys()).includes('custom-31337'), `${when}, the list of the networks has the local one`);
  };
  await goneFromHome('after the removal');
  await shoot('network-removed-home');
  await lock();
  await unlock(PASSWORD);
  await screen('home', 180_000);
  await goneFromHome('after the removal and a lock');
  check([await balanceOf(ANVIL_ADDRESS), await tokenOf(TST, ANVIL_ADDRESS), await tokenOf(FOUND, ANVIL_ADDRESS)].join() === chainBefore.join(), "the network's removal changed a balance on the chain");
  log('a removed network stays away');

  // 3. No state that a page got, from the network's form to here, has the made-up key.
  // 12. The states of the NFTs' part too. The largest state that a page got, for the size of the NFTs' states.
  const watched = await keyWatch.evaluate(() => ({ leaks: window.leaks, states: window.states, largest: window.largest }));
  check(watched.states > 50 && watched.leaks.length === 0, `the states that a page got (${watched.states}) have the made-up key: ${watched.leaks.join(' | ')}`);
  log(`the largest state that the watching page got: ${watched.largest} characters`);
  check(![MADE_UP_KEY, MADE_UP_QUERY].some((k) => errors.some((e) => e.includes(k))), 'an error of this check quotes the made-up key');
  await keyWatch.close();
  log('locked and unlocked');
} catch (e) {
  errors.push(e?.message ?? String(e));
  for (const p of (await browser?.pages()) ?? []) {
    const at = await p.$eval('[data-screen]', (el) => el.getAttribute('data-screen')).catch(() => null);
    if (at) errors.push(`stopped at the "${at}" screen: see failure.png`), await p.screenshot({ path: join(shots, 'failure.png') });
  }
} finally {
  await browser?.close();
  anvil?.kill();
  proxy.close();
}

if (errors.length) {
  console.error(`The core's last lines:\n${coreLog.slice(-25).join('\n')}\n`);
  console.error(errors.join('\n'));
  process.exit(1);
}
console.log(`e2e: every step passed in ${((Date.now() - t0) / 1000).toFixed(0)} s. Pictures: ${shots}`);
