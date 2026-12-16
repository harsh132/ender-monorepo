// `bun test` in apps/extension: the activity of the real wallet, the SDK's records joined with the
// private history, on fixtures of the SDK's shapes.
import { expect, test } from 'bun:test';

import { BUILT_IN_NETWORKS, BUILT_IN_TOKENS, RAILGUN_WRAPPED, SWAPS } from '@ender/sdk';
import type { AccountsState, NetworksState, PrivateActivity, PrivateHistoryState, PrivateMove, SendState, TokensState, TxRecord } from '@ender/sdk';

import { recentOf } from '../src/search';
import { paidTo, receiversOf } from '../src/send';
import type { Activity } from '../src/wallet';
import { activityOf, historyOf, joinActivity, portfolioOf } from '../src/wallet/adapt';

const SEPOLIA = 11155111;
const WETH = RAILGUN_WRAPPED.sepolia!;
const USDC = SWAPS.sepolia!.usdc;
/** A token that the list does not have yet. */
const NEW_TOKEN = '0x4444444444444444444444444444444444444444';
const ME = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';
const OUTSIDE = '0x2222222222222222222222222222222222222222';
/** What the history names as the receiver of a make public of the native currency: RAILGUN's relay contract. */
const RELAY = '0x5555555555555555555555555555555555555555';
const SENDER = '0zk1qyn4x8w2ks6pj3vd9ha5ul7mf0re2gb8qt4zc6wy1sk3dh9pl5jf7xn2qqqqqqqqqqqqqqqqqqqqva8mr4ue6zq0ty3gc5kd7wh9sp1nb3lj6xa8vr2me4u7rv9';
const THEM = '0zk1qyk9nn28x0u3rwn5pknglda68wrn7gw6anjw8gg94mcj6eq5u48tlrv7j6fe3z53lama02nutwtcqc979wnce0qwly4y7w4rls5cq040g7z8eagshxrw5ajy990';

const networks: NetworksState = { phase: 'ready', networks: [...BUILT_IN_NETWORKS], active: BUILT_IN_NETWORKS.find((n) => n.key === 'sepolia')!, showTestnets: true, error: null };
const tokens: TokensState = { phase: 'ready', tokens: BUILT_IN_TOKENS[SEPOLIA]!.map((t) => ({ ...t, chainId: SEPOLIA, builtIn: true })), error: null };
const book: AccountsState = { phase: 'ready', accounts: [{ index: 0, address: ME, label: 'Account 1', autoShield: false, createdAt: 1, archived: false }], next: null, error: null };

const move = (token: string, raw: string, patch: Partial<PrivateMove> = {}): PrivateMove => ({ token, symbol: '?', builtIn: true, raw, amount: '?', address: null, memo: null, ...patch });
const item = (txid: string, patch: Partial<PrivateActivity> = {}): PrivateActivity => ({
  network: 'sepolia',
  chainId: SEPOLIA,
  txid,
  time: 1_000,
  block: 10,
  kind: 'receive',
  received: [],
  sent: [],
  unshielded: [],
  broadcasterFee: null,
  nfts: false,
  ...patch,
});
const historyState = (...items: PrivateActivity[]): PrivateHistoryState => ({ items, errors: {} });
const rowsOf = (...items: PrivateActivity[]): Activity[] => historyOf(historyState(...items), networks, tokens, book);

const record = (patch: Partial<TxRecord>): TxRecord => ({
  id: `${SEPOLIA}:${patch.hash}`,
  chainId: SEPOLIA,
  hash: '0xaa',
  account: ME,
  kind: 'swap',
  status: 'confirmed',
  to: RELAY,
  token: null,
  symbol: 'ETH',
  decimals: 18,
  amount: '2000000000000000',
  submittedAt: 5_000,
  confirmedAt: null,
  blockNumber: null,
  ...patch,
});
const sent = (...transactions: TxRecord[]): SendState => ({ phase: 'ready', transactions, error: null });

test('a private receive has the amount, the token, and the sender\'s address and text as the sender wrote them', () => {
  expect(rowsOf(item('0xR1', { received: [move(USDC, '1500000', { address: SENDER, memo: 'for <b>lunch</b>' })] }))).toEqual([
    { id: `${SEPOLIA}:0xr1`, kind: 'receive', side: 'private', token: USDC, amount: '1.5', counterparty: SENDER, memo: 'for <b>lunch</b>', usd: null, network: 'sepolia', at: 1_000, hash: '0xr1', status: 'confirmed' },
  ]);
  // A receive with no sender has no sender, and no text.
  const [bare] = rowsOf(item('0xr2', { received: [move(WETH, '10')] }));
  expect(bare).toMatchObject({ kind: 'receive', token: null, amount: '0.00000000000000001' });
  expect(bare).not.toHaveProperty('counterparty');
  expect(bare).not.toHaveProperty('memo');
});

