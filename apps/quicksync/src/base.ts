/**
 * Base's rows, from the chain: RAILGUN has no Squid for Base, and its Base indexer was down when
 * this was written (2026-12-11). The logs of the RAILGUN contract become rows in the shapes that
 * RAILGUN's own code gives its V2 formatters (`projectBlocks` in the wallet SDK's
 * `quick-sync-events-rainder-v2.js`). There are no TXID rows: RAILGUN has no TXID source for Base.
 */
import { AbiCoder, Interface, id as topicOf, keccak256 } from 'ethers';
import { poseidon3 } from 'poseidon-lite/poseidon3';

export type Log = { blockNumber: string; logIndex: string; transactionHash: string; topics: string[]; data: string; blockTimestamp?: string };
export type BaseRow = { k: 'commitments' | 'nullifiers' | 'unshields'; b: number; row: { id: string; blockNumber: string } & Record<string, unknown> };

export const BASE_CONTRACT = '0x0047d1F97674614189E80566575FB615788AcF25';

const TOKEN = 'tuple(uint8 tokenType, address tokenAddress, uint256 tokenSubID)';
const PREIMAGE = `tuple(bytes32 npk, ${TOKEN} token, uint120 value)`;
const iface = new Interface([
  `event Shield(uint256 treeNumber, uint256 startPosition, ${PREIMAGE}[] commitments, tuple(bytes32[3] encryptedBundle, bytes32 shieldKey)[] shieldCiphertext, uint256[] fees)`,
  'event Transact(uint256 treeNumber, uint256 startPosition, bytes32[] hash, tuple(bytes32[4] ciphertext, bytes32 blindedSenderViewingKey, bytes32 blindedReceiverViewingKey, bytes annotationData, bytes memo)[] ciphertext)',
  `event Unshield(address to, ${TOKEN} token, uint256 amount, uint256 fee)`,
  'event Nullified(uint16 treeNumber, bytes32[] nullifier)',
]);
/** The contract's other events. `Action` is the TXID data, which the engine reads itself. An event that is not known stops the run. */
const NOT_HISTORY = new Set([
  'Action(address,(uint32,uint32,bool,bytes32)[])', 'Initialized(uint8)', 'OwnershipTransferred(address,address)', 'TreasuryChange(address)', 'FeeChange(uint256,uint256,uint256)',
  'AddToBlocklist(address)', 'RemoveFromBlocklist(address)', 'ProxyUpgrade(address,address)', 'ProxyOwnershipTransfer(address,address)', 'ProxyPause()', 'ProxyUnpause()',
  'VerifyingKeySet(uint256,uint256,(string,(uint256,uint256),(uint256[2],uint256[2]),(uint256[2],uint256[2]),(uint256[2],uint256[2]),(uint256,uint256)[]))',
].map(topicOf));

const SNARK_PRIME = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const TOKEN_TYPES = ['ERC20', 'ERC721', 'ERC1155'];

/** Free RPCs, each with the most blocks of one `eth_getLogs`. publicnode keeps about the newest 13 million blocks. */
export const RPCS: [url: string, span: number][] = [
  ['https://base-rpc.publicnode.com', 50000],
  ['https://base.gateway.tenderly.co', 1000],
  ['https://rpc.sentio.xyz/base', 1000],
  ['https://base.api.pocket.network', 1000],
  ['https://8453.rpc.thirdweb.com', 1000],
  ['https://base.drpc.org', 100],
];

const rpc = async <T>(url: string, method: string, params: unknown[]): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(20000) });
      const body = (await res.json()) as { result?: T; error?: unknown };
      if (body.result == null) throw new Error(`${new URL(url).host} ${method}: ${JSON.stringify(body.error ?? res.status)}`);
      return body.result;
    } catch (err) {
      if (attempt === 3) throw err;
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
};

/** The newest final block: its data is on Ethereum, and it does not change. */
export const finalBlock = async () => {
  for (const [url] of RPCS) {
    try {
      return Number((await rpc<{ number: string }>(url, 'eth_getBlockByNumber', ['finalized', false])).number);
    } catch (err) {
      console.warn(String(err));
    }
  }
  throw new Error('no Base RPC gave the final block');
};

/**
 * The contract's logs from `from` to `to`, in chain order, as `agree` RPCs give them. One RPC can
 * leave out a log and say nothing, and the engine reads no block again before its last commitment:
 * so the cron takes two, which must give the same logs.
 */
