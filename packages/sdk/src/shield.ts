import { Interface, getAddress, isError, keccak256 } from 'ethers';

import type { AccountsService } from './accounts';
import type { BalancesService } from './balances';
import type { ShieldCall } from './engine/protocol';
import { RAILGUN_NETWORKS, type NetworksState } from './networks';
import type { Engine, Store } from './ports';
import { providerFor } from './rpc';
import { SendError, fees, mapError, parseAmount, type SendPreview } from './send';
import type { TokensState } from './tokens';

/** Make private: an asset of one of the wallet's public addresses goes into its private balance on that network. */
export type ShieldDraft = {
  /** The network's key: a network that RAILGUN runs on. */
  network: string;
  /** The HD index of the address that pays. */
  from: number;
  /** Lower case; null for the native currency, which RAILGUN wraps on the way (ETH becomes WETH). */
  token: string | null;
  /** In whole tokens, as the user types it. */
  amount: string;
};

export type ShieldService = {
  /**
   * The next transaction of a shield, for `send.send`. For a token that RAILGUN may not move yet,
   * an `approve` of exactly `amount` (no standing permission); after it is confirmed, the
   * `shield`. A token that refuses to change one non-zero allowance to another (USDT) first gets an
   * `approve` of 0. Throws a `SendError`.
   */
  preview(draft: ShieldDraft): Promise<SendPreview>;
  /**
   * The call that moves exactly `amount` of a token from the address into the wallet's own private
   * balance, for a batch of that address. RAILGUN's contract takes the token from the address itself,
   * with an allowance: a deposit that RAILGUN's proof of innocence refuses can go back to the address.
   */
  callOf(draft: { network: string; from: number; token: string; amount: bigint }): Promise<ShieldCall>;
};

/** RAILGUN's message: keccak256 of a public account's signature of it is the shield's private key. */
const SHIELD_MESSAGE = 'RAILGUN_SHIELD';

const ERC20 = new Interface([
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function balanceOf(address owner) view returns (uint256)',
]);

/**
 * Make private (shield), from Ender's `src/lib/railgun/shield.ts` (wallet2). The public address
 * signs RAILGUN's shield message, the engine builds the call to the wallet's own 0zk address, and
 * the send service signs, records and broadcasts it as it does a payment, with the gas and fees
 * of the preview. The call comes from the engine unchecked: the engine holds the phrase already. The
 * engine's poller brings a confirmed shield to the private balance (`balances`).
 */
