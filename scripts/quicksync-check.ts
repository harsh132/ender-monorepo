// Checks Ender's R2 QuickSync copy against RAILGUN's Squid, and times a full first-sync load.
//   bun scripts/quicksync-check.ts [network=ethereum] [blocksBack=200000]
// The R2 rows from (cursor - blocksBack) to the cursor must equal the Squid's rows for the same
// blocks, for each kind. Then it loads the full history from R2, as a first sync does, and checks the
// TXID hashes: RAILGUN's proof-of-innocence node must accept the roots of the trees that they make, and
// the hashes of the compared rows must be those of their transactions.
// `QUICKSYNC_URL` checks another copy, for example a new export on a local server.
//   bun scripts/quicksync-check.ts base
// Base has no Squid: the merkle root of the R2 commitments must be the RAILGUN contract's root at
// the cursor's block, each R2 nullifier must be spent in the contract, and the numbers of nullifiers
// and unshields must be those that the contract's `Action` events give, read from another RPC
// (only for the last `blocksBack` blocks).
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { txidHashes, type Txid } from '../apps/quicksync/src/txid-hash.ts';
import { r2BaseEvents, r2EventsSdk, r2TxidsSdk } from '../packages/engine/src/quick-sync-r2.ts';

if (process.argv[2] === 'base') {
  await (await import('../apps/quicksync/check-base.ts')).checkBase(r2BaseEvents, Number(process.argv[3] ?? 50000));
  process.exit();
}

const NETWORKS = {
  ethereum: { id: 1, dir: 'eth', squid: 'squid-railgun-ethereum-v2' },
  sepolia: { id: 11155111, dir: 'sepolia', squid: 'squid-railgun-eth-sepolia-v2' },
  arbitrum: { id: 42161, dir: 'arb', squid: 'squid-railgun-arbitrum-v2' },
  polygon: { id: 137, dir: 'polygon', squid: 'squid-railgun-polygon-v2' },
  bsc: { id: 56, dir: 'bsc', squid: 'squid-railgun-bsc-v2' },
};
const net = NETWORKS[(process.argv[2] ?? 'ethereum') as keyof typeof NETWORKS];
if (!net) throw new Error(`unknown network: ${Object.keys(NETWORKS).join(', ')}`);
const SQUID = `https://rail-squid.squids.live/${net.squid}/graphql`;
const chain = { type: 0, id: net.id };
const noSquid = () => { throw new Error('the check must not fall back to the Squid'); };
const squid = async (query: string) => {
  const body = await (await fetch(SQUID, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }) })).json();
  if (body.errors) throw new Error(JSON.stringify(body.errors));
  return body.data;
};

const head = await (await fetch(`${process.env.QUICKSYNC_URL || 'https://sync.ender.money'}/${net.dir}/head.json`)).json();
const from = head.cursor - Number(process.argv[3] ?? 200000);
const sdk = await r2EventsSdk(chain, from, noSquid as never);
let failed = false;
for (const [kind, name] of [['commitments', 'Commitments'], ['nullifiers', 'Nullifiers'], ['unshields', 'Unshields']] as const) {
  const r2 = (await sdk[name]!({ blockNumber: String(from) }))[kind]!.map((r) => r.id).sort();
  const want = (await squid(`{ ${kind}(where: {blockNumber_gte: ${from}, blockNumber_lte: ${head.cursor}}, limit: 100000) { id } }`))[kind]
    .map((r: { id: string }) => r.id).sort();
  const same = r2.length === want.length && r2.every((id, i) => id === want[i]);
  console.log(`${kind}: R2 ${r2.length}, Squid ${want.length}${same ? '' : ' MISMATCH'}`);
  failed ||= !same;
}
const fromId = `0x${from.toString(16).padStart(64, '0')}`;
// A short R2 page asks the Squid for the rows after the copy; the check compares only the copy.
const tx = await r2TxidsSdk(chain, fromId, (() => ({ GetRailgunTransactionsAfterGraphID: async () => ({ transactions: [] }) })) as never);
const r2txRows = (await tx.GetRailgunTransactionsAfterGraphID!({ idLow: fromId })).transactions!;
const r2tx = r2txRows.map((r) => r.id);
const wantTx = (await squid(`{ transactions(orderBy: id_ASC, where: {id_gt: "${fromId}", blockNumber_lte: ${head.cursor}}, limit: 10000) { id } }`))
  .transactions.map((r: { id: string }) => r.id);
