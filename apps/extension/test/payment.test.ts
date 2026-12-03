// `bun test` in apps/extension: the real wallet's public payment, on fixtures of the SDK's shapes.
import { expect, test } from 'bun:test';

import { BUILT_IN_NETWORKS, SendError } from '@ender/sdk';
import type { AccountsState, NetworksState, SendPreview, SendState, TxRecord } from '@ender/sdk';

import { maxPreview, reviewOf } from '../src/core/payment';
import { NotYet } from '../src/wallet';
import { PRIVATE_PAYMENT, SITE_PAYMENT, activityOf, sdkDraftOf } from '../src/wallet/adapt';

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
  expect(reviewOf('id', max, 18)).toEqual({ id: 'id', to: TO, amount: '2.9999496', fee: '0.0000504' });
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
      record({ id: 'c', kind: 'shield' }),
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
