// `bun test` in apps/extension: what the mock wallet must never do.
import { expect, test } from 'bun:test';

import { parseAmount, plainAmount } from '@ender/design';

const KEY = 'ender.mock.v4';
const stored = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  },
});
/** This page hears that another page changed the wallet. The event can come late: the races below run without it too. */
const hear = (): boolean => dispatchEvent(Object.assign(new Event('storage'), { key: KEY }));
const THEIRS = { status: 'locked', quickUnlock: true, accounts: [{ index: 0, address: '0xabc', label: 'Theirs', autoShield: false, createdAt: 0, archived: false }], active: 0, network: 'sepolia', tokens: [], activity: [], sites: [], requests: [] };

const { createMockWallet, FAILING_ADDRESS, WRONG_PASSWORD } = await import('../src/wallet/mock');

test('nothing that the user types is kept', async () => {
  stored.clear();
  const wallet = createMockWallet(0);
  await wallet.vault.create('seed words that are a secret', 'a-secret-password');
  wallet.vault.lock();
  await wallet.vault.unlock('a-secret-password');
  await wallet.vault.enableQuickUnlock('a-secret-password');
  await wallet.vault.changePassword('a-secret-password', 'another-secret');
  const disk = [...stored.values()].join('\n');
  for (const secret of ['seed words', 'a-secret-password', 'another-secret']) expect(disk).not.toContain(secret);
});

test('the refused password shows the error path and leaves the wallet locked', async () => {
  stored.clear();
  const wallet = createMockWallet(0);
  await wallet.vault.create('phrase', 'password');
  wallet.vault.lock();
  await expect(wallet.vault.unlock(WRONG_PASSWORD)).rejects.toThrow('Incorrect password.');
  expect(wallet.vault.getState()).toMatchObject({ status: 'locked', busy: null, progress: null, error: 'Incorrect password.' });
  await wallet.vault.unlock('anything else');
  expect(wallet.vault.getState()).toMatchObject({ status: 'unlocked', busy: null, error: null });
});

test.each([true, false])('a create does not write over a wallet that another page made during it (its event came: %p)', async (heard) => {
  stored.clear();
  const wallet = createMockWallet(0);
  const pending = wallet.vault.create('phrase', 'password');
  stored.set(KEY, JSON.stringify(THEIRS));
  if (heard) hear();
  await expect(pending).rejects.toThrow('A wallet already exists.');
  expect(JSON.parse(stored.get(KEY)!)).toMatchObject({ status: 'locked', quickUnlock: true, accounts: [{ label: 'Theirs' }] });
  expect(wallet.vault.getState()).toMatchObject({ status: 'locked', quickUnlock: true, busy: null });
});

test.each([true, false])('an operation on a wallet that another page deleted fails (its event came: %p)', async (heard) => {
  stored.clear();
  const wallet = createMockWallet(0);
  await wallet.vault.create('phrase', 'password');
  const pending = wallet.vault.enableQuickUnlock('password');
  stored.delete(KEY);
  if (heard) hear();
  await expect(pending).rejects.toThrow('There is no wallet.');
  expect(wallet.vault.getState()).toMatchObject({ status: 'none', quickUnlock: false, busy: null });
  expect(stored.has(KEY)).toBe(false);
});

/** An open wallet with the sample balances, and a wait for its one transaction to end. */
const openWallet = async () => {
  stored.clear();
  const wallet = createMockWallet(0);
  await wallet.vault.create('phrase', 'password');
  const settled = async () => {
    while (!['done', 'failed'].includes(wallet.transfers.getState().phase)) await new Promise((next) => setTimeout(next, 1));
    return wallet.transfers.getState();
  };
  const held = (symbol: string) => wallet.portfolio.getState().tokens.find((t) => t.symbol === symbol)!;
  return { wallet, settled, held };
};
const PRIVATE_RECEIVER = '0zk1' + 'q'.repeat(123);

