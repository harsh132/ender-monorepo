// `bun test` in packages/sdk: the one way to pay, move and swap: which transaction a request needs,
// who pays its network fee, what "Max" is, and what a preview says of the whole payment.
import { afterAll, expect, test } from 'bun:test';

import { BUILT_IN_NETWORKS, SWAPS, SendError, createPay, type NetworkInfo, type PayRequest, type SendPreview } from '../src';
import { sameAsset, candidatesOf, maxCall, maxPreview, payPreviewOf, payerOf, richest, roomFor, routeOf } from '../src/pay';

const ME = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';
const SECOND = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
const SITE = '0x1111111111111111111111111111111111111111';
const TO = '0x2222222222222222222222222222222222222222';
const RAILGUN = '0x3333333333333333333333333333333333333333';
const WETH = '0xfff9976782d46cc05630d1f6ebab18b2324d6b14';
const USDC = SWAPS.sepolia!.usdc;
const ZK = `0zk1${'q'.repeat(123)}`;
const OTHER_ZK = `0zk1${'p'.repeat(123)}`;

const preview = (patch: Partial<SendPreview> = {}): SendPreview => ({
  kind: 'send',
  network: 'sepolia',
  chainId: 11155111,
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

const at = (where: 'private' | number | string) => ({ network: 'sepolia', at: where });
const ask = (from: 'private' | number, to: 'private' | number | string, more: Partial<PayRequest> = {}): PayRequest => ({ from: at(from) as PayRequest['from'], to: at(to), token: null, amount: '0.5', ...more });

test('the transaction of a request: from where, to where, and what arrives', () => {
  const route = (r: PayRequest) => routeOf(r, ZK);
  expect(route(ask(0, TO))).toBe('send');
  expect(route(ask(0, 1))).toBe('send');
  expect(route(ask(0, 'private'))).toBe('shield');
  // The wallet's own 0zk address is its private balance, however it is written.
  expect(route(ask(0, ` ${ZK.toUpperCase()} `))).toBe('shield');
  expect(route(ask('private', TO))).toBe('unshield');
  expect(route(ask('private', 1))).toBe('unshield');
  expect(route(ask('private', OTHER_ZK))).toBe('transfer');
  expect(route(ask('private', 'private', { buy: USDC }))).toBe('private-swap');
  expect(route(ask(1, 1, { token: USDC, buy: null }))).toBe('public-swap');
  // Across the two balances: from the private one to any 0x address, from a public one to the own private one.
  for (const to of [1, TO]) expect(route(ask('private', to, { buy: USDC }))).toBe('private-swap');
  for (const to of ['private', ZK]) expect(route(ask(0, to, { buy: USDC }))).toBe('public-swap');
  // To another network, to any public address: a bridge, with or without another asset.
  for (const at of [0, 1, TO]) for (const buy of [undefined, USDC]) {
    expect(route({ ...ask('private', TO, { buy }), to: { network: 'ethereum', at } })).toBe('private-swap');
    expect(route({ ...ask(0, TO, { buy }), to: { network: 'ethereum', at } })).toBe('public-swap');
  }
  // The same asset on both sides is no swap.
  expect(route(ask(0, TO, { token: USDC, buy: USDC.toUpperCase().replace('0X', '0x') }))).toBe('send');
});

test('where money cannot go: public money to another 0zk address, its own place, a private balance on another network', () => {
  const route = (r: PayRequest, own: string | null = ZK) => () => routeOf(r, own);
  expect(route(ask(0, OTHER_ZK))).toThrow('Public money can go to your own private balance only.');
  // With the private balance not open, no 0zk address is known as the wallet's: the refusal says that.
  expect(route(ask(0, ZK), null)).toThrow('The private balance is not open yet.');
  expect(route(ask('private', 'private'))).toThrow('the same private balance');
  expect(route(ask('private', ZK))).toThrow('the same private balance');
  for (const from of [0, 'private'] as const) for (const at of ['private', ZK, OTHER_ZK]) expect(route({ ...ask(from, TO), to: { network: 'ethereum', at } })).toThrow('arrives at a public address');
  for (const to of [1, TO, OTHER_ZK]) expect(route(ask(0, to, { buy: USDC }))).toThrow('gives to the same address, or to your own private balance');
  expect(route(ask('private', OTHER_ZK, { buy: USDC }))).toThrow('cannot give to the private balance of someone else');
});

test('"Max" of the native currency is the balance less the most fee, to the last unit', () => {
  const balance = 3_000_000_000_000_000_000n;
  const max = maxPreview(preview(), balance);
  // The amount and the most fee are the whole balance: the gas and the fees stay those of the preview.
  expect(BigInt(max.amount) + BigInt(max.maxFee)).toBe(balance);
  expect(max).toEqual({ ...preview(), amount: '2999949600000000000' });
  // A balance that cannot pay the fee: no amount is left.
  expect(() => maxPreview(preview(), 50_400_000_000_000n)).toThrow(new SendError('There is not enough ETH to pay the network fee.', 'insufficient-funds'));
  expect(() => maxPreview(preview({ token: '0xabc' }), balance)).toThrow();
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

test('"Max" of a make private of the native currency is the balance less the most fee, with the gas of the first preview', () => {
  const balance = 1_000_000_000_000_000_000n;
  const first = preview({ kind: 'shield', to: RAILGUN, amount: '1', gasLimit: '120000', maxFee: '240000000000000' });
  const second = preview({ kind: 'shield', to: RAILGUN, amount: (balance - 240_000_000_000_000n).toString(), gasLimit: '120600', maxFee: '200000000000000', maxFeePerGas: '1' });
  const max = maxCall(first, second, balance);
  expect(BigInt(max.amount) + BigInt(max.maxFee)).toBe(balance);
  expect(max).toEqual({ ...second, gasLimit: '120000', maxFeePerGas: first.maxFeePerGas, maxFee: '240000000000000' });
  // A second estimate that the first gas limit cannot hold, or another balance: no review.
  expect(() => maxCall(first, { ...second, gasLimit: '150000' }, balance)).toThrow('The network fee changed.');
  expect(() => maxCall(first, second, balance + 1n)).toThrow('The balance changed.');
  expect(() => maxCall(first, { ...second, token: WETH }, balance)).toThrow();
  // A public swap of the native currency: the same rule. A payment has `maxPreview`.
  const swap = { ...first, kind: 'public-swap' } as const;
  expect(maxCall(swap, { ...second, kind: 'public-swap' }, balance)).toMatchObject({ kind: 'public-swap', gasLimit: '120000', maxFee: '240000000000000' });
  expect(() => maxCall(swap, second, balance)).toThrow();
  expect(() => maxCall(preview(), preview(), balance)).toThrow();
  // The first preview gets 10% more gas limit, and its most fee with it: the second one's own check passes.
  expect(roomFor(first)).toMatchObject({ gasLimit: '132000', maxFee: '264000000000000' });
});

test('what a preview says of the payment: the transactions left, its own amount, and what arrives after the fees', () => {
  // The service that gives an approve knows what comes after it.
  expect(payPreviewOf(preview({ kind: 'approve', to: RAILGUN, token: WETH, amount: '0', left: 3 }), 20n)).toMatchObject({ amount: '0', paid: '20', left: 3, arrives: null });
  expect(payPreviewOf(preview({ kind: 'shield', amount: '10000', railgunFee: '25' }), 10_000n)).toMatchObject({ left: 1, arrives: { token: null, quote: '9975', least: '9975' } });
  expect(payPreviewOf(preview({ amount: '7' }), 7n).arrives).toMatchObject({ quote: '7', least: '7' });
  // A swap: the bought token, and for a private one less RAILGUN's fee on the way back, rounded as its contract does.
  const swap = { service: 'Uniswap', buy: USDC, buySymbol: 'USDC', buyDecimals: 6, quote: '25000000', minOut: '24750001', deadline: 1, calls: [], shield: [] };
  const arrives = { token: USDC, symbol: 'USDC', decimals: 6 };
  expect(payPreviewOf(preview({ kind: 'swap', spend: { token: WETH, gasEstimate: '1', session: 's', swap } }), 1n, 25)).toMatchObject({ backFee: 25, arrives: { ...arrives, quote: '24937500', least: '24688126' } });
  expect(payPreviewOf(preview({ kind: 'public-swap', swap }), 1n)).toMatchObject({ backFee: null, arrives: { ...arrives, quote: '25000000', least: '24750001' } });
  // From a public address into the private balance: exactly the least goes in, and the rest stays at the address.
  expect(payPreviewOf(preview({ kind: 'public-swap', swap, receiver: 'private' }), 1n, 25)).toMatchObject({ backFee: 25, arrives: { ...arrives, quote: '24688126', least: '24688126' } });
});

/** An RPC that answers `eth_getBalance` and an ERC-20's `balanceOf` from a table. */
const held: Record<string, bigint> = {};
const server = Bun.serve({
  port: 0,
  fetch: async (req) => {
    const body = (await req.json()) as { id: number; method: string; params: [string | { to: string; data: string }] } | { id: number; method: string; params: [string | { to: string; data: string }] }[];
    const answer = ({ id, method, params: [p] }: { id: number; method: string; params: [string | { to: string; data: string }] }) => {
      const key = typeof p === 'string' ? p.toLowerCase() : `0x${p.data.slice(-40)}:${p.to.toLowerCase()}`;
      return { jsonrpc: '2.0', id, result: method === 'eth_chainId' ? '0xaa36a7' : `0x${(held[key] ?? 0n).toString(16).padStart(64, '0')}` };
    };
    return Response.json(Array.isArray(body) ? body.map(answer) : answer(body));
  },
});
afterAll(() => void server.stop(true));

const [MAINNET, POLYGON, ARBITRUM] = ['ethereum', 'polygon', 'arbitrum'].map((key) => ({ ...BUILT_IN_NETWORKS.find((n) => n.key === key)!, rpcUrls: [`http://127.0.0.1:${server.port}`] })) as [NetworkInfo, NetworkInfo, NetworkInfo];
const ARB = '0x912ce59144191c1204e64559fe8253a0e49e6548';
const USDT0 = '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9';
const USDT = '0xdac17f958d2ee523a2206206994597c13d831ec7';

/** The service on fakes that record what they were asked, and give a preview of it. */
const payOn = (o: { sponsored?: boolean; spendable?: string; swaps?: boolean } = {}) => {
  const asked: [string, Record<string, unknown>][] = [];
  const sent: string[] = [];
  const net: NetworkInfo = { ...BUILT_IN_NETWORKS.find((n) => n.key === 'sepolia')!, rpcUrls: [`http://127.0.0.1:${server.port}`] };
  const store = <S>(s: unknown) => ({ getState: () => s as S, subscribe: () => () => {} });
  const raw = (text: string, token: unknown) => BigInt(Math.round(Number(text) * 10 ** (token === USDC ? 6 : 18))).toString();
  const fake = (name: string, kind: (d: Record<string, unknown>) => SendPreview['kind']) => async (d: never) => {
    const draft = d as Record<string, unknown>;
    asked.push([name, draft]);
    const token = (draft.token ?? draft.sell ?? null) as string | null;
    return preview({ kind: kind(draft), token, decimals: token === USDC ? 6 : 18, amount: raw(draft.amount as string, token), from: draft.from as number, ...(draft.from === 'sponsor' ? { fromAddress: null, maxFee: '0' } : {}) });
  };
  const sender = (name: string) => async (p: SendPreview) => (sent.push(`${name} ${p.kind}`), '0xaa');
  const pay = createPay({
    engine: { send: async () => ({ shield: 25, unshield: 25 }) } as never,
    networks: store({ phase: 'ready', networks: [net, MAINNET, ARBITRUM] }),
    tokens: store({ phase: 'ready', tokens: [{ chainId: net.chainId, address: USDC, symbol: 'USDC', decimals: 6 }, { chainId: net.chainId, address: WETH, symbol: 'WETH', decimals: 18 }, { chainId: 42161, address: ARB, symbol: 'ARB', decimals: 18 }, { chainId: 42161, address: USDT0, symbol: 'USDT0', decimals: 6 }] }),
    accounts: store({ accounts: [{ index: 0, address: ME, archived: false }, { index: 1, address: SECOND, archived: false }] }) as never,
    balances: store({ railgunAddress: ZK, balances: o.spendable ? [{ network: 'sepolia', token: WETH, bucket: 'Spendable', raw: o.spendable }, { network: 'sepolia', token: WETH, bucket: 'ShieldPending', raw: '999' }] : [] }),
    send: { preview: fake('send', () => 'send'), send: sender('send') } as never,
    shield: { preview: fake('shield', (d) => (d.token ? 'approve' : 'shield')) } as never,
    spend: { preview: fake('spend', (d) => d.kind as 'unshield'), previewSwap: fake('spend.swap', () => 'swap'), send: sender('spend') } as never,
    publicSwap: { preview: fake('publicSwap', () => 'public-swap'), send: sender('publicSwap') } as never,
    sponsor: o.sponsored ? { chainIds: [net.chainId] } : undefined,
    swaps: o.swaps ? { services: () => [{ name: 'A', contract: TO }] } : undefined,
  });
  return { pay, asked, sent };
};

test('a private payment: the sponsor pays where it serves; else one estimate, and the account of the rule', async () => {
  const a = payOn({ sponsored: true });
  await a.pay.preview(ask('private', 1));
  // The account's place becomes its address.
  expect(a.asked).toEqual([['spend', { network: 'sepolia', amount: '0.5', kind: 'unshield', token: null, to: SECOND, from: 'sponsor' }]]);
  expect((await a.pay.preview(ask('private', OTHER_ZK))).kind).toBe('transfer');

  Object.assign(held, { [ME]: 10n ** 18n, [SECOND]: 10n ** 17n });
  const b = payOn();
  // The richest account prices it; the receiver pays, as the chain shows it anyway.
  expect(await b.pay.preview(ask('private', 1))).toMatchObject({ from: 1, fromAddress: SECOND, left: 1 });
  expect(b.asked.map(([, d]) => d.from)).toEqual([0]);
  expect(await b.pay.preview(ask('private', TO))).toMatchObject({ from: 0, fromAddress: ME });
  Object.assign(held, { [ME]: 0n, [SECOND]: 1n });
  await expect(b.pay.preview(ask('private', TO))).rejects.toThrow('no account has enough ETH to pay it');
});

test('"Max": the whole spendable private balance; a token\'s whole public balance; of ETH, the balance less the most fee', async () => {
  const max = { amount: 'max' } as const;
  const a = payOn({ sponsored: true, spendable: '1500000000000000000' });
  await a.pay.preview(ask('private', TO, max));
  expect(a.asked[0]![1].amount).toBe('1.5');
  await expect(payOn({ sponsored: true }).pay.preview(ask('private', TO, max))).rejects.toThrow('There is nothing to spend');

  Object.assign(held, { [ME]: 10n ** 18n, [`${ME}:${USDC}`]: 7_500_000n });
  const b = payOn();
  expect(await b.pay.preview(ask(0, TO, { ...max, token: USDC }))).toMatchObject({ amount: '7500000', paid: '7500000' });
  const whole = await b.pay.preview(ask(0, TO, max));
  expect(BigInt(whole.amount) + BigInt(whole.maxFee)).toBe(10n ** 18n);
  await expect(b.pay.preview(ask(0, TO, { ...max, token: WETH }))).rejects.toThrow('There is nothing to send');
});

test('a swap across the two balances: the receiver goes to the service, and its account can pay the fee', async () => {
  Object.assign(held, { [ME]: 10n ** 18n, [SECOND]: 10n ** 17n });
  const a = payOn();
  // The receiver pays the network fee, as the chain shows it anyway.
  expect(await a.pay.preview(ask('private', 1, { buy: USDC }))).toMatchObject({ kind: 'swap', from: 1, backFee: null });
  expect(await a.pay.preview(ask('private', ` ${TO} `, { buy: USDC }))).toMatchObject({ from: 0 });
  expect(await a.pay.preview(ask(0, 'private', { buy: USDC }))).toMatchObject({ kind: 'public-swap', backFee: 25 });
  await a.pay.preview(ask(0, ZK, { buy: USDC }));
  await a.pay.preview(ask(0, 0, { buy: USDC }));
  expect(a.asked.map(([, d]) => [d.to, d.into])).toEqual([[SECOND, undefined], [TO, undefined], [undefined, 'private'], [undefined, 'private'], [undefined, undefined]]);
});

test('a bridge: the same asset of the other network when none is asked, and the receiver there', async () => {
  // ETH is a token on Polygon; USDT has another symbol there. POL and ARB are on one network of the wallet.
  expect(sameAsset(ARBITRUM, null, MAINNET)).toBeNull();
  expect(sameAsset(ARBITRUM, null, POLYGON)).toBe('0x7ceb23fd6bc0add59e62ac25578270cff1b9f619');
  expect(sameAsset(POLYGON, '0x7ceb23fd6bc0add59e62ac25578270cff1b9f619', ARBITRUM)).toBeNull();
  expect(sameAsset(ARBITRUM, USDT0, MAINNET)).toBe(USDT);
  for (const token of [null, '0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270']) expect(sameAsset(POLYGON, token, MAINNET)).toBeUndefined();
  expect(sameAsset(ARBITRUM, ARB, MAINNET)).toBeUndefined();
  // A network of the user's own is not known to have these assets.
  expect(sameAsset({ key: 'custom-5', chainId: 5 }, null, MAINNET)).toBeUndefined();

  const { pay, asked } = payOn({ swaps: true, sponsored: true });
  const over = (from: 0 | 'private', at: number | string, more: Partial<PayRequest> = {}): PayRequest => ({ from: { network: 'arbitrum', at: from }, to: { network: 'ethereum', at }, token: USDT0, amount: '2', ...more });
  Object.assign(held, { [ME]: 10n ** 18n });
  const p = await pay.preview(over(0, 1));
  expect(p.backFee).toBeNull();
  await pay.preview(over('private', ` ${TO} `, { buy: null }));
  expect(asked).toEqual([
    ['publicSwap', { network: 'arbitrum', from: 0, sell: USDT0, buy: USDT, amount: '2', arrives: { network: 'ethereum', to: SECOND } }],
    ['spend.swap', { network: 'arbitrum', sell: USDT0, buy: null, amount: '2', from: 0, to: TO, toNetwork: 'ethereum' }],
  ]);
  await expect(pay.preview(over(0, 1, { token: ARB }))).rejects.toThrow('ARB does not go to Ethereum as itself. Choose what arrives there.');
  await expect(pay.preview({ ...over(0, 1), to: { network: 'none', at: 1 } })).rejects.toThrow('That network is not in the list.');
});

test('each preview goes to its own service, at the preview and at the send', async () => {
  Object.assign(held, { [ME]: 10n ** 18n });
  const { pay, asked, sent } = payOn({ sponsored: true });
  // An approve keeps the amount of the payment that it is for.
  expect(await pay.preview(ask(0, 'private', { token: WETH, amount: '0.25' }))).toMatchObject({ kind: 'approve', paid: '250000000000000000', arrives: null });
  await pay.preview(ask(0, 0, { buy: USDC }));
  expect(await pay.preview(ask('private', 'private', { token: USDC, buy: null }))).toMatchObject({ kind: 'swap', backFee: 25 });
  expect(asked.map(([name]) => name)).toEqual(['shield', 'publicSwap', 'spend.swap']);
  await expect(pay.preview(ask(0, 0, { token: WETH, buy: USDC }))).rejects.toThrow('Only ETH and USDC can be swapped on Sepolia now.');
  // Where a swap service runs: any pair.
  const any = payOn({ sponsored: true, swaps: true });
  await any.pay.preview(ask(0, 0, { token: WETH, buy: USDC }));
  await any.pay.preview(ask('private', 'private', { token: WETH, buy: USDC }));
  expect(any.asked.map(([name, d]) => [name, d.sell, d.buy])).toEqual([['publicSwap', WETH, USDC], ['spend.swap', WETH, USDC]]);
  await expect(pay.preview(ask(7, TO))).rejects.toThrow('not in the address book');
  for (const kind of ['send', 'approve', 'shield', 'nft', 'public-swap', 'unshield', 'transfer', 'swap', 'recover'] as const) await pay.send(preview({ kind }));
  expect(sent).toEqual(['send send', 'send approve', 'send shield', 'send nft', 'publicSwap public-swap', 'spend unshield', 'spend transfer', 'spend swap', 'spend recover']);
});

test('one send at a time: the second one is refused, and the next one goes after the end of the first', async () => {
  const { pay, sent } = payOn();
  const first = pay.send(preview());
  await expect(pay.send(preview())).rejects.toThrow('Another transaction is being sent.');
  await first;
  await pay.send(preview({ kind: 'transfer' }));
  expect(sent).toEqual(['send send', 'spend transfer']);
});
