// The Worker of ender.money and of its preview address. The page itself is a static file: this code
// runs for the waitlist and for the Android app's file only (`run_worker_first` in wrangler.jsonc).
//
// The list is one table in D1: an e-mail address and the time. It keeps nothing more: no network
// address, no name of a browser. The page says this, so do not add a column without a change of the page.
// The account had the database "ender-waitlist" with this table before this Worker. The Worker keeps
// the form of that table: `created_at` is the time in seconds.
const TABLE = "CREATE TABLE IF NOT EXISTS waitlist (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL DEFAULT (unixepoch()))";
const answer = (ok, status = 200) => Response.json({ ok }, { status, headers: { 'cache-control': 'no-store' } });

// Digital Asset Links. The Android app (money.ender.app) uses passkeys for ender.money, and Android
// reads this file to permit that. Do not remove it and do not change it: the passkeys of the app's
// users stop. The fingerprint is the SHA-256 of the app's release signing key. The Worker that had
// ender.money before this one (the repository `ender-money`, folder `site/`) gave the same bytes.
const ASSET_LINKS = [
  {
    relation: ['delegate_permission/common.handle_all_urls', 'delegate_permission/common.get_login_creds'],
    target: {
      namespace: 'android_app',
      package_name: 'money.ender.app',
      sha256_cert_fingerprints: ['9A:6B:FE:68:54:2E:86:CE:08:FC:DE:C9:B6:C7:7E:57:35:A0:26:78:28:40:5E:D6:BA:AD:D1:42:D5:14:E6:DE'],
    },
  },
];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/.well-known/assetlinks.json') return Response.json(ASSET_LINKS, { headers: { 'cache-control': 'no-store' } });
    if (url.pathname !== '/waitlist') return env.ASSETS.fetch(request);
    if (request.method !== 'POST') return answer(false, 405);
    // Only the site's own page sends a form here.
    if (request.headers.get('origin') !== url.origin) return answer(false, 403);
    // A form with one address is small.
    if (Number(request.headers.get('content-length') ?? 0) > 4096) return answer(false, 413);
    // The network address is the key of the limit only. Nothing stores it.
    const { success } = await env.LIMIT.limit({ key: request.headers.get('cf-connecting-ip') ?? 'none' });
    if (!success) return answer(false, 429);
    let form;
    try {
      form = await request.formData();
    } catch {
      return answer(false, 400);
    }
    // A person does not see the field "company". A program that fills each field does: it gets a "yes", and no row.
    if (form.get('company')) return answer(true);
    const email = String(form.get('email') ?? '').trim().toLowerCase();
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return answer(false, 400);
    // The first request makes the table. An address that is on the list gets the same answer as a new
    // one: the route does not tell who is on the list.
    await env.DB.batch([env.DB.prepare(TABLE), env.DB.prepare('INSERT OR IGNORE INTO waitlist (email) VALUES (?)').bind(email)]);
    return answer(true);
  },
};