test('each kind of the history alone shows as what it is', () => {
  const rows = rowsOf(
    // A make private: the history does not give the address that made it.
    item('0x01', { kind: 'shield', received: [move(WETH, '9975')] }),
    // A make public to one of the wallet's accounts.
    item('0x02', { kind: 'unshield', unshielded: [move(USDC, '1000000', { address: ME.toUpperCase().replace('0X', '0x') })] }),
    // A payment of a token from the private balance to a 0x address outside the wallet.
    item('0x03', { kind: 'unshield', unshielded: [move(USDC, '2000000', { address: OUTSIDE })] }),
    // A payment of the native currency: the history names RAILGUN's relay contract, which is no receiver.
    item('0x04', { kind: 'other', unshielded: [move(WETH, '1000', { address: RELAY })], received: [move(WETH, '1')], broadcasterFee: move(WETH, '1') }),
    // A private payment to another 0zk address.
    item('0x05', { kind: 'send', sent: [move(USDC, '3000000', { address: THEM })] }),
    // A swap: USDC came back for the WETH that left. RAILGUN calls it Unknown.
    item('0x06', { kind: 'other', unshielded: [move(WETH, '2000', { address: RELAY })], received: [move(USDC, '4200000')] }),
    // It moved NFTs too.
    item('0x07', { received: [move(USDC, '1')], nfts: true }),
  );
  expect(rows.map((r) => [r.hash, r.kind, r.side, r.token, r.amount, r.counterparty ?? null, r.address ?? null])).toEqual([
    ['0x01', 'shield', 'public', null, '0.000000000000009975', null, null],
    ['0x02', 'unshield', 'private', USDC, '1', null, ME],
    ['0x03', 'send', 'private', USDC, '2', OUTSIDE, null],
    ['0x04', 'send', 'private', null, '0.000000000000001', null, null],
    ['0x05', 'send', 'private', USDC, '3', THEM, null],
    ['0x06', 'swap', 'private', null, '0.000000000000002', null, null],
    ['0x07', 'receive', 'private', USDC, '0.000001', null, null],
  ]);
  expect(rows[5]).toMatchObject({ toToken: USDC, toAmount: '4.2' });
  expect(rows[6]!.nfts).toBe(true);
  expect(rows.slice(0, 6).every((r) => r.nfts === undefined && r.usd === null && r.status === 'confirmed')).toBe(true);
});

test('what a swap gave is what the private balance got of the bought token: a fee note to the wallet itself comes in and leaves', () => {
  // A swap of USDC for ETH from another wallet app with the same phrase: the swap's WETH and the fee note of 1 wei come in; the fee note leaves as the fee.
  const [swap] = rowsOf(item('0x0a', { kind: 'other', unshielded: [move(USDC, '1000000', { address: RELAY })], received: [move(WETH, '500'), move(WETH, '1')], broadcasterFee: move(WETH, '1') }));
  expect(swap).toMatchObject({ kind: 'swap', token: USDC, amount: '1', toToken: null, toAmount: '0.0000000000000005' });
});

test('a row waits for a token that the list does not have yet; NFTs alone have no row; a locked list gives nothing', () => {
  expect(rowsOf(item('0x0b', { received: [move(NEW_TOKEN, '5')] }))).toEqual([]);
  expect(historyOf(historyState(item('0x0b', { received: [move(NEW_TOKEN, '5')] })), networks, { ...tokens, tokens: [...tokens.tokens, { address: NEW_TOKEN, symbol: 'NEW', name: 'New', decimals: 0, chainId: SEPOLIA, builtIn: false }] })[0]).toMatchObject({ token: NEW_TOKEN, amount: '5' });
  expect(rowsOf(item('0x0c', { nfts: true }))).toEqual([]);
  expect(historyOf(historyState(item('0x0d', { received: [move(USDC, '1')] })), networks, { ...tokens, phase: 'locked' })).toEqual([]);
  expect(historyOf(null, networks, tokens)).toEqual([]);
});