export const createShield = ({
  engine,
  networks,
  tokens,
  accounts,
  balances,
}: {
  engine: Engine;
  networks: Store<NetworksState>;
  tokens: Store<TokensState>;
  accounts: AccountsService;
  balances: Pick<BalancesService, 'getState' | 'loadNetwork'>;
}): ShieldService => {
  /** The network with RAILGUN's name of it, when the private balance is open. */
  const ready = (key: string) => {
    if (networks.getState().phase !== 'ready') throw new SendError('The network list is not open yet.', 'invalid');
    const n = networks.getState().networks.find((m) => m.key === key);
    if (!n) throw new SendError('That network is not in the list.', 'invalid');
    const networkName = n.builtIn ? RAILGUN_NETWORKS[n.key] : undefined;
    if (!networkName) throw new SendError('RAILGUN does not run on that network.', 'invalid');
    const { phase, railgunAddress } = balances.getState();
    if (!railgunAddress || (phase !== 'syncing' && phase !== 'ready')) throw new SendError('The private balance is not open yet.', 'invalid');
    return { n, networkName, railgunAddress };
  };
  const populate = async (key: string, from: number, token: string | null, amount: bigint): Promise<ShieldCall> => {
    const { networkName, railgunAddress } = ready(key);
    await balances.loadNetwork(key);
    const shieldPrivateKey = keccak256(await accounts.signer(from).signMessage(SHIELD_MESSAGE));
    return engine.send<ShieldCall>({ type: 'populateShield', networkName, shieldPrivateKey, railgunAddress, token, amount });
  };
  return {
    callOf: ({ network, from, token, amount }) => populate(network, from, token.toLowerCase(), amount),
    preview: async (draft) => {
      if (tokens.getState().phase !== 'ready') throw new SendError('The token list is not open yet.', 'invalid');
      const { n } = ready(draft.network);
      const token = draft.token?.toLowerCase() ?? null;
      const asset = token ? tokens.getState().tokens.find((t) => t.chainId === n.chainId && t.address === token) : { ...n.nativeCurrency, builtIn: true };
      if (!asset) throw new SendError('That token is not in the list of this network.', 'invalid');
      const amount = parseAmount(draft.amount, asset.decimals);
      const fromAddress = accounts.signer(draft.from).address;

      const provider = providerFor(n);
      try {
        const shield = await populate(n.key, draft.from, token, amount);
        // The RAILGUN contract that the call goes to: for a token, the one that moves it.
        const contract = getAddress(shield.to);
        let kind: 'approve' | 'shield' = 'shield';
        let approveAmount = amount;
        let tx = { to: contract, data: shield.data, value: shield.value };
        if (token) {
          const read = async (fn: 'balanceOf' | 'allowance', args: string[]) =>
            BigInt(await provider.call({ to: token, data: ERC20.encodeFunctionData(fn, args) }));
          const [held, allowed] = await Promise.all([read('balanceOf', [fromAddress]), read('allowance', [fromAddress, contract])]);
          if (held < amount) throw new SendError(`There is not enough ${asset.symbol} at this address.`, 'insufficient-funds');
          if (allowed < amount) {
            kind = 'approve';
            tx = { to: getAddress(token), data: ERC20.encodeFunctionData('approve', [contract, amount]), value: 0n };
            // USDT and some others refuse a change from one non-zero allowance to another: 0 first.
            const refused =
              allowed > 0n &&
              (await provider.estimateGas({ from: fromAddress, ...tx }).then(
                () => false,
                (e: unknown) => {
                  if (isError(e, 'CALL_EXCEPTION')) return true;
                  throw e;
                },
              ));
            if (refused) {
              approveAmount = 0n;
              tx = { ...tx, data: ERC20.encodeFunctionData('approve', [contract, 0n]) };
            }
          }
        }
        const [{ maxFeePerGas, maxPriorityFeePerGas, gasPrice }, estimate, balance] = await Promise.all([
          fees(provider),
          provider.estimateGas({ from: fromAddress, ...tx }),
          provider.getBalance(fromAddress),
        ]);
        // 20% more, as for a payment: too low a limit fails and still costs the fee.
        const gasLimit = (estimate * 120n) / 100n;
        const maxFee = gasLimit * (maxFeePerGas ?? gasPrice!);
        if (balance < tx.value + maxFee) {
          const sym = n.nativeCurrency.symbol;
          throw new SendError(token ? `There is not enough ${sym} to pay the network fee.` : `There is not enough ${sym} for the amount and the network fee.`, 'insufficient-funds');
        }
        return {
          kind,
          network: n.key,
          chainId: n.chainId,
          from: draft.from,
          fromAddress: fromAddress.toLowerCase(),
          to: contract,
          token,
          symbol: asset.symbol,
          builtIn: asset.builtIn,
          decimals: asset.decimals,
          // An approve's amount is its allowance: 0 for a reset.
          amount: (kind === 'approve' ? approveAmount : amount).toString(),
          ...(kind === 'approve' ? { left: approveAmount === 0n ? 3 : 2 } : {}),
          gasLimit: gasLimit.toString(),
          maxFeePerGas: maxFeePerGas?.toString() ?? null,
          maxPriorityFeePerGas: maxPriorityFeePerGas?.toString() ?? null,
          gasPrice: gasPrice?.toString() ?? null,
          maxFee: maxFee.toString(),
          call: { to: tx.to, data: tx.data, value: tx.value.toString() },
          railgunFee: kind === 'shield' ? ((amount * BigInt(shield.feeBasisPoints)) / 10_000n).toString() : null,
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
