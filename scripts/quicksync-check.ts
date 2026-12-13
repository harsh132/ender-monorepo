// Checks Ender's R2 QuickSync copy against RAILGUN's Squid, and times a full first-sync load.
//   bun scripts/quicksync-check.ts [network=ethereum] [blocksBack=200000]
// The R2 rows from (cursor - blocksBack) to the cursor must equal the Squid's rows for the same
// blocks, for each kind. Then it loads the full history from R2, as a first sync does.
//   bun scripts/quicksync-check.ts base
// Base has no Squid: the merkle root of the R2 commitments must be the RAILGUN contract's root at
// the cursor's block, each R2 nullifier must be spent in the contract, and the numbers of nullifiers
// and unshields must be those that the contract's `Action` events give, read from another RPC
// (only for the last `blocksBack` blocks).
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

const head = await (await fetch(`https://sync.ender.money/${net.dir}/head.json`)).json();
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
const r2tx = (await tx.GetRailgunTransactionsAfterGraphID!({ idLow: fromId })).transactions!.map((r) => r.id);
const wantTx = (await squid(`{ transactions(orderBy: id_ASC, where: {id_gt: "${fromId}", blockNumber_lte: ${head.cursor}}, limit: 10000) { id } }`))
  .transactions.map((r: { id: string }) => r.id);
const sameTx = r2tx.length === wantTx.length && r2tx.every((id, i) => id === wantTx[i]);
console.log(`transactions: R2 ${r2tx.length}, Squid ${wantTx.length}${sameTx ? '' : ' MISMATCH'}`);
failed ||= !sameTx;

const started = Date.now();
const full = await r2EventsSdk(chain, 0, noSquid as never);
const n = (await full.Commitments!({ blockNumber: '0' })).commitments!.length;
console.log(`full history from R2: ${n} commitments in ${Date.now() - started} ms`);
process.exit(failed ? 1 : 0);
