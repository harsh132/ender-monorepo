import { AbiCoder, Interface, JsonRpcProvider, getAddress, hexlify, keccak256, randomBytes, toQuantity, type Authorization } from 'ethers';

import type { AccountsService } from './accounts';
import { ENTRY_POINT_V09, SIMPLE_7702_ACCOUNT, SIMPLE_7702_ACCOUNT_CODE_HASH, delegationOf, designator, type Delegation } from './eip7702';
import type { NetworkInfo, NetworksState } from './networks';
import type { Store } from './ports';
import { providerFor } from './rpc';
import { SendError, fees, mapError, type SendPreview } from './send';

export { SIMPLE_7702_ACCOUNT, delegationOf, type Delegation } from './eip7702';

/**
 * Batches: calls that a public address makes in one transaction, all or none (Ender's
 * `src/lib/aa/`, with no bundler and no paymaster: the address sends and pays its own transaction).
 * The address is an EIP-7702 account of Simple7702Account (v0.9, the same address and code on each
 * network): the transaction goes to the address itself, with `executeBatch(calls)`, which only the
 * account itself or the EntryPoint may call. Each batch is a type 4 transaction with a new
 * authorization to Simple7702Account (the send signs it with the transaction's nonce + 1): the
 * calls run on that code whatever happened to the address since the preview. An address with
 * other code (another delegation, a contract) is refused, at the preview and at the send. A
 * delegation stays on chain (the address has code from then on), so the wallet asks for one only
 * for a batch.
 */

export type BatchCall = { to: string; data?: string | null; value?: string | bigint | null };

export type BatchDraft = {
  network: string;
  /** The HD index of the address that makes the calls and pays the gas. */
  from: number;
  calls: BatchCall[];
};

export type BatchService = {
  /** The address's delegation on the network now. */
  delegation(network: string, from: number): Promise<Delegation>;
  /** The batch as one transaction, for `send.send`. Throws a `SendError`. */
  preview(draft: BatchDraft): Promise<SendPreview>;
};

const ACCOUNT = new Interface(['function executeBatch((address target, uint256 value, bytes data)[] calls)', 'function entryPoint() view returns (address)']);
/** Code that reverts (PUSH1 0, PUSH1 0, REVERT): an estimate that applies it as an override fails. */
const REVERTS = '0x60006000fd';
/** The gas of one authorization (EIP-7702's PER_EMPTY_ACCOUNT_COST): the least that the estimate adds for it. */
const AUTHORIZATION_GAS = 25_000n;
/** An estimate's nonce for the address is above this: the authorization signed for it is of no use on the chain. */
const UNREACHABLE_NONCE = 1n << 62n;

/** What signs the estimate's authorization: the address's own key. */
export type Authorizer = { address: string; authorize(auth: { address: string; nonce: bigint; chainId: bigint }): Promise<Authorization> };

/**
 * The batch's gas, on the network's RPCs in turn: `eth_estimateGas` with the address's code set to
 * the delegation (a state override), and the authorization's gas. An RPC must show first that it
 * applies the override, for a call (`entryPoint()` on the address answers EntryPoint v0.9 only on the
 * account's code) and for an estimate (code that reverts makes it fail). One that ignores it would
 * estimate a call to an address with no code, far too little for the batch.
 *
 * The authorization's gas is the network's own: the transaction is estimated again as it is sent,
 * type 4 with an authorization that the address signs, at a nonce of the address that a nonce
 * override sets above 2^62 (the chain never reaches it, so the signature is of no use there). On
 * Sepolia on 2026-11-14, a new delegation cost about 43,000 gas, not EIP-7702's 25,000: a batch with
 * a small estimate ran out of gas. That estimate counts only when the RPC shows that it runs the
 * authorization (the same estimate of a call to code that reverts must fail), and when it is above
 * the one with the override: an RPC that drops the nonce override does not apply the
 * authorization, and estimates a call to an address with no code. An RPC whose type 4 estimate
 * fails or does not count gives way to the next one; with none, no batch (a fixed price of the
 * authorization is what ran out of gas). The gas is at least the estimate with the override and 25,000.
 */
