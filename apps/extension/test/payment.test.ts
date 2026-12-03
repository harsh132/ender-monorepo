// `bun test` in apps/extension: the real wallet's public payment and make private, on fixtures of the SDK's shapes.
import { expect, test } from 'bun:test';

import { BUILT_IN_NETWORKS, SendError } from '@ender/sdk';
import type { AccountsState, NetworksState, SendPreview, SendState, TxRecord } from '@ender/sdk';

import { IDLE, clearable, maxPreview, maxShield, reviewOf, roomFor, runningOf } from '../src/core/payment';
import { NotYet } from '../src/wallet';
import { MAKE_PUBLIC, PRIVATE_PAYMENT, SITE_PAYMENT, SITE_SHIELD, activityOf, sdkDraftOf, shieldDraftOf } from '../src/wallet/adapt';

const ME = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';
const SECOND = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
const SITE = '0x1111111111111111111111111111111111111111';
const TO = '0x2222222222222222222222222222222222222222';
const SEPOLIA = 11155111;

const book: AccountsState = {
  phase: 'ready',
  accounts: [
    { index: 3, address: SECOND, label: 'Savings', autoShield: false, createdAt: 2, archived: true },
    { index: 0, address: ME, label: 'Account 1', autoShield: false, createdAt: 1, archived: false },
  ],
  next: null,
  error: null,
};

test('a form\'s payment becomes the SDK\'s draft: the address that pays is its HD index', () => {
  const draft = { from: 'public', to: 'typed', token: null, amount: '0.5', network: 'sepolia', address: SECOND.toUpperCase().replace('0X', '0x') } as const;
  expect(sdkDraftOf(draft, TO, book)).toEqual({ network: 'sepolia', from: 3, to: TO, token: null, amount: '0.5' });
  // The token and the amount stay as the form gave them.
  expect(sdkDraftOf({ ...draft, address: ME, token: '0xabc', amount: '0.000001' }, TO, book)).toEqual({ network: 'sepolia', from: 0, to: TO, token: '0xabc', amount: '0.000001' });
});

test('a payment from the address of a site, or from the private balance, is not available yet', () => {
  const draft = { from: 'public', to: TO, token: null, amount: '1', network: 'sepolia', address: SITE } as const;
  expect(() => sdkDraftOf(draft, TO, book)).toThrow(new NotYet(SITE_PAYMENT));
  expect(() => sdkDraftOf(draft, TO, book)).toThrow(NotYet);
  // A locked book has no account.
  expect(() => sdkDraftOf({ ...draft, address: ME }, TO, null)).toThrow(SITE_PAYMENT);
  expect(() => sdkDraftOf({ ...draft, from: 'private' }, TO, book)).toThrow(new NotYet(PRIVATE_PAYMENT));
});

const preview = (patch: Partial<SendPreview> = {}): SendPreview => ({
  kind: 'send',
  network: 'sepolia',
  chainId: SEPOLIA,
  from: 0,
  fromAddress: ME,
  to: TO,
  token: null,
  symbol: 'ETH',
  builtIn: true,
  decimals: 18,
  amount: '1',
  gasLimit: '25200',
  maxFeePerGas: '2000000000',
  maxPriorityFeePerGas: '1000000000',
  gasPrice: null,
  maxFee: '50400000000000',
  call: null,
  railgunFee: null,
  spend: null,
  ...patch,
});

test('"Max" of the native currency is the balance less the most fee, to the last unit', () => {
  const balance = 3_000_000_000_000_000_000n;
  const max = maxPreview(preview(), balance);
  // The amount and the most fee are the whole balance: the gas and the fees stay those of the preview.
  expect(BigInt(max.amount) + BigInt(max.maxFee)).toBe(balance);
  expect(max).toEqual({ ...preview(), amount: '2999949600000000000' });
  expect(reviewOf('id', max, 18)).toEqual({ id: 'id', kind: 'send', to: TO, from: ME, amount: '2.9999496', fee: '0.0000504', railgunFee: null, left: 1 });
  // A balance that cannot pay the fee: no amount is left.
  expect(() => maxPreview(preview(), 50_400_000_000_000n)).toThrow(new SendError('There is not enough ETH to pay the network fee.', 'insufficient-funds'));
  expect(() => maxPreview(preview({ token: '0xabc' }), balance)).toThrow();
});