test('one row for one transaction: a private transaction that the wallet sent is its record, with what the swap gave from the history', () => {
  const swap = record({ hash: '0xAA', buy: USDC, submittedAt: 5_000 });
  const payment = record({ hash: '0xbb', kind: 'transfer', to: THEM, token: USDC, symbol: 'USDC', decimals: 6, amount: '3000000', account: ME, submittedAt: 4_000 });
  const records = activityOf(sent(swap, payment), networks, book);
  const history = rowsOf(
    item('0xaa', { kind: 'other', time: 6_000, unshielded: [move(WETH, '1999995', { address: RELAY })], received: [move(USDC, '4200000')] }),
    item('0xBB', { kind: 'send', time: 4_500, sent: [move(USDC, '3000000', { address: THEM })] }),
    item('0xcc', { time: 3_000, received: [move(USDC, '1000000', { address: SENDER })] }),
  );
  const rows = joinActivity(records, history);
  expect(rows.map((r) => r.hash?.toLowerCase())).toEqual(['0xaa', '0xbb', '0xcc']);
  // The record's kind, time, amount (what was asked) and state; the history's amount out of the swap.
  expect(rows[0]).toEqual({ ...records[0]!, toAmount: '4.2' });
  expect(rows[0]!.at).toBe(5_000);
  expect(rows[0]!.amount).toBe('0.002');
  expect(rows[1]).toEqual(records[1]!);
  expect(rows[2]).toMatchObject({ kind: 'receive', counterparty: SENDER });
});

test('a swap that failed, or that no block has yet, gave nothing that the wallet knows', () => {
  const back = item('0xaa', { kind: 'other', unshielded: [move(WETH, '2000', { address: RELAY })], received: [move(USDC, '4200000')] });
  for (const status of ['failed', 'pending'] as const) {
    const [row] = joinActivity(activityOf(sent(record({ hash: '0xaa', status })), networks, book), rowsOf(back));
    expect(row).toMatchObject({ kind: 'swap', status });
    expect(row).not.toHaveProperty('toAmount');
  }
  // The relay contract shields back what it sold: the history has no other token, so no swap.
  const [failed] = joinActivity(activityOf(sent(record({ hash: '0xaa', status: 'failed' })), networks, book), rowsOf(item('0xaa', { kind: 'other', unshielded: [move(WETH, '2000', { address: RELAY })], received: [move(WETH, '1999')] })));
  expect(failed).not.toHaveProperty('toAmount');
});

test('a spend whose hash is not known yet is a row of its own, also next to another one and the history', () => {
  const waits = (id: string) => record({ id, hash: null, kind: 'unshield', to: OUTSIDE, status: 'pending' });
  const rows = joinActivity(activityOf(sent(waits('a'), waits('b')), networks, book), rowsOf(item('0xaa', { received: [move(USDC, '1')] })));
  expect(rows.map((r) => [r.id.slice(0, 1), r.hash]).slice(0, 2)).toEqual([
    ['a', null],
    ['b', null],
  ]);
  expect(rows).toHaveLength(3);
});

test('a row of an unknown time is not new: it comes after every row with a time, in the history\'s order', () => {
  const records = activityOf(sent(record({ hash: '0x10', kind: 'send', to: OUTSIDE, submittedAt: 100 })), networks, book);
  const history = rowsOf(item('0x20', { time: 50, received: [move(USDC, '1')] }), item('0x30', { time: null, block: 9, received: [move(USDC, '2')] }), item('0x40', { time: null, block: 3, received: [move(USDC, '3')] }));
  expect(joinActivity(records, history).map((r) => [r.hash, r.at])).toEqual([
    ['0x10', 100],
    ['0x20', 50],
    ['0x30', null],
    ['0x40', null],
  ]);
});

test('what the list feeds: a receive is no payment to its sender; a payment of the history alone counts; the relay contract is never offered', () => {
  const rows = joinActivity(
    activityOf(sent(record({ hash: '0x10', kind: 'send', to: OUTSIDE, submittedAt: 100 })), networks, book),
    rowsOf(
      item('0x20', { received: [move(USDC, '1', { address: SENDER })] }),
      item('0x30', { kind: 'send', time: null, sent: [move(USDC, '1', { address: THEM })] }),
      item('0x40', { kind: 'other', unshielded: [move(WETH, '1000', { address: RELAY })] }),
      // A swap of a token that failed on another device: the relay contract shields back what it sold.
      item('0x50', { kind: 'other', unshielded: [move(USDC, '1000000', { address: RELAY })], received: [move(USDC, '995000')] }),
    ),
  );
  expect(rows.find((r) => r.hash === '0x50')).not.toHaveProperty('counterparty');
  expect(paidTo(rows, SENDER)).toEqual({ times: 0, last: null });
  // A payment of an unknown time counts, with no "last" time.
  expect(paidTo(rows, THEM)).toEqual({ times: 1, last: null });
  expect(paidTo(rows, OUTSIDE)).toEqual({ times: 1, last: 100 });
  expect(receiversOf(rows)).toEqual([OUTSIDE, THEM]);
  expect(recentOf([], rows, []).map((h) => h.title)).not.toContain(expect.stringContaining(SENDER.slice(0, 6)));
});