test('a payment leaves the paying balance and makes one activity', async () => {
  const { wallet, settled, held } = await openWallet();
  const before = held('ETH');
  wallet.transfers.send({ from: 'private', to: PRIVATE_RECEIVER, token: 'ETH', amount: 0.5 });
  expect(wallet.transfers.getState().phase).toBe('proving');
  const end = await settled();
  expect(end).toMatchObject({ phase: 'done', error: null, activity: { kind: 'send', side: 'private', token: 'ETH', amount: 0.5 } });
  expect(held('ETH').private).toBeCloseTo(before.private - 0.5, 9);
  expect(held('ETH').public).toBe(before.public);
  expect(wallet.activity.getState()[0]).toBe(end.activity!);
  expect(wallet.activity.getState().length).toBe(6);
  wallet.transfers.clear();
  expect(wallet.transfers.getState().phase).toBe('idle');
});

test('a typed receiver stays in the page that sent to it, and does not reach the storage', async () => {
  const { wallet, settled } = await openWallet();
  for (const to of ['alice.eth', PRIVATE_RECEIVER]) {
    wallet.transfers.send({ from: 'public', to, token: 'DAI', amount: 1 });
    expect(await settled()).toMatchObject({ phase: 'done', activity: { counterparty: to } });
    wallet.transfers.clear();
  }
  expect(wallet.activity.getState().slice(0, 2).map((a) => a.counterparty)).toEqual([PRIVATE_RECEIVER, 'alice.eth']);
  const disk = stored.get(KEY)!;
  expect(disk).not.toContain('alice.eth');
  expect(disk).not.toContain(PRIVATE_RECEIVER);
  // Another page writes the wallet: this page still knows its receivers.
  stored.set(KEY, JSON.stringify({ ...JSON.parse(disk), quickUnlock: true }));
  hear();
  expect(wallet.vault.getState().quickUnlock).toBe(true);
  expect(wallet.activity.getState()[1]!.counterparty).toBe('alice.eth');
  // The page opens again: the payments are there, without their receivers. The samples keep theirs.
  const again = createMockWallet(0).activity.getState();
  expect(again.length).toBe(7);
  expect(again.slice(0, 2)).toMatchObject([{ kind: 'send', amount: 1 }, { kind: 'send', amount: 1 }]);
  expect(again.slice(0, 2).map((a) => a.counterparty)).toEqual([undefined, undefined]);
  expect(again[2]!.counterparty).toBeDefined();
});

test('a payment of almost all leaves nothing, not dust', async () => {
  const { wallet, settled, held } = await openWallet();
  wallet.transfers.send({ from: 'private', to: PRIVATE_RECEIVER, token: 'ETH', amount: held('ETH').private - 5e-10 });
  expect((await settled()).phase).toBe('done');
  expect(held('ETH').private).toBe(0);
});

test('a small amount that comes in stays, and "use all" can move it again', async () => {
  const { wallet, settled, held } = await openWallet();
  expect(held('WETH').public).toBe(0);
  wallet.transfers.move({ to: 'public', token: 'WETH', amount: 5e-10 });
  expect((await settled()).phase).toBe('done');
  expect(held('WETH').public).toBe(5e-10);
  wallet.transfers.clear();
  wallet.transfers.move({ to: 'private', token: 'WETH', amount: Number(plainAmount(held('WETH').public)) });
  expect((await settled()).phase).toBe('done');
  expect(held('WETH')).toMatchObject({ public: 0, private: 0.12 });
});

test('every balance that a transaction leaves can be typed, and none is below zero', async () => {
  const { wallet, settled } = await openWallet();
  // A fixed sequence of pseudo-random numbers, so that a failure repeats.
  let seed = 20261112;
  const random = (): number => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const symbols = ['ETH', 'USDC', 'WETH', 'DAI'];
  const sides = ['private', 'public'] as const;
  for (let step = 0; step < 150; step++) {
    const tokens = wallet.portfolio.getState().tokens;
    const side = pick(sides);
    const token = pick(tokens);
    const held = token[side];
    // What a user can type: all of it, a part of it, or a very small amount.
    const typed = pick([plainAmount(held), plainAmount(held * random()), '0.000000000000000001', '0.0000000005', plainAmount(random() / 1e6)]);
    const amount = parseAmount(typed);
    if (amount === null || amount > held) continue;
    const kind = pick(['send', 'move', 'swap'] as const);
    if (kind === 'send') wallet.transfers.send({ from: side, to: PRIVATE_RECEIVER, token: token.symbol, amount });
    else if (kind === 'move') wallet.transfers.move({ to: side === 'private' ? 'public' : 'private', token: token.symbol, amount });
    else wallet.transfers.swap({ side, from: token.symbol, to: pick(symbols.filter((s) => s !== token.symbol)), amount });
    expect(await settled()).toMatchObject({ phase: 'done', error: null });
    wallet.transfers.clear();
    for (const t of wallet.portfolio.getState().tokens) {
      for (const s of sides) {
        expect(t[s]).toBeGreaterThanOrEqual(0);
        if (t[s] === 0) continue;
        // "Use all" of this balance is an amount that the form takes.
        const all = parseAmount(plainAmount(t[s]));
        expect(`${t.symbol} ${s} ${t[s]}: ${all !== null && all <= t[s]}`).toBe(`${t.symbol} ${s} ${t[s]}: true`);
      }
    }
  }
});

