// The Base part of `scripts/quicksync-check.ts`: the R2 copy against the RAILGUN contract.
import { Interface, id, keccak256, toUtf8Bytes } from 'ethers';
import { poseidon2 } from 'poseidon-lite/poseidon2';
import { BASE_CONTRACT } from './src/base.ts';

const RPC = 'https://base.gateway.tenderly.co';
const PRIME = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const abi = new Interface([
  'function merkleRoot() view returns (bytes32)',
  'function treeNumber() view returns (uint256)',
  'function nextLeafIndex() view returns (uint256)',
  'function nullifiers(uint256, bytes32) view returns (bool)',
  'event Action(address caller, tuple(uint32 nullifiersCount, uint32 commitmentsCount, bool hasUnshield, bytes32 boundParamsHash)[] txconfigs)',
]);
type Rows = Record<string, ({ id: string; blockNumber: string } & Record<string, unknown>)[]>;

const rpc = async (method: string, params: unknown[]) => {
  for (let attempt = 1; ; attempt++) {
    const body = (await (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()) as { result?: any; error?: unknown };
    if (body.result != null) return body.result;
    if (attempt === 20) throw new Error(JSON.stringify(body.error));
    await new Promise((r) => setTimeout(r, 1500));
  }
};

/** The root of a RAILGUN tree: depth 16, Poseidon, and keccak256("Railgun") for an empty leaf. */
const rootOf = (leaves: bigint[]) => {
  let zero = BigInt(keccak256(toUtf8Bytes('Railgun'))) % PRIME;
  let level = leaves;
  for (let depth = 0; depth < 16; depth++) {
    const up: bigint[] = [];
    for (let i = 0; i < level.length; i += 2) up.push(poseidon2([level[i]!, level[i + 1] ?? zero]));
    level = up;
    zero = poseidon2([zero, zero]);
  }
  return level[0] ?? zero;
};

export const checkBase = async (load: (fromBlock: number, indexer: () => never) => Promise<Rows>, blocksBack: number) => {
  const head = (await (await fetch('https://sync.ender.money/base/head.json')).json()) as { cursor: number };
  const at = `0x${head.cursor.toString(16)}`;
  const call = async (name: string, args: unknown[] = []) =>
    abi.decodeFunctionResult(name, await rpc('eth_call', [{ to: BASE_CONTRACT, data: abi.encodeFunctionData(name, args) }, at]))[0];
  let failed = false;
  const same = (what: string, r2: unknown, chain: unknown) => {
    console.log(`${what}: R2 ${r2}, contract ${chain}${r2 === chain ? '' : ' MISMATCH'}`);
    failed ||= r2 !== chain;
  };
  const rows = await load(0, () => { throw new Error('the check must not use the indexer'); });
  const tree = Number(await call('treeNumber'));
  const leaves = rows.commitments!.filter((r) => r.treeNumber === tree).map((r) => BigInt(r.hash as string));
  same(`leaves of tree ${tree}`, leaves.length, Number(await call('nextLeafIndex')));
  same('merkle root', rootOf(leaves), BigInt(await call('merkleRoot')));

  const newest = rows.nullifiers!.slice(-30);
  let spent = 0;
  for (const n of newest) if (await call('nullifiers', [n.treeNumber, n.nullifier])) spent++;
  same(`spent, of the newest ${newest.length} nullifiers`, newest.length, spent);

  const from = head.cursor - blocksBack;
  let nullifiers = 0;
  let unshields = 0;
  for (let f = from; f <= head.cursor; f += 1000) {
    const logs = await rpc('eth_getLogs', [{ address: BASE_CONTRACT, topics: [id('Action(address,(uint32,uint32,bool,bytes32)[])')], fromBlock: `0x${f.toString(16)}`, toBlock: `0x${Math.min(f + 999, head.cursor).toString(16)}` }]);
    for (const log of logs) for (const t of abi.parseLog(log)!.args.txconfigs) {
      nullifiers += Number(t.nullifiersCount);
      unshields += t.hasUnshield ? 1 : 0;
    }
  }
  const count = (k: string) => rows[k]!.filter((r) => Number(r.blockNumber) >= from).length;
  same(`nullifiers from block ${from}`, count('nullifiers'), nullifiers);
  same(`unshields from block ${from}`, count('unshields'), unshields);
  console.log(`full history: ${rows.commitments!.length} commitments, ${rows.nullifiers!.length} nullifiers, ${rows.unshields!.length} unshields`);
  process.exitCode = failed ? 1 : 0;
};
