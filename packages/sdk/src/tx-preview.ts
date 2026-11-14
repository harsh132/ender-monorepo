import { AbiCoder, Contract, Interface, JsonRpcProvider, formatUnits, getAddress, id } from 'ethers';

import { BUILT_IN_TOKENS, type NetworkInfo } from './networks';
import { providerFor } from './rpc';

/**
 * What a site's transaction would do, before the user says yes: Canon's `core/preview.ts`, with the
 * changes checked. The calls are simulated with `eth_simulateV1` on the network's RPCs (so through
 * the transport, Nox), with the transaction's own gas, fees and nonce. A change is only what a
 * balance shows: the network's currency from the node's own transfer logs (`traceTransfers`), a
 * token from its `balanceOf` before and after the calls, an NFT from its `ownerOf`. An event that a
 * contract emits proves nothing by itself. Advice only: the approval signs the transaction that the
 * request shows.
 */

export type PreviewCall = {
  to?: string | null;
  value?: string | bigint | null;
  data?: string | null;
  /** The transaction's own settings, so that the simulation runs as the transaction would. */
  gasLimit?: string | bigint | null;
  gasPrice?: string | bigint | null;
  maxFeePerGas?: string | bigint | null;
  maxPriorityFeePerGas?: string | bigint | null;
  nonce?: number | null;
};

export type TxPreview =
  | { status: 'pending' }
  | {
      status: 'done';
      /** False when no RPC could simulate it (the lines still describe the calls). */
      simulated: boolean;
      /** Whether every call would succeed; null when not simulated. */
      ok: boolean | null;
      /** One line for each call, from its calldata alone. */
      calls: string[];
      /**
       * What the sender's balances show after the calls (`in`: gets). Only the tokens that it could
       * check: the network's list, the calls' targets, and the contracts that log a Transfer.
       */
      changes: { text: string; in: boolean }[];
      /** `danger`: an unlimited allowance, an operator for all, an NFT's approval, a call that fails. */
      warnings: { text: string; danger: boolean }[];
    };

const TRANSFER = id('Transfer(address,address,uint256)');
const APPROVAL = id('Approval(address,address,uint256)');
const APPROVAL_FOR_ALL = id('ApprovalForAll(address,address,bool)');
/** Where nodes put the logs of the network's currency: 0xeeee… (anvil, older geth), 0xffff…fffe (EIP-7708). */
const NATIVE_LOG = new Set(['0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', '0xfffffffffffffffffffffffffffffffffffffffe']);
/** At or above this, an allowance is unlimited in practice (dapps send 2^256-1 or 2^160-1). */
const UNLIMITED = 2n ** 128n;
/** The sender of the balance reads: no account's nonce or balance is in their way. */
const READER = '0x0000000000000000000000000000000000000000';

const KNOWN = new Interface([
  'function transfer(address to, uint256 amount)',
  'function approve(address spender, uint256 amount)',
  'function transferFrom(address from, address to, uint256 amount)',
  'function increaseAllowance(address spender, uint256 amount)',
  'function setApprovalForAll(address operator, bool approved)',
  'function safeTransferFrom(address from, address to, uint256 tokenId)',
  'function deposit()',
  'function withdraw(uint256 amount)',
]);
const READS = new Interface(['function balanceOf(address) view returns (uint256)', 'function ownerOf(uint256) view returns (address)']);
const coder = AbiCoder.defaultAbiCoder();

const short = (address: string): string => {
  const a = getAddress(address);
  return `${a.slice(0, 6)}…${a.slice(-4)}`;
};

/** `listed`: on the network's list (its symbol can be shown as it is); else the contract's own claim. */
type Token = { symbol: string; decimals: number | null; listed: boolean; label: string };

