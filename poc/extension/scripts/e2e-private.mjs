// End-to-end check of the private flows, in Chromium, on a local fork of Sepolia (or of Ethereum,
// with NETWORK=ethereum): no real funds.
//   CHROME=<chromium binary> PHRASE_FILE=<json with "phrase"> [NETWORK=ethereum] bun scripts/e2e-private.mjs
//
// For Ethereum the fork's upstream is ETHEREUM_RPC, or a public RPC when that is not set; the swap
// back sells 2 USDC, as 0.002 ETH buys less USDC there than on Sepolia's pools. NETWORK=arbitrum and
// NETWORK=polygon need an RPC that serves old state in ARBITRUM_RPC or POLYGON_RPC. NETWORK=bsc has a public one.
//
// It starts `anvil --fork-url <SEPOLIA_RPC>` (anvil must be on the PATH; SEPOLIA_RPC from the
// environment or `.env`), builds the extension into `.cache/dist-fork` with Sepolia's RPC on the
// fork and with no proof-of-innocence checks (`ENDER_FORK=1`: no POI aggregator watches a fork), and
// gives the phrase's index 0 ETH and WETH on the fork. RAILGUN's Squid still gives the history; the
// engine scans the fork's new blocks over its RPC. Then, in the side panel: make 0.01 ETH private
// (one transaction, wrapped to WETH), and 0.02 WETH (an approve, then the shield); make 0.005 WETH
// public as ETH, send 0.003 WETH privately to another 0zk address, and make 0.002 WETH public as
// WETH, each proved in the engine; then swap 0.002 WETH for USDC privately, and 10 USDC back, on
// Uniswap v4 through RAILGUN's relay contract. Each must show in the private balance and on the fork.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { HDNodeWallet, Interface, JsonRpcProvider, Wallet, formatUnits, parseEther, parseUnits } from 'ethers';

