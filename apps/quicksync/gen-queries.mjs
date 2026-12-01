// Writes queries.json: RAILGUN's own QuickSync queries, printed from the installed wallet SDK,
// so the Worker asks the Squid for the same fields that the engine reads. Runs before each build.
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { print } = require('graphql');
const wallet = join(require.resolve('@railgun-community/wallet'), '..', 'services', 'railgun');
const events = require(join(wallet, 'quick-sync', 'V2', 'graphql', 'index.js'));
const txids = require(join(wallet, 'railgun-txids', 'graphql', 'index.js'));

writeFileSync(new URL('./queries.json', import.meta.url), JSON.stringify({
  commitments: print(events.CommitmentsDocument),
  nullifiers: print(events.NullifiersDocument),
  unshields: print(events.UnshieldsDocument),
  transactions: print(txids.GetRailgunTransactionsAfterGraphIDDocument),
}, null, 1));