/** A token's symbol and decimals: the network's list, else the contract's (no decimals: an NFT or an odd contract). */
const tokens = (n: NetworkInfo) => {
  const seen = new Map<string, Promise<Token>>();
  const native: Token = { symbol: n.nativeCurrency.symbol, decimals: n.nativeCurrency.decimals, listed: true, label: n.nativeCurrency.symbol };
  return (address: string): Promise<Token> => {
    const a = address.toLowerCase();
    if (NATIVE_LOG.has(a)) return Promise.resolve(native);
    let hit = seen.get(a);
    if (!hit) {
      const listed = BUILT_IN_TOKENS[n.chainId]?.find((t) => t.address === a);
      hit = listed
        ? Promise.resolve({ symbol: listed.symbol, decimals: listed.decimals, listed: true, label: listed.symbol })
        : (async () => {
            const provider = providerFor(n);
            try {
              const c = new Contract(a, ['function symbol() view returns (string)', 'function decimals() view returns (uint8)'], provider);
              const [symbol, decimals] = await Promise.all([
                (c.symbol!() as Promise<string>).then((s) => String(s).replace(/[^\x20-\x7e]/g, '').slice(0, 16)).catch(() => ''),
                (c.decimals!() as Promise<bigint>).then(Number).catch(() => null),
              ]);
              // A contract chooses its own symbol: shown with its address, and as not checked.
              return { symbol: symbol || short(a), decimals, listed: false, label: `${symbol || 'token'} (unverified ${short(a)})` };
            } finally {
              provider.destroy();
            }
          })();
      seen.set(a, hit);
    }
    return hit;
  };
};

const amount = (v: bigint, t: Token): string => {
  const abs = v < 0n ? -v : v;
  const n = t.decimals == null ? abs.toString() : formatUnits(abs, t.decimals).replace(/(\.\d{6})\d+$/, '$1').replace(/\.0$/, '');
  return `${n} ${t.label}`;
};

const topicAddress = (topic: string): string => `0x${topic.slice(26)}`.toLowerCase();

/** One line for a call, in words, from its calldata alone. */
const describe = async (token: (a: string) => Promise<Token>, native: Token, c: PreviewCall): Promise<string> => {
  const to = (c.to ?? '').toLowerCase();
  const value = BigInt(c.value ?? 0);
  if (!to) return 'Create a contract';
  const data = c.data ?? '0x';
  if (data === '0x' || data === '') return `Send ${amount(value, native)} to ${short(to)}`;
  let parsed: ReturnType<typeof KNOWN.parseTransaction> = null;
  try {
    parsed = KNOWN.parseTransaction({ data, value });
  } catch {
    parsed = null;
  }
  const plus = value > 0n ? ` with ${amount(value, native)}` : '';
  if (!parsed) return `Call ${data.slice(0, 10)} on ${short(to)}${plus}`;
  const t = await token(to);
  const a = parsed.args;
  // No decimals: an NFT collection (ERC-721), where the amount is a token's ID.
  const nft = t.decimals == null;
  switch (parsed.name) {
    case 'transfer':
      return nft ? `Transfer ${t.label} #${a[1]} to ${short(a[0])}` : `Transfer ${amount(a[1], t)} to ${short(a[0])}`;
    case 'transferFrom':
    case 'safeTransferFrom':
      return parsed.name === 'safeTransferFrom' || nft ? `Move ${t.label} #${a[2]} from ${short(a[0])} to ${short(a[1])}` : `Move ${amount(a[2], t)} from ${short(a[0])} to ${short(a[1])}`;
    case 'approve':
      if (nft) return `Allow ${short(a[0])} to move ${t.label} #${a[1]}`;
      return `Allow ${short(a[0])} to spend ${a[1] >= UNLIMITED ? `unlimited ${t.label}` : amount(a[1], t)}`;
    case 'increaseAllowance':
      return `Allow ${short(a[0])} to spend ${a[1] >= UNLIMITED ? `unlimited ${t.label}` : `${amount(a[1], t)} more`}`;
    case 'setApprovalForAll':
      return a[1] ? `Allow ${short(a[0])} to move all your ${t.label}` : `Remove ${short(a[0])}'s access to your ${t.label}`;
    case 'deposit':
      return `Wrap ${amount(value, native)} into ${t.label}`;
    case 'withdraw':
      return `Unwrap ${amount(a[0], t)}`;
  }
  return `Call ${parsed.name} on ${short(to)}${plus}`;
};

