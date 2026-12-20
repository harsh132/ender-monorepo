// `bun test` in apps/extension: the real wallet's public payment, make private, make public and private payment, on fixtures of the SDK's shapes.
import { expect, test } from 'bun:test';

import { BUILT_IN_NETWORKS, PERMIT2, SWAPS, SendError } from '@ender/sdk';
import type { AccountsState, NetworksState, SendPreview, SendState, SitesState, TxRecord } from '@ender/sdk';
import { CONTRACTS } from '@ender/swap';
import { getAddress } from 'ethers';

import { payPreviewOf } from '../../../packages/sdk/src/pay';
import { IDLE, clearable, outcomeOf, recordOf, reviewOf, runningOf, swapReviewOf } from '../src/core/payment';
import { NotYet } from '../src/wallet';
import { SITE_PAYMENT, SITE_SHIELD, SITE_SWAP, activityOf, payRequestOf } from '../src/wallet/adapt';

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
      record({ id: 'c', kind: 'nft' }),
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

const ZK = '0zk1qyk9nn28x0u3rwn5pknglda68wrn7gw6anjw8gg94mcj6eq5u48tlrv7j6fe3z53lama02nutwtcqc979wnce0qwly4y7w4rls5cq040g7z8eagshxrw5ajy990';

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
  const spend = { token: WETH, gasEstimate: '1', session: 's' };
  const sponsored = preview({ kind: 'unshield', from: 'sponsor', fromAddress: null, maxFee: '0', gasPrice: '1', maxFeePerGas: null, maxPriorityFeePerGas: null, railgunFee: '250', amount: '100000', spend });
  expect(reviewOf('u', sponsored, 18)).toMatchObject({ kind: 'unshield', from: null, fee: null, railgunFee: '0.00000000000000025' });
  const paid = preview({ kind: 'transfer', from: 2, fromAddress: SECOND, to: ZK, spend });
  expect(reviewOf('t', paid, 18)).toMatchObject({ kind: 'transfer', from: SECOND, fee: '0.0000504', to: ZK, railgunFee: null });
});

