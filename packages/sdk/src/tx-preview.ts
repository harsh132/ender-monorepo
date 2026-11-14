import { Contract, Interface, JsonRpcProvider, formatUnits, getAddress, id } from 'ethers';

import { BUILT_IN_TOKENS, type NetworkInfo } from './networks';
import { providerFor } from './rpc';

/**
 * What a site's transaction would do, before the user says yes: Canon's `core/preview.ts`. The calls
 * are simulated with `eth_simulateV1` (`traceTransfers`: the network's currency moves show as Transfer
 * logs) on the network's RPCs, so through the transport (Nox). Advice only: the approval signs the
 * transaction that the request shows.
 */

export type PreviewCall = { to?: string | null; value?: string | bigint | null; data?: string | null };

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
      /** What the sender gets (`in`) or gives. */
      changes: { text: string; in: boolean }[];
      /** `danger`: an unlimited allowance, an operator for all of a collection, a call that fails. */
      warnings: { text: string; danger: boolean }[];
    };

const TRANSFER = id('Transfer(address,address,uint256)');
const APPROVAL = id('Approval(address,address,uint256)');
const APPROVAL_FOR_ALL = id('ApprovalForAll(address,address,bool)');
// WETH9 mints and burns with its own events, not Transfer.
const DEPOSIT = id('Deposit(address,uint256)');
const WITHDRAWAL = id('Withdrawal(address,uint256)');
/** Where nodes put the logs of the network's currency: 0xeeee… (anvil, older geth), 0xffff…fffe (EIP-7708). */
const NATIVE_LOG = new Set(['0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', '0xfffffffffffffffffffffffffffffffffffffffe']);
/** At or above this, an allowance is unlimited in practice (dapps send 2^256-1 or 2^160-1). */
const UNLIMITED = 2n ** 128n;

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

const short = (address: string): string => {
  const a = getAddress(address);
  return `${a.slice(0, 6)}…${a.slice(-4)}`;
};

type Token = { symbol: string; decimals: number | null };

