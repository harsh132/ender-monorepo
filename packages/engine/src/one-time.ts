/**
 * The wallet's one-time addresses: where a private payment to a 0x address, a private swap and the
 * recovery of a refund run, through RAILGUN's EIP-7702 relay (`RelayAdapt7702`).
 *
 * Each is an address of the wallet's own phrase, for one transaction (RAILGUN's path,
 * `m/44'/60'/0'/7702'/<RAILGUN index>'/<chain ID>'/<index>'`). It delegates to the relay's code, and only a call
 * that it signed runs there. So money that comes back to it later (a refund, a return to the sender)
 * stays the wallet's. In RAILGUN's shared relay contract, anyone can take it.
 *
 * The proof does not commit to the calls: the address's own signature over them does, with the
 * relay's nonce, so no one can change them or run them again.
 */
import { ABIRelayAdapt7702, ByteUtils, RelayAdapt7702ExecutionType, RelayAdapt7702Helper, getTokenDataERC20, type TransactionStructV2 } from '@railgun-community/engine';
import { NETWORK_CONFIG, type NetworkName } from '@railgun-community/shared-models';
import { assertNotBlockedAddress } from '@railgun-community/wallet';
import type { PrivateRun, SpendAuthorization } from '@ender/sdk/protocol';
import { Contract, HDNodeWallet, Interface, ZeroAddress, getAddress, type AbstractProvider } from 'ethers';

const RELAY = new Interface(ABIRelayAdapt7702 as ConstructorParameters<typeof Interface>[0]);

/** The search for the used addresses ends after this many in a row that the history does not show. */
const SEARCH = 100;
/**
 * At most this many addresses in a row stay behind proofs that were never sent. It is less than `SEARCH`,
 * because an address whose transaction reverted is passed over too, and the history does not show it.
 */
const SPARE = 20;

/** RAILGUN's own engine does the same for each key, with the phrase's slow hash each time: here, one time for a network. */
export const oneTimeKeys = (mnemonic: string, chainId: number): ((index: number) => HDNodeWallet) => {
  // The wallets of Ender have RAILGUN's index 0.
  const base = HDNodeWallet.fromPhrase(mnemonic, undefined, `m/44'/60'/0'/7702'/0'/${chainId}'`);
  const keys: HDNodeWallet[] = [];
  return (index) => (keys[index] ??= base.derivePath(`${index}'`));
};

/**
 * The one-time addresses that `receivers` (the 0x receivers of the wallet's private history, lower
 * case) shows as used, by address, in order. `from`: look at least to this index (the stored one): a
 * row of proofs that were never sent can be longer than the gap.
 */
export const usedIndexes = (key: (index: number) => { address: string }, receivers: ReadonlySet<string>, from = 0): Map<string, number> => {
  const used = new Map<string, number>();
  if (!receivers.size) return used;
  for (let i = 0, end = from + SEARCH; i < end; i++) {
    const address = key(i).address.toLowerCase();
    if (!receivers.has(address)) continue;
    used.set(address, i);
    end = Math.max(end, i + 1 + SEARCH);
  }
  return used;
};

const lastOf = (used: ReadonlyMap<string, number>): number => Math.max(-1, ...used.values());

/** Whether a device that has only the phrase finds a payment at `index`. Money must not go to an address that it does not find. */
export const isFound = (used: ReadonlyMap<string, number>, index: number): boolean => index <= lastOf(used) + SEARCH;

/**
 * The index of the next address after a proof at `index`. A proof that is never sent leaves its address
 * unused, and a wallet that has only the phrase ends its search after `SEARCH` of them in a row. So the index
 * stays in the first `SPARE` of them: then the address of a proof that was not sent is used again.
 */
export const nextIndex = (used: ReadonlyMap<string, number>, index: number): number => Math.min(index + 1, lastOf(used) + SPARE);