test('a network whose history did not load says why, next to its scan', () => {
  const scans = portfolioOf({
    networks,
    tokens,
    prices: null,
    publicBalances: null,
    balances: { phase: 'ready', railgunAddress: '0zk1', balances: [], scans: [{ network: 'sepolia', status: 'done', progress: 1, checkedAt: 1, error: null, failures: 0, updatedAt: 1, readyAt: null, txidPaused: false }], error: null },
    privateHistory: { items: [], errors: { sepolia: 'Could not load RAILGUN wallet transaction history.' } },
  }).scans;
  expect(scans).toEqual([{ network: 'sepolia', status: 'done', progress: 1, error: null, retry: true, history: 'Could not load RAILGUN wallet transaction history.' }]);
});

test("a site's transaction: a row of its own, with the site of its address, and its receiver never offered as one", () => {
  const SITE = '0x7777777777777777777777777777777777777777';
  const CONTRACT = '0x8888888888888888888888888888888888888888';
  const sites = { phase: 'ready' as const, sites: [{ origin: 'app.example.org', address: SITE, firstSeenAt: 1, lastUsedAt: 1, connected: true, name: null, iconUri: null, verification: 'BROWSER' as const }], error: null };
  const records = sent(
    // A call of a contract with 0.01 ETH, a new contract, and a batch (the record's `to` is the address itself).
    record({ hash: '0xs1', kind: 'site', account: SITE, to: CONTRACT, amount: '10000000000000000', status: 'pending', submittedAt: 9_000 }),
    record({ hash: '0xs2', kind: 'site', account: SITE, to: null, amount: '0', status: 'failed', submittedAt: 8_000 }),
    record({ hash: '0xs3', kind: 'site', account: SITE, to: SITE, amount: '3', status: 'confirmed', submittedAt: 7_000 }),
    // A payment of the wallet's own, to the same contract's address: the only receiver that a form may offer.
    record({ hash: '0xp1', kind: 'send', account: ME, to: OUTSIDE, amount: '1', submittedAt: 6_000 }),
  );
  const rows = activityOf(records, networks, book, sites as never);
  expect(rows.slice(0, 3)).toEqual([
    { id: `${SEPOLIA}:0xs1`, kind: 'site', side: 'public', site: { origin: 'https://app.example.org', to: CONTRACT, calls: false }, token: null, amount: '0.01', usd: null, network: 'sepolia', address: SITE, at: 9_000, hash: '0xs1', status: 'pending' },
    { id: `${SEPOLIA}:0xs2`, kind: 'site', side: 'public', site: { origin: 'https://app.example.org', to: null, calls: false }, token: null, amount: '0', usd: null, network: 'sepolia', address: SITE, at: 8_000, hash: '0xs2', status: 'failed' },
    // A batch: the address itself is no receiver.
    { id: `${SEPOLIA}:0xs3`, kind: 'site', side: 'public', site: { origin: 'https://app.example.org', to: null, calls: true }, token: null, amount: '0.000000000000000003', usd: null, network: 'sepolia', address: SITE, at: 7_000, hash: '0xs3', status: 'confirmed' },
  ]);
  for (const row of rows.slice(0, 3)) expect(row).not.toHaveProperty('counterparty');
  // A site that the list does not have any more: the row stays, with no site.
  expect(activityOf(records, networks, book, null)[0]!.site).toEqual({ origin: null, to: CONTRACT, calls: false });
  // What the forms and the search offer: the wallet's own payment only, never a site's contract or address.
  expect(receiversOf(rows)).toEqual([OUTSIDE]);
  expect(paidTo(rows, CONTRACT)).toEqual({ times: 0, last: null });
  expect(paidTo(rows, SITE)).toEqual({ times: 0, last: null });
  const recent = JSON.stringify(recentOf([], rows, []));
  expect(recent).not.toContain(CONTRACT.slice(2, 10));
  expect(recent).not.toContain(SITE.slice(2, 10));
});