/** A token's symbol and decimals: the network's list, else the contract's (no decimals: an NFT or an odd contract). */
const tokens = (n: NetworkInfo) => {
  const seen = new Map<string, Promise<Token>>();
  const native: Token = { symbol: n.nativeCurrency.symbol, decimals: n.nativeCurrency.decimals };
  return (address: string): Promise<Token> => {
    const a = address.toLowerCase();
    if (NATIVE_LOG.has(a)) return Promise.resolve(native);
    let hit = seen.get(a);
    if (!hit) {
      const listed = BUILT_IN_TOKENS[n.chainId]?.find((t) => t.address === a);
      hit = listed
        ? Promise.resolve({ symbol: listed.symbol, decimals: listed.decimals })
        : (async () => {
            const provider = providerFor(n);
            try {
              const c = new Contract(a, ['function symbol() view returns (string)', 'function decimals() view returns (uint8)'], provider);
              const [symbol, decimals] = await Promise.all([
                (c.symbol!() as Promise<string>).catch(() => short(a)),
                (c.decimals!() as Promise<bigint>).then(Number).catch(() => null),
              ]);
              return { symbol: String(symbol).slice(0, 16), decimals };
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
  return `${n} ${t.symbol}`;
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
  switch (parsed.name) {
    case 'transfer':
      return `Transfer ${amount(a[1], t)} to ${short(a[0])}`;
    case 'transferFrom':
    case 'safeTransferFrom':
      return parsed.name === 'safeTransferFrom' || t.decimals == null
        ? `Move ${t.symbol} #${a[2]} from ${short(a[0])} to ${short(a[1])}`
        : `Move ${amount(a[2], t)} from ${short(a[0])} to ${short(a[1])}`;
    case 'approve':
    case 'increaseAllowance':
      return `Allow ${short(a[0])} to spend ${a[1] >= UNLIMITED ? `unlimited ${t.symbol}` : amount(a[1], t)}`;
    case 'setApprovalForAll':
      return a[1] ? `Allow ${short(a[0])} to move all your ${t.symbol}` : `Remove ${short(a[0])}'s access to your ${t.symbol}`;
    case 'deposit':
      return `Wrap ${amount(value, native)} into ${t.symbol}`;
    case 'withdraw':
      return `Unwrap ${amount(a[0], t)}`;
  }
  return `Call ${parsed.name} on ${short(to)}${plus}`;
};

type SimCall = { status: string; logs?: { address: string; topics: string[]; data: string }[]; error?: { message?: string } };

/** `eth_simulateV1` on the network's RPCs, in order (an RPC without it: the next one). */
const simulateOn = async (n: NetworkInfo, params: unknown[]): Promise<{ calls: SimCall[] }[]> => {
  let last: unknown;
  for (const url of n.rpcUrls) {
    const provider = new JsonRpcProvider(url, n.chainId, { staticNetwork: true, batchMaxCount: 1 });
    try {
      return await provider.send('eth_simulateV1', params);
    } catch (e) {
      last = e;
    } finally {
      provider.destroy();
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
};

/** Simulates the calls in order, as `from`, on the network, and reads what they change for `from`. */
export const previewCalls = async (n: NetworkInfo, from: string, calls: PreviewCall[]): Promise<Extract<TxPreview, { status: 'done' }>> => {
  const me = from.toLowerCase();
  const token = tokens(n);
  const native: Token = { symbol: n.nativeCurrency.symbol, decimals: n.nativeCurrency.decimals };
  const hex = (v: PreviewCall['value']) => `0x${BigInt(v ?? 0).toString(16)}`;
  const lines = await Promise.all(calls.map((c) => describe(token, native, c).catch(() => `Call on ${c.to ?? '?'}`)));
  const warnings: { text: string; danger: boolean }[] = [];
  let result: { calls: SimCall[] }[];
  try {
    result = await simulateOn(n, [
      {
        blockStateCalls: [{ calls: calls.map((c) => ({ from, to: c.to ?? undefined, value: hex(c.value), data: c.data ?? '0x' })) }],
        traceTransfers: true,
        validation: false,
      },
      'latest',
    ]);
  } catch (e) {
    return { status: 'done', simulated: false, ok: null, calls: lines, changes: [], warnings: [{ text: `Could not simulate: ${(e instanceof Error ? e.message : String(e)).slice(0, 120)}`, danger: false }] };
  }
  const sims = result?.[0]?.calls ?? [];
  const failed = sims.find((s) => s.status !== '0x1');
  const net = new Map<string, bigint>();
  const nfts: { token: string; id: bigint; in: boolean }[] = [];
  for (const s of failed ? [] : sims) {
    for (const log of s.logs ?? []) {
      const at = log.address.toLowerCase();
      const [topic, a, b, c] = log.topics;
      if (topic === TRANSFER && log.topics.length === 3) {
        const v = BigInt(log.data);
        if (topicAddress(a!) === me) net.set(at, (net.get(at) ?? 0n) - v);
        if (topicAddress(b!) === me) net.set(at, (net.get(at) ?? 0n) + v);
      } else if ((topic === DEPOSIT || topic === WITHDRAWAL) && log.topics.length === 2 && topicAddress(a!) === me) {
        const v = BigInt(log.data);
        net.set(at, (net.get(at) ?? 0n) + (topic === DEPOSIT ? v : -v));
      } else if (topic === TRANSFER && log.topics.length === 4) {
        if (topicAddress(a!) === me) nfts.push({ token: at, id: BigInt(c!), in: false });
        if (topicAddress(b!) === me) nfts.push({ token: at, id: BigInt(c!), in: true });
      } else if (topic === APPROVAL && log.topics.length === 3 && topicAddress(a!) === me) {
        if (BigInt(log.data) >= UNLIMITED) warnings.push({ text: `Unlimited ${(await token(at)).symbol} allowance to ${short(topicAddress(b!))}`, danger: true });
      } else if (topic === APPROVAL_FOR_ALL && log.topics.length === 3 && topicAddress(a!) === me && BigInt(log.data) !== 0n) {
        warnings.push({ text: `${short(topicAddress(b!))} can move all your ${(await token(at)).symbol}`, danger: true });
      }
    }
  }
  const changes: { text: string; in: boolean }[] = [];
  for (const [at, v] of net) {
    if (v === 0n) continue;
    changes.push({ text: `${v > 0n ? '+' : '−'}${amount(v, await token(at))}`, in: v > 0n });
  }
  for (const x of nfts) changes.push({ text: `${x.in ? '+' : '−'}${(await token(x.token)).symbol} #${x.id}`, in: x.in });
  if (failed) warnings.unshift({ text: `Would fail${failed.error?.message ? `: ${failed.error.message.slice(0, 160)}` : ''}`, danger: true });
  return { status: 'done', simulated: true, ok: !failed, calls: lines, changes, warnings };
};