/**
 * The calls of a run, in order: its own, then the payment, then the shield to the wallet itself. `notes`:
 * the public keys of the notes that the shield makes, each with its own random part.
 */
const callsOf = async (run: PrivateRun, from: string, railgunAddress: string) => {
  const own = (name: string, args: unknown[]) => ({ to: from, data: RELAY.encodeFunctionData(name, args), value: 0n });
  const calls = [...run.calls];
  if (run.pay) {
    const { token, to, amount } = run.pay;
    assertNotBlockedAddress(to);
    // The native currency leaves the private balance as its wrapped token. The exact amount: less at the
    // address (a token that takes a fee on a transfer) makes the transaction fail.
    // 0 is the whole balance in the contract: a payment of exactly 0 is not one.
    if (amount !== null && amount <= 0n) throw new Error('A payment of nothing.');
    if (token === null) calls.push(own('unwrapBase', [amount ?? 0n]));
    calls.push(own('transfer', [[{ token: getTokenDataERC20(token ?? ZeroAddress), to, value: amount ?? 0n }]]));
  }
  for (const c of calls) assertNotBlockedAddress(c.to);
  if (!run.shield.length) return { calls, notes: [] };
  const made = await RelayAdapt7702Helper.generateRelayShieldRequests(ByteUtils.randomHex(16), run.shield.map((s) => ({ tokenAddress: s.token, recipientAddress: railgunAddress })), []);
  // 0: the whole balance.
  const requests = made.map((r, i) => ({ ...r, preimage: { ...r.preimage, value: run.shield[i]!.amount ?? 0n } }));
  calls.push(own('shield', [requests]));
  return { calls, notes: requests.map((r) => String(r.preimage.npk)) };
};

/**
 * The transaction of a run: type 4, to the one-time address, with its authorization. A call that fails
 * makes the whole transaction fail, so no money stays at the address halfway. RAILGUN's broadcasters
 * refuse such a transaction (they want their fee also when a call fails): the sponsor or an account sends it.
 */
export const buildRun = async (
  network: NetworkName,
  provider: AbstractProvider,
  signer: HDNodeWallet,
  run: PrivateRun,
  transactions: TransactionStructV2[],
  railgunAddress: string,
): Promise<{ call: { to: string; data: string; value: bigint; authorizationList: SpendAuthorization[] }; notes: string[] }> => {
  const { chain, relayAdapt7702Contract, relayAdapt7702SupportsExecuteNonce } = NETWORK_CONFIG[network];
  // Without the nonce in the signature, someone could run an old call again.
  if (!relayAdapt7702Contract || !relayAdapt7702SupportsExecuteNonce) throw new Error('RAILGUN has no one-time addresses on this network.');
  const chainId = BigInt(chain.id);
  const from = signer.address;
  const { calls, notes } = await callsOf(run, from, railgunAddress);
  const action = RelayAdapt7702Helper.getActionData(true, calls, 0n);
  const [nonce, code] = await Promise.all([provider.getTransactionCount(from, 'latest'), provider.getCode(from)]);
  // The relay's own nonce: 0 until the address has its code.
  const executeNonce = code === '0x' ? 0n : ((await new Contract(from, RELAY, provider).getFunction('nonce')()) as bigint);
  const details = { executionType: RelayAdapt7702ExecutionType.ExecuteWithNonce, executeNonce };
  const a = await RelayAdapt7702Helper.signEIP7702Authorization(signer, relayAdapt7702Contract, chainId, nonce);
  const signature = await RelayAdapt7702Helper.signExecutionAuthorization(signer, transactions, action, chainId, details);
  return {
    call: {
      to: getAddress(from),
      data: RelayAdapt7702Helper.encodeExecute(RELAY, transactions, action, signature, details),
      value: 0n,
      authorizationList: [{ address: a.address, nonce: a.nonce, chainId: a.chainId, r: a.signature.r, s: a.signature.s, yParity: a.signature.yParity }],
    },
    notes,
  };
};
