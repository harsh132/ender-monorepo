import { Interface, JsonRpcProvider, concat, getAddress } from 'ethers';

import type { AccountsService } from './accounts';
import type { NetworkInfo, NetworksState } from './networks';
import type { Store } from './ports';
import { providerFor } from './rpc';
import { SendError, fees, mapError, type SendPreview } from './send';

/**
 * Batches: calls that a public address makes in one transaction, all or none (Ender's
 * `src/lib/aa/`, with no bundler and no paymaster: the address sends and pays its own transaction).
 * The address is an EIP-7702 account of Simple7702Account (v0.9, the same address on each network):
 * the transaction goes to the address itself, with `executeBatch(calls)`, which only the account
 * itself or the EntryPoint may call. An address with no code delegates in the same transaction
 * (type 4; the send signs the authorization with the transaction's nonce + 1); one that delegates
 * to Simple7702Account already sends a plain transaction; one with other code is refused. A
 * delegation stays on chain (the address has code from then on), so the wallet asks for one only
 * for a batch.
 */

/** Simple7702Account, built against EntryPoint v0.9; read on Ethereum, Arbitrum, Polygon and Sepolia on 2026-11-14. */
export const SIMPLE_7702_ACCOUNT = '0xa46cc63eBF4Bd77888AA327837d20b23A63a56B5';

/** What an address's code says: no code, a delegation to Simple7702Account, another delegation, or a contract. */
export type Delegation = 'none' | 'ours' | 'foreign' | 'contract';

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

const ACCOUNT = new Interface(['function executeBatch((address target, uint256 value, bytes data)[] calls)']);
/** The gas of one authorization (EIP-7702's PER_EMPTY_ACCOUNT_COST): the estimate below does not have it. */
const AUTHORIZATION_GAS = 25_000n;

/** The code of an address that delegates to `delegate` (EIP-7702's designator). */
const designator = (delegate: string): string => concat(['0xef0100', delegate]).toLowerCase();

export const delegationOf = (code: string): Delegation => {
  const c = code.toLowerCase();
  if (c === '0x') return 'none';
  if (c === designator(SIMPLE_7702_ACCOUNT)) return 'ours';
  return c.startsWith('0xef0100') && c.length === 48 ? 'foreign' : 'contract';
};

/** `eth_estimateGas` with the address's code set to the delegation (a state override), on the network's RPCs in turn. */
const estimateAsDelegated = async (n: NetworkInfo, tx: { from: string; to: string; data: string; value: string }): Promise<bigint> => {
  let last: unknown = new Error('The network has no RPC.');
  for (const url of n.rpcUrls) {
    const p = new JsonRpcProvider(url, n.chainId, { staticNetwork: true, batchMaxCount: 1 });
    try {
      return BigInt((await p.send('eth_estimateGas', [tx, 'latest', { [tx.from]: { code: designator(SIMPLE_7702_ACCOUNT) } }])) as string);
    } catch (e) {
      last = e;
    } finally {
      p.destroy();
    }
  }
  throw last;
};

export const createBatch = ({
  networks,
  accounts,
}: {
  networks: Store<NetworksState>;
  accounts: Pick<AccountsService, 'signer'>;
}): BatchService => {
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
      if (!draft.calls.length) throw new SendError('A batch needs at least one call.', 'invalid');
      const calls = draft.calls.map((c) => {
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
      const fromAddress = accounts.signer(draft.from).address;
      const data = ACCOUNT.encodeFunctionData('executeBatch', [calls.map((c) => [c.to, c.value, c.data])]);
      const value = calls.reduce((sum, c) => sum + c.value, 0n);
      const provider = providerFor(n);
      try {
        const state = delegationOf(await provider.getCode(fromAddress));
        if (state === 'foreign') throw new SendError('This address delegates to a contract that this wallet did not set. Clear that delegation first.', 'invalid');
        if (state === 'contract') throw new SendError('This address has contract code: nothing can be signed for it safely.', 'invalid');
        const [f, balance] = await Promise.all([fees(provider), provider.getBalance(fromAddress)]);
        if (f.maxFeePerGas == null) throw new SendError('This network has no EIP-1559 fees: a batch needs EIP-7702.', 'invalid');
        // Before the estimate: calls that send more than the balance fail there with a vaguer message.
        const short = new SendError(`There is not enough ${n.nativeCurrency.symbol} for the calls and the network fee.`, 'insufficient-funds');
        if (balance < value) throw short;
        // The account's own calls, as if the address delegated already (a state override); the
        // values leave the address's balance, so the transaction itself sends none.
        const tx = { from: fromAddress, to: fromAddress, data, value: '0x0' };
        const estimate = state === 'ours' ? await provider.estimateGas({ from: fromAddress, to: fromAddress, data }) : await estimateAsDelegated(n, tx);
        // 20% more, as for a payment, and an authorization when the address delegates now.
        const gasLimit = ((estimate + (state === 'none' ? AUTHORIZATION_GAS : 0n)) * 120n) / 100n;
        const maxFee = gasLimit * f.maxFeePerGas;
        if (balance < value + maxFee) throw short;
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
          amount: value.toString(),
          gasLimit: gasLimit.toString(),
          maxFeePerGas: f.maxFeePerGas.toString(),
          maxPriorityFeePerGas: f.maxPriorityFeePerGas!.toString(),
          gasPrice: null,
          maxFee: maxFee.toString(),
          call: { to: fromAddress, data, value: '0', ...(state === 'none' ? { delegateTo: SIMPLE_7702_ACCOUNT } : {}) },
          railgunFee: null,
          spend: null,
        };
      } catch (e) {
        throw mapError(e);
      } finally {
        provider.destroy();
      }
    },
  };
};