type Log = { address: string; topics: string[]; data: string };
type SimCall = { status: string; returnData?: string; logs?: Log[]; error?: { message?: string } };

/** `eth_simulateV1` on the network's RPCs, in order (an RPC without it: the next one). */
const simulateOn = async (n: NetworkInfo, calls: Record<string, unknown>[]): Promise<SimCall[]> => {
  const params = [{ blockStateCalls: [{ calls }], traceTransfers: true, validation: false }, 'latest'];
  let last: unknown;
  for (const url of n.rpcUrls) {
    const provider = new JsonRpcProvider(url, n.chainId, { staticNetwork: true, batchMaxCount: 1 });
    try {
      const result = (await provider.send('eth_simulateV1', params)) as { calls: SimCall[] }[];
      return result?.[0]?.calls ?? [];
    } catch (e) {
      last = e;
    } finally {
      provider.destroy();
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
};

const hex = (v: string | bigint | number | null | undefined): string | undefined => (v == null ? undefined : `0x${BigInt(v).toString(16)}`);

/** A call of the transaction, with its own settings. */
const asSimCall = (from: string, c: PreviewCall): Record<string, unknown> => {
  const out: Record<string, unknown> = { from, to: c.to ?? undefined, value: hex(c.value ?? 0), data: c.data ?? '0x' };
  if (c.gasLimit != null) out.gas = hex(c.gasLimit);
  if (c.maxFeePerGas != null) out.maxFeePerGas = hex(c.maxFeePerGas);
  if (c.maxPriorityFeePerGas != null) out.maxPriorityFeePerGas = hex(c.maxPriorityFeePerGas);
  if (c.gasPrice != null && c.maxFeePerGas == null) out.gasPrice = hex(c.gasPrice);
  if (c.nonce != null) out.nonce = hex(c.nonce);
  return out;
};

/** A read's answer: one word (a balance, an owner), or null when the contract had none. */
const word = (s: SimCall | undefined, type: 'uint256' | 'address'): bigint | string | null => {
  if (!s || s.status !== '0x1' || !s.returnData || s.returnData.length !== 66) return null;
  try {
    return coder.decode([type], s.returnData)[0] as bigint | string;
  } catch {
    return null;
  }
};

/** Simulates the calls in order, as `from`, on the network, and reads what they change for `from`. */
export const previewCalls = async (n: NetworkInfo, from: string, calls: PreviewCall[]): Promise<Extract<TxPreview, { status: 'done' }>> => {
  const me = from.toLowerCase();
  const token = tokens(n);
  const native: Token = { symbol: n.nativeCurrency.symbol, decimals: n.nativeCurrency.decimals, listed: true, label: n.nativeCurrency.symbol };
  const lines = await Promise.all(calls.map((c) => describe(token, native, c).catch(() => `Call on ${c.to ?? '?'}`)));
  const txCalls = calls.map((c) => asSimCall(from, c));
  try {
    // First the calls alone: which contracts log a token's moves for the sender.
    const first = await simulateOn(n, txCalls);
    const erc20 = new Set<string>([...(BUILT_IN_TOKENS[n.chainId] ?? []).map((t) => t.address)]);
    for (const c of calls) if (c.to && (c.data ?? '0x') !== '0x') erc20.add(c.to.toLowerCase());
    const nfts = new Map<string, { token: string; id: bigint }>();
    for (const s of first)
      for (const log of s.logs ?? []) {
        const at = log.address.toLowerCase();
        if (log.topics[0] !== TRANSFER || NATIVE_LOG.has(at)) continue;
        if (log.topics.length === 3) erc20.add(at);
        if (log.topics.length === 4 && (topicAddress(log.topics[1]!) === me || topicAddress(log.topics[2]!) === me)) nfts.set(`${at}:${BigInt(log.topics[3]!)}`, { token: at, id: BigInt(log.topics[3]!) });
      }
    // The sender's balances and the NFTs' owners, before (alone: a read runs the contract's code, which
    // could change what the calls find) and after the same calls.
    const reads = [
      ...[...erc20].map((t) => ({ from: READER, to: t, data: READS.encodeFunctionData('balanceOf', [from]) })),
      ...[...nfts.values()].map((x) => ({ from: READER, to: x.token, data: READS.encodeFunctionData('ownerOf', [x.id]) })),
    ];
    const [before, then] = await Promise.all([reads.length ? simulateOn(n, reads) : Promise.resolve([]), reads.length ? simulateOn(n, [...txCalls, ...reads]) : Promise.resolve([])]);
    const after = then.slice(txCalls.length);
    // Success, failures and events: the first run, of the calls alone.
    const done = first;

    const changes: { text: string; in: boolean }[] = [];
    const warnings: { text: string; danger: boolean }[] = [];
    // The network's currency: the node's own logs, of the calls that succeeded.
    let nativeNet = 0n;
    for (const s of done)
      for (const log of s.status === '0x1' ? (s.logs ?? []) : [])
        if (NATIVE_LOG.has(log.address.toLowerCase()) && log.topics[0] === TRANSFER && log.topics.length === 3) {
          const v = BigInt(log.data);
          if (topicAddress(log.topics[1]!) === me) nativeNet -= v;
          if (topicAddress(log.topics[2]!) === me) nativeNet += v;
        }
    if (nativeNet !== 0n) changes.push({ text: `${nativeNet > 0n ? '+' : '−'}${amount(nativeNet, native)}`, in: nativeNet > 0n });
    // Tokens: the balances before and after.
    const list = [...erc20];
    for (const [i, t] of list.entries()) {
      const a = word(before[i], 'uint256');
      const b = word(after[i], 'uint256');
      if (typeof a !== 'bigint' || typeof b !== 'bigint' || a === b) continue;
      const v = b - a;
      changes.push({ text: `${v > 0n ? '+' : '−'}${amount(v, await token(t))}`, in: v > 0n });
    }
    // NFTs: their owners before and after.
    for (const [j, x] of [...nfts.values()].entries()) {
      const a = word(before[list.length + j], 'address');
      const b = word(after[list.length + j], 'address');
      if (typeof a !== 'string' || typeof b !== 'string') continue;
      const had = a.toLowerCase() === me;
      const has = b.toLowerCase() === me;
      if (had !== has) changes.push({ text: `${has ? '+' : '−'}${(await token(x.token)).label} #${x.id}`, in: has });
    }
    // Permissions that the calls give: their events (a false one only adds a warning).
    for (const s of done)
      for (const log of s.status === '0x1' ? (s.logs ?? []) : []) {
        const at = log.address.toLowerCase();
        const [topic, a, b, c] = log.topics;
        if (topic === APPROVAL && log.topics.length === 3 && topicAddress(a!) === me && BigInt(log.data) >= UNLIMITED)
          warnings.push({ text: `Unlimited ${(await token(at)).label} allowance to ${short(topicAddress(b!))}`, danger: true });
        else if (topic === APPROVAL && log.topics.length === 4 && topicAddress(a!) === me && BigInt(b!) !== 0n)
          warnings.push({ text: `${short(topicAddress(b!))} can move ${(await token(at)).label} #${BigInt(c!)}`, danger: true });
        else if (topic === APPROVAL_FOR_ALL && log.topics.length === 3 && topicAddress(a!) === me && BigInt(log.data) !== 0n)
          warnings.push({ text: `${short(topicAddress(b!))} can move all your ${(await token(at)).label}`, danger: true });
      }
    // A call that fails: named; the others' changes stay (each call's state is its own).
    const failed = done.map((s, i) => ({ s, i })).filter(({ s }) => s.status !== '0x1');
    for (const { s, i } of failed.reverse())
      warnings.unshift({ text: `${calls.length > 1 ? `Call ${i + 1} would fail` : 'Would fail'}${s.error?.message ? `: ${s.error.message.slice(0, 160)}` : ''}`, danger: true });
    return { status: 'done', simulated: true, ok: failed.length === 0 && done.length === calls.length, calls: lines, changes, warnings };
  } catch (e) {
    return { status: 'done', simulated: false, ok: null, calls: lines, changes: [], warnings: [{ text: `Could not simulate: ${(e instanceof Error ? e.message : String(e)).slice(0, 120)}`, danger: false }] };
  }
};