test('an activity names the balance that paid, whoever the receiver is', async () => {
  const { wallet, settled } = await openWallet();
  for (const [from, to] of [['private', '0x1111111111111111111111111111111111111111'], ['public', PRIVATE_RECEIVER], ['private', PRIVATE_RECEIVER]] as const) {
    wallet.transfers.send({ from, to, token: 'DAI', amount: 1 });
    expect(await settled()).toMatchObject({ phase: 'done', activity: { kind: 'send', side: from } });
    wallet.transfers.clear();
  }
  wallet.transfers.move({ to: 'public', token: 'DAI', amount: 1 });
  expect(await settled()).toMatchObject({ phase: 'done', activity: { kind: 'unshield', side: 'private' } });
});

test('a site connects only when the user says yes, with its own address, and once', async () => {
  const { wallet } = await openWallet();
  const ask = (kind: 'connect' | 'sign') => {
    wallet.mock!.request(kind);
    return wallet.sites.getState().requests.at(-1)!;
  };
  const refused = ask('connect');
  wallet.sites.answer(refused.id, false);
  expect(wallet.sites.getState()).toEqual({ connected: [], requests: [] });

  const signature = ask('sign');
  expect(signature).toMatchObject({ kind: 'sign', origin: 'https://app.example.org' });
  wallet.sites.answer(signature.id, true);
  expect(wallet.sites.getState().connected).toEqual([]);

  const first = ask('connect');
  const second = ask('connect');
  expect(wallet.sites.getState().requests.map((r) => r.id)).toEqual([first.id, second.id]);
  wallet.sites.answer(first.id, true);
  wallet.sites.answer(second.id, true);
  wallet.sites.answer('no such request', true);
  const { connected, requests } = wallet.sites.getState();
  expect(requests).toEqual([]);
  expect(connected).toMatchObject([{ origin: 'https://app.example.org', address: first.address }]);
  // Not one of the wallet's own accounts: a site's address is for that site only.
  expect(wallet.accounts.getState().accounts.map((a) => a.address)).not.toContain(first.address);

  wallet.sites.disconnect('https://app.example.org');
  expect(wallet.sites.getState().connected).toEqual([]);
});

test('accounts and networks: add, name, choose', async () => {
  const { wallet } = await openWallet();
  await wallet.accounts.create('');
  await wallet.accounts.create('  Savings ');
  const { accounts, active } = wallet.accounts.getState();
  expect(accounts.map((a) => a.label)).toEqual(['Account 1', 'Account 2', 'Savings']);
  expect(new Set(accounts.map((a) => a.address)).size).toBe(3);
  expect(active).toBe(2);
  await wallet.accounts.rename(1, 'Spending');
  await wallet.accounts.rename(1, '   ');
  expect(wallet.accounts.getState().accounts[1]!.label).toBe('Spending');
  wallet.accounts.select(0);
  wallet.accounts.select(99);
  expect(wallet.accounts.getState().active).toBe(0);

  expect(wallet.networks.getState().active.key).toBe('sepolia');
  wallet.networks.select('arbitrum');
  wallet.networks.select('no such network');
  expect(wallet.networks.getState().active).toMatchObject({ key: 'arbitrum', chainId: 42161 });
  // The page opens again: the choices are still there.
  const again = createMockWallet(0);
  expect(again.networks.getState().active.key).toBe('arbitrum');
  expect(again.accounts.getState().accounts.length).toBe(3);
});