const estimateAsDelegated = async (n: NetworkInfo, tx: { from: string; to: string; data: string; value: string }, signer: Authorizer): Promise<bigint> => {
  const override = { [tx.from]: { code: designator(SIMPLE_7702_ACCOUNT) } };
  let last: unknown = new Error('No RPC of this network takes a state override, which a batch needs for its estimate.');
  const noAuthorization = new Error('No RPC of this network estimates a batch with its authorization (type 4), which its gas needs.');
  for (const url of n.rpcUrls) {
    const p = new JsonRpcProvider(url, n.chainId, { staticNetwork: true, batchMaxCount: 1 });
    try {
      const probe = (await p.send('eth_call', [{ from: tx.from, to: tx.from, data: ACCOUNT.encodeFunctionData('entryPoint') }, 'latest', override])) as string;
      const entry = probe.length === 66 ? (AbiCoder.defaultAbiCoder().decode(['address'], probe)[0] as string) : null;
      if (entry !== ENTRY_POINT_V09) continue;
      // And for an estimate (an RPC can take the override for a call and not for an estimate): with
      // code that always reverts, the estimate must fail.
      const ignores = await p.send('eth_estimateGas', [{ from: tx.from, to: tx.from, data: '0x' }, 'latest', { [tx.from]: { code: REVERTS } }]).then(
        () => true,
        () => false,
      );
      if (ignores) continue;
      const delegated = BigInt((await p.send('eth_estimateGas', [tx, 'latest', override])) as string);
      /** A type 4 estimate of `data`, with an authorization at a nonce that the override makes valid; null when it fails. */
      const asSent = async (data: string, more: Record<string, { code: string }> = {}): Promise<bigint | null> => {
        const nonce = UNREACHABLE_NONCE + BigInt(hexlify(randomBytes(7)));
        // The sender takes its nonce first: the authorization's is the next one.
        const a = await signer.authorize({ address: SIMPLE_7702_ACCOUNT, nonce: nonce + 1n, chainId: BigInt(n.chainId) });
        const authorization = { chainId: toQuantity(a.chainId), address: a.address, nonce: toQuantity(a.nonce), yParity: toQuantity(a.signature.yParity), r: a.signature.r, s: a.signature.s };
        return p.send('eth_estimateGas', [{ ...tx, data, type: '0x4', authorizationList: [authorization] }, 'latest', { [tx.from]: { nonce: toQuantity(nonce) }, ...more }]).then(
          (v: string) => BigInt(v),
          () => null,
        );
      };
      // The RPC must show that it runs the authorization: a call to code that reverts fails only on
      // the account's code (with no code at the address, the transaction does nothing, and succeeds).
      const reverter = getAddress(hexlify(randomBytes(20)));
      const runs = (await asSent(ACCOUNT.encodeFunctionData('executeBatch', [[[reverter, 0n, '0x']]]), { [reverter]: { code: REVERTS } })) === null;
      const sent = runs ? await asSent(tx.data) : null;
      if (sent === null || sent <= delegated) {
        last = noAuthorization;
        continue;
      }
      return sent > delegated + AUTHORIZATION_GAS ? sent : delegated + AUTHORIZATION_GAS;
    } catch (e) {
      last = e;
    } finally {
      p.destroy();
    }
  }
  throw last;
};

/** A batch as one transaction to the address itself, priced: what the preview shows and the send signs. */
export type PricedBatch = {
  calls: { to: string; value: bigint; data: string }[];
  /** `executeBatch(calls)`. */
  data: string;
  /** What the calls send in all, from the address's balance (the transaction itself sends none). */
  value: bigint;
  gasLimit: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  maxFee: bigint;
  /** The address's code before: `none` (this batch delegates it) or `ours`. */
  delegation: 'none' | 'ours';
};

/**
 * The calls of `signer`'s address on `n` as one batch, checked and priced (the signer signs the estimate's authorization). Throws a `SendError` for a
 * refusal (a bad call, no Simple7702Account, other code at the address, not enough funds), and the
 * RPC's own error for a call that fails in the estimate.
 */
