// `bun test` in packages/engine: the one-time addresses' keys and the calls of a run. The run itself,
// with its proof, is proved in the extension's check on a fork of Sepolia.
import { expect, test } from 'bun:test';
import { ABIRelayAdapt7702, RelayAdapt7702Helper, getTokenDataERC20 } from '@railgun-community/engine';
import { deriveEphemeralWallet } from '../../../node_modules/@railgun-community/engine/dist/key-derivation/ephemeral-key.js';
import { NETWORK_CONFIG, NetworkName } from '@railgun-community/shared-models';
import type { PrivateRun } from '@ender/sdk/protocol';
import { Interface, Wallet, ZeroAddress, getAddress, verifyAuthorization, verifyTypedData, type AbstractProvider } from 'ethers';

import { buildRun, isFound, nextIndex, oneTimeKeys, usedIndexes } from '../src/one-time';

const WORDS = 'test test test test test test test test test test test junk';
const CHAIN = 11155111;
const RELAY = new Interface(ABIRelayAdapt7702 as never);
const OWN = '0zk1qyk9nn28x0u3rwn5pknglda68wrn7gw6anjw8gg94mcj6eq5u48tlrv7j6fe3z53lama02nutwtcqc979wnce0qwly4y7w4rls5cq040g7z8eagshxrw5ajy990';
const WETH = '0xfff9976782d46cc05630d1f6ebab18b2324d6b14';

test("the keys are RAILGUN's own: another app with the phrase finds the same addresses", () => {
  const key = oneTimeKeys(WORDS, CHAIN);
  for (const i of [0, 1, 57]) expect(key(i).privateKey).toBe(deriveEphemeralWallet(WORDS, 0, BigInt(CHAIN), i).privateKey);
});

test('the used addresses are found past a gap that is shorter than the limit, and past the stored index', () => {
  const key = (i: number) => ({ address: `0xA${i}` });
  expect(usedIndexes(key, new Set())).toEqual(new Map());
  expect([...usedIndexes(key, new Set(['0xa0', '0xa99', '0xa198', '0xother'])).values()]).toEqual([0, 99, 198]);
  // Index 140 is 140 after the start: only the stored index says that one can be there.
  expect([...usedIndexes(key, new Set(['0xa140'])).values()]).toEqual([]);
  expect([...usedIndexes(key, new Set(['0xa140']), 45).values()]).toEqual([140]);
});

test('a row of proofs that were never sent: the index stops where a new device still finds the next payment', () => {
  const key = (i: number) => ({ address: `0xa${i}` });
  for (const paid of [[], [0, 4]]) {
    const used = new Map(paid.map((i) => [`0xa${i}`, i]));
    let index = (paid.at(-1) ?? -1) + 1;
    for (let i = 0; i < 50; i++) index = Math.max(index, nextIndex(used, index));
    expect(index).toBe((paid.at(-1) ?? -1) + 20);
    // The payment goes there, or after some that reverted; a new device has the phrase and the history only.
    for (const at of [index, index + 10]) expect([...usedIndexes(key, new Set([...used.keys(), `0xa${at}`])).values()]).toEqual([...paid, at]);
  }
  expect(nextIndex(new Map([['0xa7', 7]]), 8)).toBe(9);
  // More failures in a row than the search takes: no payment goes there.
  for (const [used, at] of [[new Map(), 99], [new Map([['0xa7', 7]]), 107]] as const) {
    expect([isFound(used, at), isFound(used, at + 1)]).toEqual([true, false]);
    expect([at, at + 1].map((i) => usedIndexes(key, new Set([...used.keys(), `0xa${i}`])).has(`0xa${i}`))).toEqual([true, false]);
  }
});

/** A chain where the address sent `nonce` transactions, and where the relay's nonce is `executed` (null: no code yet). */
const chain = (nonce: number, executed: bigint | null) =>
  ({
    getTransactionCount: async () => nonce,
    getCode: async () => (executed === null ? '0x' : '0xef0100'),
    call: async () => RELAY.encodeFunctionResult('nonce', [executed!]),
    resolveName: async (x: string) => x,
  }) as unknown as AbstractProvider;