test('the sample data comes back, and the wallet stays', async () => {
  const { wallet, settled, held } = await openWallet();
  await wallet.accounts.create('Savings');
  wallet.transfers.send({ from: 'private', to: PRIVATE_RECEIVER, token: 'ETH', amount: 1 });
  await settled();
  wallet.mock!.request('connect');
  wallet.sites.answer(wallet.sites.getState().requests[0]!.id, true);
  wallet.mock!.request('sign');
  wallet.mock!.reset();
  expect(held('ETH').private).toBe(1.842);
  expect(wallet.activity.getState().length).toBe(5);
  expect(wallet.sites.getState()).toEqual({ connected: [], requests: [] });
  expect(wallet.vault.getState().status).toBe('unlocked');
  expect(wallet.accounts.getState().accounts.length).toBe(2);
});

test('a refused payment and a payment of too much change nothing', async () => {
  const { wallet, settled, held } = await openWallet();
  const before = JSON.stringify(wallet.portfolio.getState());
  wallet.transfers.send({ from: 'public', to: FAILING_ADDRESS, token: 'ETH', amount: 0.01 });
  expect(wallet.transfers.getState().phase).toBe('sending');
  expect(await settled()).toMatchObject({ phase: 'failed', error: 'The network refused the transaction.', activity: null });
  wallet.transfers.clear();
  wallet.transfers.send({ from: 'public', to: PRIVATE_RECEIVER, token: 'ETH', amount: held('ETH').public + 1 });
  expect(await settled()).toMatchObject({ phase: 'failed', error: 'Not enough ETH in the public balance.' });
  expect(JSON.stringify(wallet.portfolio.getState())).toBe(before);
  expect(wallet.activity.getState().length).toBe(5);
});

test('a move takes from one balance and gives to the other', async () => {
  const { wallet, settled, held } = await openWallet();
  const before = held('DAI');
  wallet.transfers.move({ to: 'private', token: 'DAI', amount: before.public });
  expect(await settled()).toMatchObject({ phase: 'done', activity: { kind: 'shield', side: 'public', amount: before.public } });
  expect(held('DAI').public).toBe(0);
  expect(held('DAI').private).toBeCloseTo(before.private + before.public, 9);
});

test('a swap pays one token and gives what the quote said, in the same balance', async () => {
  const { wallet, settled, held } = await openWallet();
  const draft = { side: 'private', from: 'ETH', to: 'USDC', amount: 0.5 } as const;
  const quote = await wallet.transfers.quote(draft);
  expect(quote.minimum).toBeLessThan(quote.toAmount);
  expect(quote.toAmount).toBeCloseTo(0.5 * quote.rate, 9);
  const eth = held('ETH');
  const usdc = held('USDC');
  wallet.transfers.swap(draft);
  expect(await settled()).toMatchObject({ phase: 'done', activity: { kind: 'swap', side: 'private', toToken: 'USDC' } });
  expect(held('ETH').private).toBeCloseTo(eth.private - 0.5, 9);
  expect(held('USDC').private).toBeCloseTo(usdc.private + quote.toAmount, 6);
  expect(held('USDC').public).toBe(usdc.public);
});

test('a second transaction does not start while one runs, and a locked wallet sends nothing', async () => {
  const { wallet, settled, held } = await openWallet();
  const before = held('ETH').private;
  wallet.transfers.send({ from: 'private', to: PRIVATE_RECEIVER, token: 'ETH', amount: 0.1 });
  wallet.transfers.send({ from: 'private', to: PRIVATE_RECEIVER, token: 'ETH', amount: 0.1 });
  await settled();
  expect(held('ETH').private).toBeCloseTo(before - 0.1, 9);
  wallet.transfers.clear();
  wallet.transfers.send({ from: 'private', to: PRIVATE_RECEIVER, token: 'ETH', amount: 0.1 });
  wallet.vault.lock();
  expect(await settled()).toMatchObject({ phase: 'failed', error: 'The wallet is locked.' });
  expect(held('ETH').private).toBeCloseTo(before - 0.1, 9);
});