const app = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(app, '.cache', 'dist-fork');
const profile = join(app, '.cache', 'profile-shield');
const phrase = JSON.parse(readFileSync(process.env.PHRASE_FILE ?? '', 'utf8')).phrase;
const env = {};
if (existsSync(join(app, '.env'))) {
  for (const line of readFileSync(join(app, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2];
  }
}
/** The network of the fork. Its chain ID stays, so RAILGUN's config and Squid for it stay valid. */
const NETS = {
  sepolia: { chainId: 11155111, rpcEnv: 'SEPOLIA_RPC', native: 'ETH', wrapped: 'WETH', weth: '0xfff9976782d46cc05630d1f6ebab18b2324d6b14', usdc: '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238', swapBack: '10', scanMinutes: 15 },
  ethereum: { chainId: 1, rpcEnv: 'ETHEREUM_RPC', native: 'ETH', wrapped: 'WETH', weth: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', usdc: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', swapBack: '2', scanMinutes: 40, publicRpc: 'https://ethereum-rpc.publicnode.com' },
  // No public RPC: with four blocks a second, the fork's block is soon older than a free RPC keeps,
  // and every state read of the fork fails (PublicNode: "Archive requests require a personal token").
  arbitrum: { chainId: 42161, rpcEnv: 'ARBITRUM_RPC', native: 'ETH', wrapped: 'WETH', weth: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', usdc: '0xaf88d065e77c8cc2239327c5edb3a432268e5831', swapBack: '2', scanMinutes: 40 },
  // POL is worth little: the swap back sells 0.0001 USDC. The same archive need as Arbitrum (2 s blocks).
  polygon: { chainId: 137, rpcEnv: 'POLYGON_RPC', native: 'POL', wrapped: 'WPOL', weth: '0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270', usdc: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359', swapBack: '0.0001', scanMinutes: 40 },
  // The public RPC keeps the state of more than the last hour. USDC has 18 decimals here.
  bsc: { chainId: 56, rpcEnv: 'BSC_RPC', native: 'BNB', wrapped: 'WBNB', weth: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c', usdc: '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', usdcDecimals: 18, swapBack: '0.5', scanMinutes: 40, publicRpc: 'https://bsc-rpc.publicnode.com' },
};
const NET = process.env.NETWORK ?? 'sepolia';
const net = NETS[NET];
if (!net) throw new Error(`NETWORK must be one of ${Object.keys(NETS).join(', ')}`);
const upstream = process.env[net.rpcEnv] ?? env[net.rpcEnv] ?? net.publicRpc;
if (!phrase || !process.env.CHROME || !upstream) throw new Error(`Set CHROME, PHRASE_FILE and ${net.rpcEnv}.`);

const FORK_PORT = 18546;
const FORK = `http://127.0.0.1:${FORK_PORT}`;
const WETH = net.weth;
/** The native currency and its wrapped token, as the reviews and the balance rows name them. */
const N = net.native;
const W = net.wrapped;
/** The 0zk address of the phrase "test test test test test test test test test test test junk": the private send's receiver. */
const OTHER_ZK = '0zk1qyk9nn28x0u3rwn5pknglda68wrn7gw6anjw8gg94mcj6eq5u48tlrv7j6fe3z53lama02nutwtcqc979wnce0qwly4y7w4rls5cq040g7z8eagshxrw5ajy990';
const PASSWORD = 'Ender e2e Pass 42';
const t0 = Date.now();
const at = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const result = {};
const failures = [];
const check = (ok, message) => {
  if (!ok) failures.push(message);
};

// The fork, with the network's chain ID.
const anvil = spawn(process.env.ANVIL ?? 'anvil', ['--fork-url', upstream, '--port', String(FORK_PORT), '--chain-id', String(net.chainId), '--silent'], { stdio: 'ignore' });
let browser = null;
const stop = async (code) => {
  await browser?.close().catch(() => {});
  anvil.kill();
  process.exit(code);
};
process.on('uncaughtException', (e) => (console.error(at(), 'failed:', e?.message ?? e), stop(1)));
process.on('unhandledRejection', (e) => (console.error(at(), 'failed:', e?.message ?? e), stop(1)));
const fork = new JsonRpcProvider(FORK, net.chainId, { staticNetwork: true, cacheTimeout: -1 });
for (let i = 0; ; i++) {
  try {
    result.forkBlock = await fork.getBlockNumber();
    break;
  } catch (e) {
    if (i > 300) throw new Error(`the fork did not start: ${e?.message ?? e}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
console.log(at(), 'fork at block', result.forkBlock);

// The extension, with the network's RPC on the fork. The other mainnets get a closed local port: their
// scans fail at once, so the forked network scans right after Sepolia (the active one), while RAILGUN's
// history is still close to the fork's block, which it must not pass.
const closed = Object.fromEntries(Object.entries(NETS).filter(([k, n]) => k !== NET && k !== 'sepolia').map(([, n]) => [n.rpcEnv, 'http://127.0.0.1:9']));
const built = spawnSync('bun', ['scripts/build.mjs'], { cwd: app, env: { ...process.env, ...closed, DIST: dist, [net.rpcEnv]: FORK, ENDER_FORK: '1' }, stdio: 'inherit', shell: true });
if (built.status !== 0) throw new Error('the build failed');

// Index 0 gets 100 of the native currency (Polygon's gas costs more of it), and wraps 0.05 of it: on the fork only.
const index0 = HDNodeWallet.fromPhrase(phrase, undefined, "m/44'/60'/0'/0/0").connect(fork);
const ERC20 = new Interface(['function balanceOf(address) view returns (uint256)', 'function allowance(address, address) view returns (uint256)']);
const wethOf = async (owner) => BigInt(await fork.call({ to: WETH, data: ERC20.encodeFunctionData('balanceOf', [owner]) }));
await fork.send('anvil_setBalance', [index0.address, `0x${parseEther('100').toString(16)}`]);
// What the address holds on Sepolia already (an earlier test can leave some): the checks are relative.
const wethAtFork = await wethOf(index0.address);
await (await index0.sendTransaction({ to: WETH, value: parseEther('0.05'), data: '0xd0e30db0' })).wait();
result.wethBefore = formatUnits(await wethOf(index0.address), 18);

rmSync(profile, { recursive: true, force: true });
mkdirSync(profile, { recursive: true });
browser = await puppeteer.launch({
  executablePath: process.env.CHROME,
  headless: true,
  userDataDir: profile,
  protocolTimeout: 900_000,
  args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, '--no-first-run'],
});
const sw = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('background.js'), { timeout: 20_000 });
const id = new URL(sw.url()).host;
const core = await (await browser.waitForTarget((t) => t.url().endsWith('/offscreen.html'), { timeout: 20_000 })).asPage();
core.on('console', (m) => {
  const text = m.text();
  if (/^\[poc\] (preview|sent|send failed|tx|private|proving)/.test(text) || /prover:/.test(text) || /QuickSync R2/.test(text) || (m.type() === 'error' && /engine/.test(text))) console.log(at(), m.type() === 'error' ? text.split(/\r?\n/).filter((l, i) => i === 0 || /caused by|Error/.test(l)).join(' | ').slice(0, 1500) : text.slice(0, 260));
});
const page = await browser.newPage();
await page.goto(`chrome-extension://${id}/sidepanel.html`);
await page.waitForSelector('#phase', { timeout: 20_000 });

const text = (sel) => page.$eval(sel, (el) => el.textContent ?? '').catch(() => null);
const fill = async (sel, value) => {
  await page.waitForSelector(sel);
  await page.$eval(sel, (el) => el.select());
  await page.keyboard.press('Backspace');
  await page.type(sel, value);
};
/** A private token of the network, in base units, in every bucket. */
const privateSum = (symbol, decimals) =>
  page.$$eval(
    '.balance',
    (els, symbol, decimals, net) =>
      els
        .map((e) => new RegExp(`^${net} ${symbol} ([\\d.]+) · `).exec(e.textContent ?? '')?.[1])
        .filter(Boolean)
        .reduce((sum, a) => {
          const [whole, frac = ''] = a.split('.');
          return (BigInt(sum) + BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0'))).toString();
        }, '0'),
    symbol,
    decimals,
    NET,
  );
const privateWeth = () => privateSum(W, 18);
/** Waits until `f` is true, for `ms`. */
const until = async (f, ms) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 500))) if (await f()) return true;
  return false;
};

await fill('#phrase', phrase);
await fill('#password', PASSWORD);
await page.click('#submit');
const scanLine = () => text(`#scan-${NET}`);
const scanned = await until(async () => new RegExp(`^${NET}: (done|error)`).test((await scanLine()) ?? ''), net.scanMinutes * 60_000);
result.firstScan = { seconds: (Date.now() - t0) / 1000, [NET]: await scanLine() };
if (!scanned || !new RegExp(`^${NET}: done`).test(result.firstScan[NET] ?? '')) throw new Error(`the ${NET} scan did not end: ${result.firstScan[NET]}`);
let before = BigInt(await privateWeth());
result.privateWethAtStart = formatUnits(before, 18);

/**
 * Previews the next transaction of a shield and confirms it. Gives the review line, and waits for
 * the newest transaction row to be confirmed with `kind`.
 */
const shieldStep = async (asset, amount, kind) => {
  await page.select('#send-asset', asset);
  await fill('#send-amount', amount);
  await page.click('#shield-preview');
  await page.waitForSelector('#send-review', { timeout: 60_000 });
  const review = await text('#send-review');
  console.log(at(), 'review:', review);
  await page.click('#send-confirm');
  const confirmed = await until(async () => new RegExp(`^${kind} confirmed `).test((await text('.tx')) ?? ''), 60_000);
  check(confirmed, `the ${kind} was not confirmed: ${await text('.tx')} ${await text('#send-error')}`);
  return review;
};

/**
 * Waits until the private WETH grows by `by`. No refresh: the engine's poller (every 30 s) brings
 * the shield, while the queue scans Ethereum for the first time.
 */
const grows = async (by) => {
  const want = before + by;
  const ok = await until(async () => BigInt(await privateWeth()) === want, 3 * 60_000);
  const now = BigInt(await privateWeth());
  before = now;
  return { ok, now: formatUnits(now, 18) };
};

// ETH: one transaction, wrapped to WETH. RAILGUN keeps 0.25%.
const t1 = Date.now();
result.ethReview = await shieldStep(`${NET}|`, '0.01', 'shield');
check(new RegExp(`^Make 0\\.01 ${N} private as ${W} · RAILGUN fee 0\\.000025 · fee at most 0\\.\\d+ · on ${NET}$`).test(result.ethReview ?? ''), `the ETH shield review is not right: ${result.ethReview}`);
result.ethShield = { ...(await grows(parseEther('0.009975'))), seconds: (Date.now() - t1) / 1000 };
check(result.ethShield.ok, `the ETH shield did not show in the private balance: ${result.ethShield.now}`);

// WETH: an approve of exactly the amount, then the shield.
const t2 = Date.now();
result.approveReview = await shieldStep(`${NET}|${WETH}`, '0.02', 'approve');
check(new RegExp(`^Approve 0\\.02 ${W} for RAILGUN 0x[0-9a-fA-F]{40} · fee at most `).test(result.approveReview ?? ''), `the approve review is not right: ${result.approveReview}`);
result.wethReview = await shieldStep(`${NET}|${WETH}`, '0.02', 'shield');
check(new RegExp(`^Make 0\\.02 ${W} private · RAILGUN fee 0\\.00005 · fee at most `).test(result.wethReview ?? ''), `the WETH shield review is not right: ${result.wethReview}`);
result.wethShield = { ...(await grows(parseUnits('0.01995', 18))), seconds: (Date.now() - t2) / 1000 };
check(result.wethShield.ok, `the WETH shield did not show in the private balance: ${result.wethShield.now}`);

// On the fork: 0.02 WETH left the address, and no allowance stays.
const proxy = /RAILGUN (0x[0-9a-fA-F]{40})/.exec(result.approveReview ?? '')?.[1];
result.wethAfter = formatUnits(await wethOf(index0.address), 18);
result.allowanceAfter = proxy ? (BigInt(await fork.call({ to: WETH, data: ERC20.encodeFunctionData('allowance', [index0.address, proxy]) }))).toString() : null;
check(result.wethAfter === formatUnits(wethAtFork + parseEther('0.03'), 18), `the address does not hold 0.03 WETH more than at the fork: ${result.wethAfter}`);
check(result.allowanceAfter === '0', `an allowance stays: ${result.allowanceAfter}`);
// Make public and private send. The fork build has no POI checks: every unspent note is spendable.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/**
 * Previews a spend (again while the last spend settles), confirms it, and waits for its row: the
 * confirm proves first. Gives the review and the seconds from the confirm to the confirmation.
 */
const spendStep = async (button, asset, amount, to, kind) => {
  await page.select('#send-asset', asset);
  await fill('#send-amount', amount);
  await fill('#send-to', to);
  let review = null;
  for (const end = Date.now() + 3 * 60_000; !review && Date.now() < end; ) {
    await page.click(button);
    await until(async () => (await text('#send-review')) != null || (await text('#send-error')) != null, 120_000);
    review = await text('#send-review');
    const error = await text('#send-error');
    if (!review && !/not settled/.test(error ?? '')) throw new Error(`the ${kind} preview failed: ${error}`);
    if (!review) await sleep(10_000);
  }
  console.log(at(), 'review:', review);
  const t = Date.now();
  // A new row: the newest one before can be of the same kind.
  const earlier = await text('.tx');
  await page.click('#send-confirm');
  const confirmed = await until(async () => {
    const row = (await text('.tx')) ?? '';
    return row !== earlier && new RegExp(`^${kind} confirmed `).test(row);
  }, 15 * 60_000);
  check(confirmed, `the ${kind} was not confirmed: ${await text('.tx')} ${await text('#send-error')}`);
  return { review, seconds: (Date.now() - t) / 1000 };
};
const ethOf = (a) => fork.getBalance(a);

const r1 = Wallet.createRandom().address;
result.unshieldEth = await spendStep('#unshield-preview', `${NET}|`, '0.005', r1, 'unshield');
check(
  new RegExp(`^Make 0\\.005 ${W} public to ${r1} as ${N} · RAILGUN fee 0\\.0000125 · gas from 0x[0-9a-f]{40}, which the chain links to this spend · fee at most `).test(result.unshieldEth.review ?? ''),
  `the make public review is not right: ${result.unshieldEth.review}`,
);
result.unshieldEth.received = formatUnits(await ethOf(r1), 18);
check(result.unshieldEth.received === '0.0049875', `the receiver did not get 0.0049875 ETH: ${result.unshieldEth.received}`);
Object.assign(result.unshieldEth, await grows(-parseUnits('0.005', 18)));
check(result.unshieldEth.ok, `the make public did not leave the private balance: ${result.unshieldEth.now}`);

result.transfer = await spendStep('#transfer-preview', `${NET}|${WETH}`, '0.003', OTHER_ZK, 'transfer');
check(new RegExp(`^Send 0\\.003 ${W} privately to ${OTHER_ZK} · gas from `).test(result.transfer.review ?? ''), `the private send review is not right: ${result.transfer.review}`);
Object.assign(result.transfer, await grows(-parseUnits('0.003', 18)));
check(result.transfer.ok, `the private send did not leave the private balance: ${result.transfer.now}`);

// A private send with the gas from a RAILGUN broadcaster (BROADCASTER=0 skips it). The broadcasters
// on Waku are Sepolia's real ones: the preview finds one and its fee, the proof is in broadcaster mode
// for its fee, and the request goes to it over Waku. It simulates on the real network, where the
// fork's notes are not, so it refuses: then the wallet must record nothing, and the balance must stay.
if (process.env.BROADCASTER !== '0' && NET === 'sepolia') {
  await page.click('#gas-broadcaster');
  await page.select('#send-asset', `${NET}|${WETH}`);
  await fill('#send-amount', '0.001');
  await fill('#send-to', OTHER_ZK);
  const weth = BigInt(await privateWeth());
  const earlier = await text('.tx');
  const t0 = Date.now();
  await page.click('#transfer-preview');
  await until(async () => (await text('#send-review')) != null || (await text('#send-error')) != null, 180_000);
  result.broadcaster = { review: await text('#send-review'), previewError: await text('#send-error'), previewSeconds: (Date.now() - t0) / 1000 };
  console.log(at(), 'broadcaster preview:', result.broadcaster);
  if (result.broadcaster.review) {
    check(/gas from a RAILGUN broadcaster: its fee [\d.]+ from the private balance/.test(result.broadcaster.review), `the broadcaster review is not right: ${result.broadcaster.review}`);
    const t1 = Date.now();
    await page.click('#send-confirm');
    // The broadcaster's answer: an error (it cannot see the fork's notes), or, if it ever sends, a pending row.
    await until(async () => (await text('#send-error')) != null || ((await text('.tx')) ?? '') !== (earlier ?? ''), 10 * 60_000);
    Object.assign(result.broadcaster, { sendError: await text('#send-error'), row: await text('.tx'), sendSeconds: (Date.now() - t1) / 1000 });
    console.log(at(), 'broadcaster send:', result.broadcaster);
    // The broadcaster's own answer (the request went out over Waku and came back refused): not a proof, quote or Waku error of the wallet's side.
    check(/^The broadcaster did not send the spend \(Received response error from broadcaster\.\)/.test(result.broadcaster.sendError ?? ''), `the broadcaster did not answer with a refusal: ${result.broadcaster.sendError ?? result.broadcaster.row}`);
    check(((await text('.tx')) ?? '') === (earlier ?? ''), `a refused broadcaster spend was recorded: ${await text('.tx')}`);
    check(BigInt(await privateWeth()) === weth, `a refused broadcaster spend changed the private balance: ${formatUnits(BigInt(await privateWeth()), 18)}`);
  } else check(false, `the broadcaster preview failed: ${result.broadcaster.previewError}`);
  await page.click('#gas-broadcaster');
}

const r2 = Wallet.createRandom().address;
result.unshieldWeth = await spendStep('#unshield-preview', `${NET}|${WETH}`, '0.002', r2, 'unshield');
result.unshieldWeth.received = formatUnits(await wethOf(r2), 18);
check(result.unshieldWeth.received === '0.001995', `the receiver did not get 0.001995 WETH: ${result.unshieldWeth.received}`);
Object.assign(result.unshieldWeth, await grows(-parseUnits('0.002', 18)));
check(result.unshieldWeth.ok, `the WETH make public did not leave the private balance: ${result.unshieldWeth.now}`);

// Private swaps on Uniswap v4: WETH for USDC, then USDC for WETH. RAILGUN keeps 0.25% going out
// and 0.25% coming back.
const USDC = net.usdc;
const USDC_DECIMALS = net.usdcDecimals ?? 6;
const minOf = (review, symbol) => parseUnits(new RegExp(`at least ([\\d.]+)`).exec(review ?? '')?.[1] ?? '0', symbol === 'USDC' ? USDC_DECIMALS : 18);
const swapStep = async (asset, amount, kind) => {
  await page.select('#send-asset', asset);
  await fill('#send-amount', amount);
  let review = null;
  for (const end = Date.now() + 3 * 60_000; !review && Date.now() < end; ) {
    await page.click('#swap-preview');
    await until(async () => (await text('#send-review')) != null || (await text('#send-error')) != null, 120_000);
    review = await text('#send-review');
    const error = await text('#send-error');
    if (!review && !/not settled/.test(error ?? '')) throw new Error(`the ${kind} preview failed: ${error}`);
    if (!review) await sleep(10_000);
  }
  console.log(at(), 'review:', review);
  const t = Date.now();
  // A new row: the newest one before can be the last swap's.
  const earlier = await text('.tx');
  await page.click('#send-confirm');
  const confirmed = await until(async () => {
    const row = (await text('.tx')) ?? '';
    return row !== earlier && /^swap confirmed /.test(row);
  }, 15 * 60_000);
  check(confirmed, `the ${kind} was not confirmed: ${await text('.tx')} ${await text('#send-error')}`);
  return { review, seconds: (Date.now() - t) / 1000 };
};
/** Waits until a private token grows by at least `least`. */
const growsAtLeast = async (symbol, decimals, start, least) => {
  const ok = await until(async () => BigInt(await privateSum(symbol, decimals)) >= start + least, 3 * 60_000);
  return { ok, now: formatUnits(BigInt(await privateSum(symbol, decimals)), decimals) };
};

let usdcStart = BigInt(await privateSum('USDC', USDC_DECIMALS));
result.swapToUsdc = await swapStep(`${NET}|`, '0.002', 'swap to USDC');
check(new RegExp(`^Swap 0\\.002 ${N} privately for USDC: quote [\\d.]+, at least [\\d.]+ · RAILGUN fee 0\\.000005 ${N}, and 0\\.25% of what comes back · gas from `).test(result.swapToUsdc.review ?? ''), `the swap review is not right: ${result.swapToUsdc.review}`);
const usdcLeast = minOf(result.swapToUsdc.review, 'USDC');
Object.assign(result.swapToUsdc, await growsAtLeast('USDC', USDC_DECIMALS, usdcStart, usdcLeast - (usdcLeast * 25n) / 10_000n));
check(result.swapToUsdc.ok && usdcLeast > 0n, `the swap's USDC did not come into the private balance: ${result.swapToUsdc.now}`);
result.swapToUsdc.weth = await grows(-parseUnits('0.002', 18));
check(result.swapToUsdc.weth.ok, `the swap did not take exactly 0.002 WETH: ${result.swapToUsdc.weth.now}`);

const wethStart = BigInt(await privateWeth());
result.swapToEth = await swapStep(`${NET}|${USDC}`, net.swapBack, 'swap to ETH');
const wethLeast = minOf(result.swapToEth.review, 'ETH');
Object.assign(result.swapToEth, await growsAtLeast(W, 18, wethStart, wethLeast - (wethLeast * 25n) / 10_000n));
check(result.swapToEth.ok && wethLeast > 0n, `the swap's WETH did not come into the private balance: ${result.swapToEth.now}`);

result.transactions = await page.$$eval('.tx', (els) => els.map((e) => e.textContent));

console.log(JSON.stringify(result, null, 2));
if (failures.length) {
  console.error(`FAILED:\n- ${failures.join('\n- ')}`);
  await stop(1);
}
console.log('all checks passed');
await stop(0);