test('the review of a make private says how many transactions are left, with RAILGUN\'s fee on the shield only', () => {
  const approve = preview({ kind: 'approve', to: RAILGUN, token: WETH, symbol: 'WETH', amount: '20000000000000000', left: 2, call: { to: WETH, data: '0x', value: '0' } });
  expect(swapReviewOf(payPreviewOf(approve, 1n))).toBeUndefined();
  expect(reviewOf('a', payPreviewOf(approve, 1n), 18)).toMatchObject({ kind: 'approve', to: RAILGUN, amount: '0.02', railgunFee: null, left: 2 });
  // A token such as USDT with an old allowance: an approve of 0 first, then the approve, then the shield.
  expect(reviewOf('a', payPreviewOf({ ...approve, amount: '0', left: 3 }, 1n), 18)).toMatchObject({ kind: 'approve', amount: '0', left: 3 });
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

test('a result can be cleared when it has been seen; a transaction that runs stays', () => {
  const sent = { ...IDLE, phase: 'sent', hash: '0xaa' } as const;
  expect(clearable({ ...IDLE, phase: 'sending' }, [])).toBe(false);
  expect(clearable({ ...IDLE, phase: 'failed' }, [])).toBe(true);
  // The record shows after the unlock that reads it: until then the transaction waits.
  expect(clearable(sent, [])).toBe(false);
  expect(clearable(sent, [record({})])).toBe(false);
  expect(clearable(sent, [record({ status: 'confirmed' })])).toBe(true);
  expect(clearable(sent, [record({ status: 'failed' })])).toBe(true);
  // Another copy of the spend went through: the record has its hash now, and keeps its ID.
  const other = record({ id: 'x', hash: '0xbb', status: 'confirmed' });
  expect(clearable({ ...sent, id: 'x' }, [other])).toBe(true);
  expect(recordOf({ ...sent, id: 'x' }, [record({ id: 'y' }), other])).toBe(other);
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

const USDC = SWAPS.sepolia!.usdc;
const ROUTER = SWAPS.sepolia!.router;
/** The one-time address that a private swap runs at. */
const ONE_TIME = '0x7702770277027702770277027702770277027702';
const sepolia = BUILT_IN_NETWORKS.find((n) => n.key === 'sepolia')!;

test("a form's payment, move and swap become the SDK's one request: a public address is its HD index", () => {
  const ask = (draft: Parameters<typeof payRequestOf>[0], to = '', n: typeof sepolia | undefined = sepolia, b: AccountsState | null = book) => payRequestOf(draft, to, b, n);
  const hidden = { network: 'sepolia', at: 'private' };
  const pay = { kind: 'send', from: 'public', to: 'typed', token: null, amount: '0.5', network: 'sepolia', address: SECOND.toUpperCase().replace('0X', '0x') } as const;
  expect(ask(pay, TO)).toEqual({ from: { network: 'sepolia', at: 3 }, to: { network: 'sepolia', at: TO }, token: null, amount: '0.5' });
  expect(ask({ ...pay, max: true }, TO).amount).toBe('max');
  expect(ask({ ...pay, from: 'private' }, ZK)).toEqual({ from: hidden, to: { network: 'sepolia', at: ZK }, token: null, amount: '0.5' });
  // From the address of a site, or with a locked book: not yet.
  expect(() => ask({ ...pay, address: SITE }, TO)).toThrow(new NotYet(SITE_PAYMENT));
  expect(() => ask(pay, TO, sepolia, null)).toThrow(SITE_PAYMENT);

  const move = { kind: 'move', to: 'private', token: WETH, amount: '0.02', network: 'sepolia', address: ME } as const;
  expect(ask(move)).toEqual({ from: { network: 'sepolia', at: 0 }, to: hidden, token: WETH, amount: '0.02' });
  expect(() => ask({ ...move, address: SITE })).toThrow(new NotYet(SITE_SHIELD));
  // Make public, also to the address of a site.
  expect(ask({ ...move, to: 'public', address: SITE })).toEqual({ from: hidden, to: { network: 'sepolia', at: SITE }, token: WETH, amount: '0.02' });

  const swap = { kind: 'swap', side: 'private', from: null, to: USDC, amount: '0.01', network: 'sepolia' } as const;
  expect(ask(swap)).toEqual({ from: hidden, to: hidden, token: null, amount: '0.01', buy: USDC });
  expect(ask({ ...swap, from: USDC.toUpperCase().replace('0X', '0x'), to: null })).toMatchObject({ token: USDC, buy: null });
  expect(ask({ ...swap, side: 'public', address: SECOND })).toMatchObject({ from: { at: 3 }, to: { at: 3 } });
  // A mainnet has the swap services: any pair.
  expect(ask({ ...swap, from: WETH, network: 'arbitrum' }, '', BUILT_IN_NETWORKS.find((n) => n.key === 'arbitrum')!)).toMatchObject({ token: WETH, buy: USDC });
  for (const pair of [{ from: WETH }, { to: WETH }, { from: USDC }, { to: null }]) expect(() => ask({ ...swap, ...pair })).toThrow(NotYet);
  expect(() => ask({ ...swap, to: WETH })).toThrow('Only ETH and USDC can be swapped on Sepolia now.');
  expect(() => ask(swap, '', { ...sepolia, builtIn: false })).toThrow(new NotYet('Swaps on Sepolia are not available yet.'));
  expect(() => payRequestOf(swap, '', book, undefined)).toThrow(NotYet);
  expect(() => ask({ ...swap, side: 'public', address: SITE })).toThrow(new NotYet(SITE_SWAP));
});

const details = { service: 'Uniswap', buy: USDC, buySymbol: 'USDC', buyDecimals: 6, quote: '25000000', minOut: '24750000', deadline: 2_000_000_000, calls: [], shield: [] };

test("the review of a private swap: the quote, the least, and RAILGUN's fees on the way out and back", () => {
  const spend = { token: WETH, gasEstimate: '1', session: 's', swap: details };
  const p = preview({ kind: 'swap', from: 'sponsor', fromAddress: null, to: ONE_TIME, amount: '10000000000000000', railgunFee: '25000000000000', maxFee: '0', spend });
  expect(swapReviewOf(payPreviewOf(p, 1n, 25))).toEqual({ token: USDC, service: 'Uniswap', quote: '25', least: '24.75', backFee: 25, arrives: '24.688125' });
  expect(reviewOf('w', payPreviewOf(p, 1n, 25), 18)).toEqual({
    id: 'w',
    kind: 'swap',
    to: ONE_TIME,
    from: null,
    amount: '0.01',
    fee: null,
    railgunFee: '0.000025',
    left: 1,
    // 24.75 USDC less 0.25%, rounded down as RAILGUN's contract takes it.
    swap: { token: USDC, service: 'Uniswap', quote: '25', least: '24.75', backFee: 25, arrives: '24.688125' },
  });
  expect(reviewOf('w', { ...p, from: 0, fromAddress: ME, maxFee: '50400000000000' }, 18)).toMatchObject({ from: ME, fee: '0.0000504' });
});

test('the review of a public swap: no RAILGUN fee; a swap of USDC has the approve of Permit2 and its approve of the router first', () => {
  const swap = preview({ kind: 'public-swap', to: ROUTER, amount: '10000000000000000', swap: details });
  expect(reviewOf('p', payPreviewOf(swap, 1n), 18)).toMatchObject({ kind: 'swap', from: ME, railgunFee: null, left: 1, swap: { quote: '25', least: '24.75', backFee: null, arrives: '24.75' } });
  const toPermit2 = preview({ kind: 'approve', to: PERMIT2, token: USDC, symbol: 'USDC', decimals: 6, amount: '5000000', left: 3, buy: null });
  expect(reviewOf('a', payPreviewOf(toPermit2, 1n), 18)).toMatchObject({ kind: 'approve', amount: '5', left: 3, spender: 'Permit2' });
  expect(reviewOf('a', payPreviewOf({ ...toPermit2, to: ROUTER, left: 2 }, 1n), 18)).toMatchObject({ kind: 'approve', amount: '5', left: 2, spender: "Uniswap's router" });
  // A swap service takes the token itself: one approve.
  expect(reviewOf('a', payPreviewOf({ ...toPermit2, to: getAddress(CONTRACTS.KyberSwap), left: 2 }, 1n), 18)).toMatchObject({ kind: 'approve', amount: '5', left: 2, spender: 'KyberSwap' });
  expect(reviewOf('a', payPreviewOf({ ...toPermit2, to: RAILGUN, buy: undefined }, 1n), 18).spender).toBeUndefined();
  expect(reviewOf('a', toPermit2, 18).swap).toBeUndefined();
});

test('what the screens show of a swap comes from the preview that the core keeps', () => {
  const spend = { token: WETH, gasEstimate: '1', session: 's', swap: details };
  const own = preview({ kind: 'swap', from: 'sponsor', fromAddress: null, to: ONE_TIME, amount: '10000000000000000', spend });
  // A private swap has no public address of the wallet.
  expect(runningOf({ preview: own, amount: '0.01' }, [ME])).toEqual({ draft: { kind: 'swap', side: 'private', from: null, to: USDC, amount: '0.01', network: 'sepolia', address: '' }, approve: null });
  const sold = preview({ kind: 'public-swap', to: ROUTER, token: USDC, decimals: 6, amount: '5000000', swap: { ...details, buy: null } });
  expect(runningOf({ preview: sold, amount: '5' })).toEqual({ draft: { kind: 'swap', side: 'public', from: USDC, to: null, amount: '5', network: 'sepolia', address: ME }, approve: null });
  // An approve of the swap: its amount is the allowance, and the swap keeps the amount of its draft.
  const approve = preview({ kind: 'approve', to: PERMIT2, token: USDC, decimals: 6, amount: '5000000', buy: null });
  expect(runningOf({ preview: approve, amount: '5' })).toEqual({ draft: { kind: 'swap', side: 'public', from: USDC, to: null, amount: '5', network: 'sepolia', address: ME }, approve: '5' });
  expect(runningOf({ preview: { ...approve, buy: WETH }, amount: '5' }).draft).toMatchObject({ kind: 'swap', to: WETH });
  // An approve that buys nothing is a make private's.
  expect(runningOf({ preview: { ...approve, to: RAILGUN, buy: undefined }, amount: '5' }).draft?.kind).toBe('move');
});

test("a swap's record is an activity with the pair and what it sold; an approve of a swap says so", () => {
  const zk = '0zk1me';
  const send: SendState = {
    phase: 'ready',
    transactions: [
      record({ id: 'w', buy: USDC, kind: 'swap', account: zk, to: ONE_TIME, status: 'confirmed', amount: '10000000000000000' }),
      record({ id: 'b', buy: null, kind: 'swap', account: ME, to: ONE_TIME, token: USDC, decimals: 6, amount: '1000000', status: 'failed' }),
      record({ id: 'p', buy: null, kind: 'public-swap', to: ROUTER, token: USDC, decimals: 6, amount: '5000000' }),
      record({ id: 'r', buy: null, kind: 'approve', to: ROUTER, token: USDC, decimals: 6, amount: '5000000' }),
      record({ id: 'a', buy: null, kind: 'approve', to: PERMIT2, token: USDC, decimals: 6, amount: '5000000' }),
      record({ id: 's', kind: 'approve', to: RAILGUN, token: WETH, amount: '1' }),
    ],
    error: null,
  };
  const rows = activityOf(send, networks, book);
  expect(rows.map((r) => [r.id, r.kind, r.side, r.token, r.amount, r.toToken, r.toAmount, r.address, r.approves, r.status])).toEqual([
    // What a swap gave is not in its record: no `toAmount`. The account that paid a private swap's fee is not its address.
    ['w', 'swap', 'private', null, '0.01', USDC, undefined, undefined, undefined, 'confirmed'],
    ['b', 'swap', 'private', USDC, '1', null, undefined, undefined, undefined, 'failed'],
    ['p', 'swap', 'public', USDC, '5', null, undefined, ME, undefined, 'pending'],
    ['r', 'approve', 'public', USDC, '5', undefined, undefined, ME, 'swap', 'pending'],
    ['a', 'approve', 'public', USDC, '5', undefined, undefined, ME, 'swap', 'pending'],
    ['s', 'approve', 'public', WETH, '0.000000000000000001', undefined, undefined, ME, undefined, 'pending'],
  ]);
});