const sameTx = r2tx.length === wantTx.length && r2tx.every((id, i) => id === wantTx[i]);
console.log(`transactions: R2 ${r2tx.length}, Squid ${wantTx.length}${sameTx ? '' : ' MISMATCH'}`);
failed ||= !sameTx;
const wrong = r2txRows.filter((r) => r.leafHash).filter((r) => {
  const h = txidHashes(r as unknown as Txid);
  return h.leafHash !== r.leafHash || h.railgunTxid !== r.railgunTxid;
});
console.log(`TXID hashes: ${wrong.length} wrong of ${r2txRows.length}`);
failed ||= wrong.length > 0;

const started = Date.now();
const full = await r2EventsSdk(chain, 0, noSquid as never);
const n = (await full.Commitments!({ blockNumber: '0' })).commitments!.length;
console.log(`full history from R2: ${n} commitments in ${Date.now() - started} ms`);

// Pages until a short one, as the engine asks.
const pages = await r2TxidsSdk(chain, undefined, (() => ({ GetRailgunTransactionsAfterGraphID: async () => ({ transactions: [] }) })) as never);
const all: { id: string; leafHash?: unknown }[] = [];
for (let more = true; more; ) {
  const page = (await pages.GetRailgunTransactionsAfterGraphID!({ idLow: all.at(-1)?.id ?? '0x00' })).transactions!;
  all.push(...page);
  more = page.length === 10000;
}
const require = createRequire(new URL('../packages/engine/package.json', import.meta.url));
const { poseidonHex, initPoseidonPromise } = require(join(require.resolve('@railgun-community/engine'), '..', 'utils', 'poseidon.js'));
await initPoseidonPromise;
const zeros = [2051258411002736885948763699317990061539314419500486054347250703186609807356n.toString(16).padStart(64, '0')];
while (zeros.length < 16) zeros.push(poseidonHex([zeros.at(-1), zeros.at(-1)]));
const rootOf = (leaves: string[]) => zeros.reduce((level, zero) => Array.from({ length: Math.ceil(level.length / 2) }, (_, i) => poseidonHex([level[2 * i], level[2 * i + 1] ?? zero])), leaves)[0]!;
const node = async (method: string, params: object) => {
  const request = { jsonrpc: '2.0', id: 1, method, params: { chainType: '0', chainID: String(net.id), txidVersion: 'V2_PoseidonMerkle', ...params } };
  return (await (await fetch('https://ppoi.fdi.network', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) })).json()).result;
};
const without = all.filter((t) => !t.leafHash).length;
console.log(`TXID rows with no hash: ${without} of ${all.length} (a wallet calculates them)`);
if (!without) {
  const last = Math.min(all.length - 1, (await node('ppoi_validated_txid', {})).validatedTxidIndex);
  for (let tree = 0; tree <= last >> 16; tree++) {
    const index = Math.min(last - tree * 65536, 65535);
    const merkleroot = rootOf(all.slice(tree * 65536, tree * 65536 + index + 1).map((t) => t.leafHash as string));
    const ok = (await node('ppoi_validate_txid_merkleroot', { tree, index, merkleroot })) === true;
    console.log(`TXID tree ${tree}, ${index + 1} leaves: the node ${ok ? 'accepts' : 'REFUSES'} the root`);
    failed ||= !ok;
  }
}
process.exit(failed ? 1 : 0);
