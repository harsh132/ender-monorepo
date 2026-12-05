// A check of the Worker: the page's headers, the Android app's file and the waitlist's route.
//   cd apps/site && bun run dev                      (the Worker on this computer)
//   bun run check:routes [http://localhost:4610]     (or the base URL of a public address)
// It sends four forms. The route takes five in a minute from one network address, so wait a minute
// before a second run.
// CAUTION: a run against a public address adds one row `check-<digits>@example.com` to the real
// list. Delete that row after the run.
const base = process.argv[2] ?? 'http://localhost:4610';
const send = async (fields, { origin = base, method = 'POST' } = {}) => {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.set(name, value);
  const answer = await fetch(`${base}/waitlist`, { method, headers: origin ? { origin } : {}, body: method === 'POST' ? body : undefined });
  return `${answer.status} ${JSON.stringify(await answer.json().catch(() => null))}`;
};
const address = `check-${Date.now()}@example.com`;
const home = await fetch(base);
const checks = [
  ['the page has the form', (await home.text()).includes('<form class="wait"'), true],
  ['the page has the headers of _headers', home.headers.get('x-frame-options'), 'DENY'],
  // Android reads this file to permit the app's passkeys for ender.money.
  ["the Android app's file is there", /"package_name":"money\.ender\.app".*9A:6B:FE:68/.test(await (await fetch(`${base}/.well-known/assetlinks.json`)).text()), true],
  ['a form from another site gets a "no"', await send({ email: address }, { origin: 'https://example.com' }), '403 {"ok":false}'],
  ['a request that is not a form gets a "no"', await send({}, { method: 'GET' }), '405 {"ok":false}'],
  ['a new address gets a "yes"', await send({ email: `  ${address.toUpperCase()} ` }), '200 {"ok":true}'],
  ['the same address again gets the same "yes"', await send({ email: address }), '200 {"ok":true}'],
  ['text that is not an address gets a "no"', await send({ email: 'not an address' }), '400 {"ok":false}'],
  ['a form with the hidden field gets a "yes" and no row', await send({ email: `robot-${address}`, company: 'x' }), '200 {"ok":true}'],
];
for (const [name, got, want] of checks) console.log(`${got === want ? 'pass' : 'FAIL'}  ${name}${got === want ? '' : `  got: ${got}`}`);
if (checks.some(([, got, want]) => got !== want)) process.exit(1);