test('a run: every call must succeed, the payment is exact, and the address signs all of it with both nonces', async () => {
  const signer = oneTimeKeys(WORDS, CHAIN)(3);
  const to = Wallet.createRandom().address;
  const run: PrivateRun = { networkName: 'Ethereum_Sepolia', walletId: 'w', from: signer.address.toLowerCase(), unshield: null, calls: [], pay: { token: null, to, amount: 9n }, shield: [] };
  const { call: built, notes } = await buildRun(NetworkName.EthereumSepolia, chain(2, 5n), signer, run, [], OWN);
  expect(notes).toEqual([]);
  expect([built.to, built.value]).toEqual([signer.address, 0n]);
  const [transactions, action, nonce, signature] = RELAY.decodeFunctionData('execute', built.data);
  expect([transactions.length, action.requireSuccess, nonce]).toEqual([0, true, 5n]);
  const calls = action.calls.map((c: { to: string; data: string; value: bigint }) => [c.to, RELAY.parseTransaction({ data: c.data })!, c.value]);
  expect(calls.map(([at, c, value]: [string, { name: string }, bigint]) => [at, c.name, value])).toEqual([[signer.address, 'unwrapBase', 0n], [signer.address, 'transfer', 0n]]);
  expect(calls[0][1].args[0]).toBe(9n);
  const [paid] = calls[1][1].args[0];
  expect([paid.token.tokenAddress, paid.to, paid.value]).toEqual([ZeroAddress, to, 9n]);

  const a = built.authorizationList[0]!;
  expect([a.address, a.nonce, a.chainId]).toEqual([NETWORK_CONFIG[NetworkName.EthereumSepolia].relayAdapt7702Contract!, 2n, BigInt(CHAIN)].map((x, i) => (i === 0 ? getAddress(x as string) : x)));
  expect(verifyAuthorization({ address: a.address, nonce: a.nonce, chainId: a.chainId }, { r: a.r, s: a.s, yParity: a.yParity as 0 | 1 })).toBe(signer.address);
  const payloadHash = RelayAdapt7702Helper.getExecutePayloadHash([], { requireSuccess: true, minGasLimit: 0n, calls: action.calls.map((c: { to: string; data: string; value: bigint }) => ({ to: c.to, data: c.data, value: c.value })) }, { executionType: 'ExecuteWithNonce' as never, executeNonce: 5n });
  expect(verifyTypedData({ name: 'RelayAdapt7702', version: '1', chainId: CHAIN, verifyingContract: signer.address }, { Execute: [{ name: 'payloadHash', type: 'bytes32' }] }, { payloadHash }, signature)).toBe(signer.address);
});

test('a run: a token payment has no unwrap; a shield goes to the wallet itself, last; a blocked receiver is refused', async () => {
  const signer = oneTimeKeys(WORDS, CHAIN)(0);
  const to = Wallet.createRandom().address;
  const base: PrivateRun = { networkName: 'Ethereum_Sepolia', walletId: 'w', from: signer.address, unshield: null, calls: [{ to: WETH, data: '0x1234', value: 1n }], pay: { token: WETH, to, amount: 9n }, shield: [{ token: WETH, amount: null }] };
  const { data } = (await buildRun(NetworkName.EthereumSepolia, chain(0, null), signer, base, [], OWN)).call;
  const [, action, nonce] = RELAY.decodeFunctionData('execute', data);
  expect(nonce).toBe(0n);
  expect(action.calls.map((c: { to: string; data: string }) => [c.to, RELAY.parseTransaction({ data: c.data })?.name ?? c.data])).toEqual([[getAddress(WETH), '0x1234'], [signer.address, 'transfer'], [signer.address, 'shield']]);
  expect(RELAY.decodeFunctionData('transfer', action.calls[1].data)[0][0].token.tokenAddress).toBe(getAddress(getTokenDataERC20(WETH).tokenAddress.slice(-40).padStart(42, '0x')));
  expect(RELAY.decodeFunctionData('shield', action.calls[2].data)[0][0].preimage.value).toBe(0n);
  // What a swap gave: the whole balance, which is 0 in the contract. An amount of 0 would be that too, so it is refused.
  const whole = RELAY.decodeFunctionData('execute', (await buildRun(NetworkName.EthereumSepolia, chain(0, null), signer, { ...base, pay: { token: null, to, amount: null } }, [], OWN)).call.data)[1];
  expect(RELAY.decodeFunctionData('unwrapBase', whole.calls[1].data)[0]).toBe(0n);
  expect(RELAY.decodeFunctionData('transfer', whole.calls[2].data)[0][0].value).toBe(0n);
  await expect(buildRun(NetworkName.EthereumSepolia, chain(0, null), signer, { ...base, pay: { token: WETH, to, amount: 0n } }, [], OWN)).rejects.toThrow('A payment of nothing.');
  // Tornado Cash's router: on RAILGUN's list of sanctioned addresses.
  const blocked = '0xd90e2f925da726b50c4ed8d0fb90ad053324f31b';
  expect(await buildRun(NetworkName.EthereumSepolia, chain(0, null), signer, { ...base, pay: { token: null, to: blocked, amount: 9n } }, [], OWN).catch((e: Error) => e.message)).toBe('Blocked address');
});

test('a recovery shields exactly its amount, and gives the public key of the note that it makes: it is in the call, and new each time', async () => {
  const signer = oneTimeKeys(WORDS, CHAIN)(0);
  const run: PrivateRun = { networkName: 'Ethereum_Sepolia', walletId: 'w', from: signer.address, unshield: null, calls: [], pay: null, shield: [{ token: WETH, amount: 7n }] };
  const build = () => buildRun(NetworkName.EthereumSepolia, chain(1, 1n), signer, run, [], OWN);
  const { call, notes } = await build();
  const [, action] = RELAY.decodeFunctionData('execute', call.data);
  const [request] = RELAY.decodeFunctionData('shield', action.calls[0].data)[0];
  expect([request.preimage.value, [request.preimage.npk]]).toEqual([7n, notes]);
  expect((await build()).notes).not.toEqual(notes);
});