const record = (patch: Partial<TxRecord>): TxRecord => ({
  id: `${SEPOLIA}:0xaa`,
  chainId: SEPOLIA,
  hash: '0xaa',
  account: ME,
  kind: 'send',
  status: 'pending',
  to: '0x2222222222222222222222222222222222222222',
  token: null,
  symbol: 'ETH',
  decimals: 18,
  amount: '1500000000000000000',
  submittedAt: 20,
  confirmedAt: null,
  blockNumber: null,
  ...patch,
});
const networks: NetworksState = { phase: 'ready', networks: [...BUILT_IN_NETWORKS], active: BUILT_IN_NETWORKS[0]!, showTestnets: true, error: null };

test('a record of a public payment is an activity with its state; the dollar value at that time is not known', () => {
  const send: SendState = {
    phase: 'ready',
    transactions: [
      record({ id: 'b', hash: '0xbb', status: 'confirmed', token: '0xabc', decimals: 6, amount: '1234567', submittedAt: 30 }),
      record({}),
      // A kind of record that a later step shows, and a network that the user removed.
      record({ id: 'c', kind: 'unshield' }),
      record({ id: 'd', chainId: 999 }),
    ],
    error: null,
  };
  expect(activityOf(send, networks)).toEqual([
    { id: 'b', kind: 'send', side: 'public', counterparty: TO, token: '0xabc', amount: '1.234567', usd: null, network: 'sepolia', address: ME, at: 30, hash: '0xbb', status: 'confirmed' },
    { id: `${SEPOLIA}:0xaa`, kind: 'send', side: 'public', counterparty: TO, token: null, amount: '1.5', usd: null, network: 'sepolia', address: ME, at: 20, hash: '0xaa', status: 'pending' },
  ]);
  expect(activityOf({ ...send, transactions: [record({ status: 'failed' })] }, networks)[0]!.status).toBe('failed');
  // A locked wallet shows nothing.
  expect(activityOf({ phase: 'locked', transactions: [record({})], error: null }, networks)).toEqual([]);
  expect(activityOf(null, networks)).toEqual([]);
});

const RAILGUN = '0x3333333333333333333333333333333333333333';
const WETH = '0xfff9976782d46cc05630d1f6ebab18b2324d6b14';

test("a form's make private becomes the SDK's draft; from a site's address, and make public, are not available yet", () => {
  const draft = { to: 'private', token: WETH, amount: '0.02', network: 'sepolia', address: ME } as const;
  expect(shieldDraftOf(draft, book)).toEqual({ network: 'sepolia', from: 0, token: WETH, amount: '0.02' });
  expect(() => shieldDraftOf({ ...draft, address: SITE }, book)).toThrow(new NotYet(SITE_SHIELD));
  expect(() => shieldDraftOf({ ...draft, to: 'public' }, book)).toThrow(new NotYet(MAKE_PUBLIC));
});

test('the review of a make private says how many transactions are left, with RAILGUN\'s fee on the shield only', () => {
  const approve = preview({ kind: 'approve', to: RAILGUN, token: WETH, symbol: 'WETH', amount: '20000000000000000', call: { to: WETH, data: '0x', value: '0' } });
  expect(reviewOf('a', approve, 18)).toMatchObject({ kind: 'approve', to: RAILGUN, amount: '0.02', railgunFee: null, left: 2 });
  // A token such as USDT with an old allowance: an approve of 0 first, then the approve, then the shield.
  expect(reviewOf('a', { ...approve, amount: '0' }, 18)).toMatchObject({ kind: 'approve', amount: '0', left: 3 });
  const shield = preview({ kind: 'shield', to: RAILGUN, token: WETH, symbol: 'WETH', amount: '20000000000000000', railgunFee: '50000000000000' });
  expect(reviewOf('s', shield, 18)).toMatchObject({ kind: 'shield', from: ME, amount: '0.02', railgunFee: '0.00005', fee: '0.0000504', left: 1 });
});