export const priceBatch = async (n: NetworkInfo, signer: Authorizer, given: BatchCall[]): Promise<PricedBatch> => {
  const fromAddress = signer.address;
  if (!given.length) throw new SendError('A batch needs at least one call.', 'invalid');
  const calls = given.map((c) => {
    let to: string;
    try {
      to = getAddress(c.to);
    } catch {
      throw new SendError(`Not an address: ${String(c.to).slice(0, 60)}`, 'invalid');
    }
    const value = BigInt(c.value ?? 0);
    if (value < 0n) throw new SendError('A call cannot send less than nothing.', 'invalid');
    return { to, value, data: c.data ?? '0x' };
  });
  const data = ACCOUNT.encodeFunctionData('executeBatch', [calls.map((c) => [c.to, c.value, c.data])]);
  const value = calls.reduce((sum, c) => sum + c.value, 0n);
  const provider = providerFor(n);
  try {
    const [account, own] = await Promise.all([provider.getCode(SIMPLE_7702_ACCOUNT), provider.getCode(fromAddress)]);
    // An address with no code, or other code, there: a delegation to it would do nothing, or something else.
    if (keccak256(account) !== SIMPLE_7702_ACCOUNT_CODE_HASH) throw new SendError(`Simple7702Account is not on ${n.shortName}: no batch runs there.`, 'invalid');
    const delegation = delegationOf(own);
    if (delegation === 'foreign') throw new SendError('This address delegates to a contract that this wallet did not set. Clear that delegation first.', 'invalid');
    if (delegation === 'contract') throw new SendError('This address has contract code: nothing can be signed for it safely.', 'invalid');
    const [f, balance] = await Promise.all([fees(provider), provider.getBalance(fromAddress)]);
    if (f.maxFeePerGas == null) throw new SendError('This network has no EIP-1559 fees: a batch needs EIP-7702.', 'invalid');
    // Before the estimate: calls that send more than the balance fail there with a vaguer message.
    const short = new SendError(`There is not enough ${n.nativeCurrency.symbol} for the calls and the network fee.`, 'insufficient-funds');
    if (balance < value) throw short;
    // The account's own calls, as if the address delegated already; the values leave the
    // address's balance, so the transaction itself sends none.
    const estimate = await estimateAsDelegated(n, { from: fromAddress, to: fromAddress, data, value: '0x0' }, signer);
    // 20% more, as for a payment.
    const gasLimit = (estimate * 120n) / 100n;
    const maxFee = gasLimit * f.maxFeePerGas;
    if (balance < value + maxFee) throw short;
    return { calls, data, value, gasLimit, maxFeePerGas: f.maxFeePerGas, maxPriorityFeePerGas: f.maxPriorityFeePerGas!, maxFee, delegation };
  } finally {
    provider.destroy();
  }
};

export const createBatch = ({ networks, accounts }: { networks: Store<NetworksState>; accounts: Pick<AccountsService, 'signer'> }): BatchService => {
  const network = (key: string) => {
    if (networks.getState().phase !== 'ready') throw new SendError('The network list is not open yet.', 'invalid');
    const n = networks.getState().networks.find((m) => m.key === key);
    if (!n) throw new SendError('That network is not in the list.', 'invalid');
    return n;
  };
  return {
    delegation: async (key, from) => {
      const n = network(key);
      const provider = providerFor(n);
      try {
        return delegationOf(await provider.getCode(accounts.signer(from).address));
      } finally {
        provider.destroy();
      }
    },
    preview: async (draft) => {
      const n = network(draft.network);
      const fromAddress = accounts.signer(draft.from).address;
      try {
        const b = await priceBatch(n, accounts.signer(draft.from), draft.calls);
        return {
          kind: 'batch',
          network: n.key,
          chainId: n.chainId,
          from: draft.from,
          fromAddress: fromAddress.toLowerCase(),
          to: fromAddress,
          token: null,
          symbol: n.nativeCurrency.symbol,
          builtIn: true,
          decimals: n.nativeCurrency.decimals,
          amount: b.value.toString(),
          gasLimit: b.gasLimit.toString(),
          maxFeePerGas: b.maxFeePerGas.toString(),
          maxPriorityFeePerGas: b.maxPriorityFeePerGas.toString(),
          gasPrice: null,
          maxFee: b.maxFee.toString(),
          call: { to: fromAddress, data: b.data, value: '0', delegateTo: SIMPLE_7702_ACCOUNT },
          railgunFee: null,
          spend: null,
        };
      } catch (e) {
        throw mapError(e);
      }
    },
  };
};