export const logsOf = async (from: number, to: number, agree = 2, rpcs = RPCS): Promise<Log[]> => {
  const hex = (n: number) => `0x${n.toString(16)}`;
  const order = (a: Log, b: Log) => Number(a.blockNumber) - Number(b.blockNumber) || Number(a.logIndex) - Number(b.logIndex);
  const key = (logs: Log[]) => JSON.stringify(logs.map((l) => [l.transactionHash, Number(l.logIndex), l.topics, l.data]));
  const answers: Log[][] = [];
  const hosts: string[] = [];
  for (const [url, span] of rpcs) {
    try {
      const logs: Log[] = [];
      for (let f = from; f <= to; f += span) {
        logs.push(...(await rpc<Log[]>(url, 'eth_getLogs', [{ address: BASE_CONTRACT, fromBlock: hex(f), toBlock: hex(Math.min(f + span - 1, to)) }])));
      }
      answers.push(logs.sort(order));
      hosts.push(new URL(url).host);
    } catch (err) {
      console.warn(String(err));
    }
    if (answers.length === agree) break;
  }
  if (answers.length < agree) throw new Error(`Base blocks ${from}-${to}: ${answers.length} of ${agree} RPCs gave the logs`);
  if (answers.some((a) => key(a) !== key(answers[0]!))) throw new Error(`Base blocks ${from}-${to}: ${hosts.join(' and ')} do not agree`);
  return answers[0]!;
};

/** The contract's logs, in chain order, as rows. Commitment positions must have no gap between `logs`. */
export const rowsOf = (logs: Log[]): BaseRow[] => {
  const out: BaseRow[] = [];
  let next: { tree: number; position: number } | undefined;
  for (const log of logs) {
    if (NOT_HISTORY.has(log.topics[0]!)) continue;
    const event = iface.parseLog(log);
    if (!event) throw new Error(`unknown event ${log.topics[0]} in ${log.transactionHash}`);
    const a = event.args;
    const b = Number(log.blockNumber);
    const ts = Number(log.blockTimestamp);
    if (!ts) throw new Error(`no timestamp in a log of block ${b}`);
    const at = { blockNumber: String(b), blockTimestamp: String(ts), transactionHash: log.transactionHash };
    const put = (k: BaseRow['k'], row: { id: string } & Record<string, unknown>) => out.push({ k, b, row: { ...at, ...row } });
    const token = (t: { tokenType: bigint; tokenAddress: string; tokenSubID: bigint }) => {
      const tokenType = TOKEN_TYPES[Number(t.tokenType)];
      if (!tokenType) throw new Error(`token type ${t.tokenType} in ${log.transactionHash}`);
      return { tokenAddress: t.tokenAddress.toLowerCase(), tokenType, tokenSubID: String(t.tokenSubID) };
    };
    const leaf = (i: number, hash: bigint, row: Record<string, unknown>) => {
      const treeNumber = Number(a.treeNumber);
      const start = Number(a.startPosition);
      const treePosition = start + i;
      if (next && (treeNumber === next.tree ? treePosition !== next.position : treeNumber !== next.tree + 1 || treePosition !== 0)) {
        throw new Error(`commitment gap: tree ${treeNumber} position ${treePosition} after ${next.tree}:${next.position - 1}`);
      }
      next = { tree: treeNumber, position: treePosition + 1 };
      put('commitments', { id: `${treeNumber}-${treePosition}`, treeNumber, treePosition, batchStartTreePosition: start, hash: String(hash), ...row });
    };
    if (event.name === 'Shield') {
      for (const [i, c] of [...a.commitments].entries()) {
        const t = token(c.token);
        // The event has no hash of a shield's note: it is Poseidon(npk, token, value), as in the contract.
        const tokenHash = t.tokenType === 'ERC20'
          ? BigInt(t.tokenAddress)
          : BigInt(keccak256(AbiCoder.defaultAbiCoder().encode(['uint256', 'address', 'uint256'], [c.token.tokenType, t.tokenAddress, t.tokenSubID]))) % SNARK_PRIME;
        leaf(i, poseidon3([BigInt(c.npk), tokenHash, c.value]), {
          commitmentType: 'ShieldCommitment',
          preimage: { npk: c.npk, value: String(c.value), token: t },
          encryptedBundle: [...a.shieldCiphertext[i].encryptedBundle],
          shieldKey: a.shieldCiphertext[i].shieldKey,
          fee: String(a.fees[i]),
        });
      }
    } else if (event.name === 'Transact') {
      for (const [i, hash] of [...a.hash].entries()) {
        const c = a.ciphertext[i];
        const [ivTag, ...data] = [...c.ciphertext] as string[];
        leaf(i, BigInt(hash), {
          commitmentType: 'TransactCommitment',
          ciphertext: {
            ciphertext: { iv: ivTag!.slice(0, 34), tag: `0x${ivTag!.slice(34)}`, data },
            blindedSenderViewingKey: c.blindedSenderViewingKey,
            blindedReceiverViewingKey: c.blindedReceiverViewingKey,
            annotationData: c.annotationData,
            memo: c.memo,
          },
        });
      }
    } else if (event.name === 'Nullified') {
      for (const [i, nullifier] of [...a.nullifier].entries()) {
        put('nullifiers', { id: `${log.transactionHash}-${Number(log.logIndex)}-${i}`, treeNumber: Number(a.treeNumber), nullifier });
      }
    } else {
      put('unshields', {
        id: `${log.transactionHash}-${Number(log.logIndex)}`,
        to: a.to.toLowerCase(), token: token(a.token), amount: String(a.amount), fee: String(a.fee), eventLogIndex: String(Number(log.logIndex)),
      });
    }
  }
  return out;
};
