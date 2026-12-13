// The RPC modes in the built POC extension (`bun run build` first), with no wallet:
//   CHROME=<chromium binary> bun scripts/e2e-nym.mjs
// Switches the RPC to Nym in the side panel (Nym's worker loads from the extension's files), sends an
// RPC request and an HTTPS GET through the engine frame (`rpcFetch`, as the core does), then does the
// same back on Nox. Each request must answer, and the RPC line must count them through the mixnet.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const dist = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const failures = [];
const browser = await puppeteer.launch({
  executablePath: process.env.CHROME,
  headless: true,
  userDataDir: mkdtempSync(join(tmpdir(), 'nym-ext-')),
  protocolTimeout: 900_000,
  args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, '--no-first-run'],
});
const t0 = Date.now();
const at = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
try {
  const sw = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('background.js'), { timeout: 20000 });
  const id = new URL(sw.url()).host;
  const core = await (await browser.waitForTarget((t) => t.url().endsWith('/offscreen.html'), { timeout: 20000 })).asPage();
  core.on('console', (m) => m.type() === 'error' && console.log(at(), '[core:error]', m.text().slice(0, 300)));
  const page = await browser.newPage();
  await page.goto(`chrome-extension://${id}/sidepanel.html`);
  await page.waitForSelector('#rpc', { timeout: 30000 });
  const rpc = () => page.$eval('#rpc', (e) => e.textContent);
  const waitRpc = async (re, ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const t = await rpc();
      if (re.test(t)) return t;
      await new Promise((r) => setTimeout(r, 500));
    }
    return `TIMEOUT: ${await rpc()}`;
  };
  // One engine command from the offscreen document to its engine frame, as the core sends it.
  const engine = (command) =>
    core.evaluate(
      (command) =>
        new Promise((done) => {
          const frame = document.querySelector('iframe');
          const id = 900000 + Math.floor(Math.random() * 99999);
          const t = performance.now();
          const on = (e) => {
            let m;
            try { m = JSON.parse(String(e.data)); } catch { return; }
            if (m?.id !== id) return;
            removeEventListener('message', on);
            done({ ms: Math.round(performance.now() - t), ok: m.ok, status: m.result?.status, body: String(m.result?.body ?? m.error).slice(0, 80) });
          };
          addEventListener('message', on);
          frame.contentWindow.postMessage(JSON.stringify({ id, ...command }), location.origin);
        }),
      command,
    );
  const rpcCall = { type: 'rpcFetch', url: 'https://ethereum-rpc.publicnode.com', method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}' };
  const getIp = { type: 'rpcFetch', url: 'https://api.ipify.org?format=json', method: 'GET', headers: {}, body: null };

  console.log(at(), 'start:', await waitRpc(/Nox (ready|error)/, 60000));
  for (const mode of ['nym', 'nox']) {
    await page.select('#rpc-mode', mode);
    const name = mode === 'nym' ? 'Nym' : 'Nox';
    const booted = await waitRpc(new RegExp(`^RPC: ${mode} · ${name} (ready|error)`), 180000);
    console.log(at(), `${mode}:`, booted);
    if (!booted.startsWith(`RPC: ${mode} · ${name} ready`)) failures.push(`${mode} did not start: ${booted}`);
    const before = Number(/engine (\d+) through/.exec(await rpc())?.[1] ?? 0);
    for (const [what, command] of [['eth_blockNumber', rpcCall], ['eth_blockNumber', rpcCall], ['GET api.ipify.org', getIp]]) {
      const r = await engine(command);
      console.log(at(), `${mode} ${what}:`, `${r.ms} ms`, r.ok ? r.status : r.body);
      if (!r.ok || r.status !== 200) failures.push(`${mode} ${what}: ${r.body}`);
    }
    await new Promise((r) => setTimeout(r, 1500)); // the counts go out at most once a second
    const line = await rpc();
    console.log(at(), `${mode} line:`, line);
    const after = Number(new RegExp(`engine (\\d+) through ${name}, 0 direct`).exec(line)?.[1] ?? -1);
    if (after < before + 3) failures.push(`${mode}: the requests were not counted through ${name}: ${line}`);
  }
} finally {
  await browser.close();
}
console.log(failures.length ? `FAILED:\n${failures.join('\n')}` : 'PASSED');
process.exit(failures.length ? 1 : 0);
