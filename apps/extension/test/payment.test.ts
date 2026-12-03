// `bun test` in apps/extension: the real wallet's public payment, make private, make public and private payment, on fixtures of the SDK's shapes.
import { expect, test } from 'bun:test';

import { BUILT_IN_NETWORKS, SendError } from '@ender/sdk';
import type { AccountsState, NetworksState, SendPreview, SendState, SitesState, TxRecord } from '@ender/sdk';

import { IDLE, candidatesOf, clearable, maxPreview, maxShield, maxSpend, outcomeOf, payerOf, reviewOf, richest, roomFor, runningOf } from '../src/core/payment';
import { NotYet } from '../src/wallet';
import { PRIVATE_PAYMENT, SITE_PAYMENT, SITE_SHIELD, activityOf, sdkDraftOf, shieldDraftOf, spendAskOf } from '../src/wallet/adapt';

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

test('a payment from the address of a site is not available yet; one from the private balance is no public payment', () => {
  const draft = { from: 'public', to: TO, token: null, amount: '1', network: 'sepolia', address: SITE } as const;
  expect(() => sdkDraftOf(draft, TO, book)).toThrow(new NotYet(SITE_PAYMENT));
  expect(() => sdkDraftOf(draft, TO, book)).toThrow(NotYet);
  // A locked book has no account.
  expect(() => sdkDraftOf({ ...draft, address: ME }, TO, null)).toThrow(SITE_PAYMENT);
  expect(() => sdkDraftOf({ ...draft, from: 'private' }, TO, book)).toThrow(PRIVATE_PAYMENT);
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
      record({ id: 'c', kind: 'swap' }),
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

test("a form's make private becomes the SDK's draft; from a site's address, it is not available yet", () => {
  const draft = { to: 'private', token: WETH, amount: '0.02', network: 'sepolia', address: ME } as const;
  expect(shieldDraftOf(draft, book)).toEqual({ network: 'sepolia', from: 0, token: WETH, amount: '0.02' });
  expect(() => shieldDraftOf({ ...draft, address: SITE }, book)).toThrow(new NotYet(SITE_SHIELD));
  // Make public is a spend: it never becomes a shield.
  expect(() => shieldDraftOf({ ...draft, to: 'public' }, book)).toThrow();
});

const ZK = '0zk1qyk9nn28x0u3rwn5pknglda68wrn7gw6anjw8gg94mcj6eq5u48tlrv7j6fe3z53lama02nutwtcqc979wnce0qwly4y7w4rls5cq040g7z8eagshxrw5ajy990';

test('make public and a payment from the private balance become a spend: a 0zk receiver a private send, a 0x one an unshield', () => {
  const move = { to: 'public', token: WETH, amount: '0.02', network: 'sepolia', address: SECOND } as const;
  expect(spendAskOf(move, SECOND)).toEqual({ kind: 'unshield', network: 'sepolia', token: WETH, amount: '0.02', to: SECOND });
  const pay = { from: 'private', to: 'mira.eth', token: null, amount: '1', network: 'sepolia' } as const;
  expect(spendAskOf(pay, ZK)).toEqual({ kind: 'transfer', network: 'sepolia', token: null, amount: '1', to: ZK });
  expect(spendAskOf(pay, TO).kind).toBe('unshield');
});

test('who pays the network fee of a private spend: the sponsor where it serves; else the receiving account; else the first account', () => {
  const ARCHIVED = '0x4444444444444444444444444444444444444444';
  const accounts = [
    { index: 2, address: SECOND, archived: false },
    { index: 0, address: ME, archived: false },
    { index: 1, address: ARCHIVED, archived: true },
  ];
  const fee = 100n;
  const all = { [ME]: 100n, [SECOND]: 500n, [ARCHIVED]: 900n };
  // The sponsor serves the network: it pays, whatever the accounts have.
  expect(payerOf({ sponsored: true, receiver: null, accounts, native: {}, fee })).toBe('sponsor');
  // A private send: the first account of the book (by index) that is not archived and has enough.
  expect(payerOf({ sponsored: false, receiver: null, accounts, native: all, fee })).toBe(0);
  expect(payerOf({ sponsored: false, receiver: null, accounts, native: { ...all, [ME]: 99n }, fee })).toBe(2);
  // A make public to an account: that account pays, as the chain shows it as the receiver anyway.
  expect(payerOf({ sponsored: false, receiver: SECOND, accounts, native: all, fee })).toBe(2);
  // An archived account pays only as the receiver.
  expect(payerOf({ sponsored: false, receiver: ARCHIVED, accounts, native: all, fee })).toBe(1);
  expect(payerOf({ sponsored: false, receiver: null, accounts, native: { [ARCHIVED]: 900n }, fee })).toBeNull();
  // The receiver without enough: the first account with enough.
  expect(payerOf({ sponsored: false, receiver: SECOND, accounts, native: { ...all, [SECOND]: 1n }, fee })).toBe(0);
  // The address of a site is not in the book: it never pays, also as the receiver.
  expect(payerOf({ sponsored: false, receiver: SITE, accounts, native: { ...all, [SITE]: 10n ** 18n }, fee })).toBe(0);
  // No one has enough.
  expect(payerOf({ sponsored: false, receiver: ME, accounts, native: { [ME]: 99n }, fee })).toBeNull();
  // The estimate's payer: the candidate with the most.
  expect(candidatesOf(accounts, null).map((a) => a.index)).toEqual([2, 0]);
  expect(candidatesOf(accounts, ARCHIVED).map((a) => a.index)).toEqual([2, 0, 1]);
  expect(richest(candidatesOf(accounts, null), all)).toBe(2);
  expect(richest(candidatesOf(accounts, null), {})).toBeNull();
});

test('"Max" of a spend is the whole spendable balance, less 1 wei for a sponsored make public to the native currency', () => {
  expect(maxSpend(123_456_789n, false)).toBe(123_456_789n);
  expect(maxSpend(123_456_789n, true)).toBe(123_456_788n);
  expect(() => maxSpend(1n, true)).toThrow(SendError);
  expect(() => maxSpend(0n, false)).toThrow('There is nothing to spend');
});

test('the end of a start: a hash waits; a sponsor with no clear answer can still arrive; any other error sent nothing', () => {
  expect(outcomeOf(new SendError('The network did not answer.', 'network', '0xaa'))).toEqual({ hash: '0xaa', error: null, unclear: false });
  // The SDK's words, as `spend.ts` throws them.
  const lost = "Ender's sponsor gave no clear answer. The spend may still arrive: the private balance shows it after the next scan.";
  expect(outcomeOf(new SendError(lost, 'network'))).toEqual({ hash: null, error: lost, unclear: true });
  expect(outcomeOf(new SendError("Ender's sponsor did not answer. The spend may still arrive: the private balance shows it after the next scan.", 'network')).unclear).toBe(true);
  expect(outcomeOf(new SendError("Ender's sponsor did not send the spend (busy). Nothing was sent.", 'network')).unclear).toBe(false);
  expect(outcomeOf(new SendError('The wallet was locked. Nothing was sent.', 'invalid'))).toEqual({ hash: null, error: 'The wallet was locked. Nothing was sent.', unclear: false });
  expect(outcomeOf(new Error('x'))).toEqual({ hash: null, error: 'x', unclear: false });
});

test('the review of a spend: no fee when the sponsor pays; the account that pays when one does', () => {
  const spend = { token: WETH, unwrap: true, gasEstimate: '1', session: 's' };
  const sponsored = preview({ kind: 'unshield', from: 'sponsor', fromAddress: null, maxFee: '0', gasPrice: '1', maxFeePerGas: null, maxPriorityFeePerGas: null, railgunFee: '250', amount: '100000', spend });
  expect(reviewOf('u', sponsored, 18)).toMatchObject({ kind: 'unshield', from: null, fee: null, railgunFee: '0.00000000000000025' });
  const paid = preview({ kind: 'transfer', from: 2, fromAddress: SECOND, to: ZK, spend });
  expect(reviewOf('t', paid, 18)).toMatchObject({ kind: 'transfer', from: SECOND, fee: '0.0000504', to: ZK, railgunFee: null });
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
  expect(() => runningOf({ preview: preview({ kind: 'swap' }), amount: '1' })).toThrow();
  // A make public to one of the wallet's addresses is a move to it; to another address, a payment from the private balance.
  const out = preview({ kind: 'unshield', from: 'sponsor', fromAddress: null, to: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', amount: '5' });
  expect(runningOf({ preview: out, amount: '' }, [ME, SECOND])).toEqual({ draft: { kind: 'move', to: 'public', token: null, amount: '0.000000000000000005', network: 'sepolia', address: SECOND }, approve: null });
  expect(runningOf({ preview: out, amount: '' }, [ME])).toEqual({ draft: { kind: 'send', from: 'private', to: out.to, token: null, amount: '0.000000000000000005', network: 'sepolia', address: '' }, approve: null });
  expect(runningOf({ preview: preview({ kind: 'transfer', to: ZK, from: 0 }), amount: '' }, [ME])).toMatchObject({ draft: { kind: 'send', from: 'private', to: ZK } });
});

test('a spend of the private balance is an activity of the private balance: made public to an own address, else a payment', () => {
  const zk = '0zk1me';
  const send: SendState = {
    phase: 'ready',
    transactions: [
      // The sponsor paid the fee: the record's account is the wallet's 0zk address, never a public address.
      record({ id: 'm', kind: 'unshield', account: zk, to: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' }),
      record({ id: 'site', kind: 'unshield', account: zk, to: SITE }),
      record({ id: 'o', kind: 'unshield', account: ME, to: TO }),
      record({ id: 't', kind: 'transfer', account: zk, to: ZK, status: 'confirmed' }),
    ],
    error: null,
  };
  const sites = { phase: 'ready', sites: [{ origin: 'app.example', address: SITE }] } as unknown as SitesState;
  const rows = activityOf(send, networks, book, sites);
  expect(rows.map((r) => [r.id, r.kind, r.side, r.counterparty, r.address])).toEqual([
    ['m', 'unshield', 'private', undefined, SECOND],
    ['site', 'unshield', 'private', undefined, SITE],
    ['o', 'send', 'private', TO, undefined],
    ['t', 'send', 'private', ZK, undefined],
  ]);
  expect(rows.some((r) => r.address === zk || r.address === ME)).toBe(false);
  // With no address book (locked), a make public is a payment, with no address.
  expect(activityOf(send, networks)[0]).toMatchObject({ kind: 'send', counterparty: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' });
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