test('what the screens show of a transaction comes from the preview that the core keeps', () => {
  const approve = preview({ kind: 'approve', to: RAILGUN, token: WETH, amount: '0' });
  // An approve's amount is the allowance: the move keeps the amount of its draft.
  expect(runningOf({ preview: approve, amount: '0.02' })).toEqual({
    draft: { kind: 'move', to: 'private', token: WETH, amount: '0.02', network: 'sepolia', address: ME },
    approve: '0',
  });
  expect(runningOf({ preview: preview({ kind: 'shield', to: RAILGUN, amount: '10000000000000000' }), amount: '0.01' })).toMatchObject({ draft: { kind: 'move', amount: '0.01' }, approve: null });
  expect(runningOf({ preview: preview(), amount: '1' })).toEqual({ draft: { kind: 'send', from: 'public', to: TO, token: null, amount: '0.000000000000000001', network: 'sepolia', address: ME }, approve: null });
  expect(() => runningOf({ preview: preview({ kind: 'unshield' }), amount: '1' })).toThrow();
});

test('"Max" of a make private of the native currency is the balance less the most fee, with the gas of the first preview', () => {
  const balance = 1_000_000_000_000_000_000n;
  const first = preview({ kind: 'shield', to: RAILGUN, amount: '1', gasLimit: '120000', maxFee: '240000000000000' });
  const second = preview({ kind: 'shield', to: RAILGUN, amount: (balance - 240_000_000_000_000n).toString(), gasLimit: '120600', maxFee: '200000000000000', maxFeePerGas: '1' });
  const max = maxShield(first, second, balance);
  expect(BigInt(max.amount) + BigInt(max.maxFee)).toBe(balance);
  expect(max).toEqual({ ...second, gasLimit: '120000', maxFeePerGas: first.maxFeePerGas, maxFee: '240000000000000' });
  // A second estimate that the first gas limit cannot hold, or another balance: no review.
  expect(() => maxShield(first, { ...second, gasLimit: '150000' }, balance)).toThrow('The network fee changed.');
  expect(() => maxShield(first, second, balance + 1n)).toThrow('The balance changed.');
  expect(() => maxShield(first, { ...second, token: WETH }, balance)).toThrow();
  // The first preview gets 10% more gas limit, and its most fee with it: the second one's own check passes.
  expect(roomFor(first)).toMatchObject({ gasLimit: '132000', maxFee: '264000000000000' });
});

test('a result can be cleared when it has been seen; a transaction that runs stays', () => {
  const sent = { ...IDLE, phase: 'sent', hash: '0xaa' } as const;
  expect(clearable({ ...IDLE, phase: 'sending' }, [])).toBe(false);
  expect(clearable({ ...IDLE, phase: 'failed' }, [])).toBe(true);
  // The record shows after the unlock that reads it: until then the transaction waits.
  expect(clearable(sent, [])).toBe(false);
  expect(clearable(sent, [record({})])).toBe(false);
  expect(clearable(sent, [record({ status: 'confirmed' })])).toBe(true);
  expect(clearable(sent, [record({ status: 'failed' })])).toBe(true);
});

test('a make private and its approve are activities of the public balance', () => {
  const send: SendState = {
    phase: 'ready',
    transactions: [
      record({ id: 's', kind: 'shield', to: RAILGUN, token: WETH, amount: '20000000000000000', status: 'confirmed' }),
      record({ id: 'a', kind: 'approve', to: WETH, token: WETH, amount: '20000000000000000' }),
    ],
    error: null,
  };
  expect(activityOf(send, networks)).toEqual([
    { id: 's', kind: 'shield', side: 'public', token: WETH, amount: '0.02', usd: null, network: 'sepolia', address: ME, at: 20, hash: '0xaa', status: 'confirmed' },
    { id: 'a', kind: 'approve', side: 'public', token: WETH, amount: '0.02', usd: null, network: 'sepolia', address: ME, at: 20, hash: '0xaa', status: 'pending' },
  ]);
});
