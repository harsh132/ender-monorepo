// `bun test` in apps/extension: what the mock wallet must never do.
import { expect, test } from 'bun:test';

import { parseAmount, plainAmount, short } from '@ender/design';

import { PRIVATE } from '../src/wallet';
import { listedAddresses } from '../src/wallet/addresses';
import { amountOf, holdingsOf, worthOf } from '../src/wallet/holdings';

const KEY = 'ender.mock.v7';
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
const THEIRS = { status: 'locked', quickUnlock: true, accounts: [{ index: 0, address: '0xabc', label: 'Theirs', autoShield: false, createdAt: 0, archived: false }], active: 0, network: 'sepolia', holdings: [], activity: [], sites: [], requests: [] };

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

/**
 * What the place in use has of a token: the private balance and the address in use, on the network
 * in use. A transaction with no place of its own is there.
 */
const inUse = (wallet: ReturnType<typeof createMockWallet>, symbol: string): { private: number; public: number } => {
  const { holdings } = wallet.portfolio.getState();
  const network = wallet.networks.getState().active.key;
  const { accounts, active } = wallet.accounts.getState();
  const address = accounts.find((a) => a.index === active)!.address;
  return { private: amountOf(holdings, { token: symbol, network, owner: PRIVATE }), public: amountOf(holdings, { token: symbol, network, owner: address }) };
};

/** An open wallet with the sample balances, and a wait for its one transaction to end. */
const openWallet = async () => {
  stored.clear();
  const wallet = createMockWallet(0);
  await wallet.vault.create('phrase', 'password');
  const settled = async () => {
    while (!['done', 'failed'].includes(wallet.transfers.getState().phase)) await new Promise((next) => setTimeout(next, 1));
    return wallet.transfers.getState();
  };
  const held = (symbol: string) => inUse(wallet, symbol);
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
  // The sample wallet has its WETH on Arbitrum.
  wallet.networks.select('arbitrum');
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
  let done = 0;
  for (let step = 0; step < 300; step++) {
    // The two networks and the two addresses that have funds in the sample wallet.
    wallet.networks.select(pick(['ethereum', 'arbitrum']));
    wallet.accounts.select(pick([0, 1]));
    const tokens = wallet.portfolio.getState().tokens;
    const side = pick(sides);
    const token = pick(tokens);
    const held = inUse(wallet, token.symbol)[side];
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
    done++;
    for (const h of wallet.portfolio.getState().holdings) {
      expect(h.amount).toBeGreaterThan(0);
      // "Use all" of this holding is an amount that the form takes.
      const all = parseAmount(plainAmount(h.amount));
      expect(`${h.token} ${h.network} ${h.amount}: ${all !== null && all <= h.amount}`).toBe(`${h.token} ${h.network} ${h.amount}: true`);
    }
  }
  // Most steps are a transaction: a step with a balance of nothing is none.
  expect(done).toBeGreaterThan(100);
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
  // The sample wallet has one site from the start.
  const sample = wallet.sites.getState().sites;
  expect(sample).toMatchObject([{ origin: 'https://app.uniswap.org', connected: true }]);
  const refused = ask('connect');
  wallet.sites.answer(refused.id, false);
  expect(wallet.sites.getState()).toEqual({ sites: sample, requests: [] });

  const signature = ask('sign');
  expect(signature).toMatchObject({ kind: 'sign', origin: 'https://app.example.org' });
  wallet.sites.answer(signature.id, true);
  expect(wallet.sites.getState().sites).toEqual(sample);

  const first = ask('connect');
  const second = ask('connect');
  expect(wallet.sites.getState().requests.map((r) => r.id)).toEqual([first.id, second.id]);
  wallet.sites.answer(first.id, true);
  wallet.sites.answer(second.id, true);
  wallet.sites.answer('no such request', true);
  const { sites, requests } = wallet.sites.getState();
  expect(requests).toEqual([]);
  expect(sites).toMatchObject([...sample, { origin: 'https://app.example.org', address: first.address, connected: true }]);
  // Not one of the wallet's own accounts: a site's address is for that site only.
  expect(wallet.accounts.getState().accounts.map((a) => a.address)).not.toContain(first.address);
  // Nor the address of another site, also as the list writes it.
  expect(short(first.address)).not.toBe(short(sample[0]!.address));

  // After a disconnect the site keeps its address, and gets it again at its next connect.
  wallet.sites.disconnect('https://app.example.org');
  expect(wallet.sites.getState().sites).toMatchObject([...sample, { origin: 'https://app.example.org', address: first.address, connected: false }]);
  const again = ask('connect');
  expect(again.address).toBe(first.address);
  wallet.sites.answer(again.id, true);
  expect(wallet.sites.getState().sites).toMatchObject([...sample, { origin: 'https://app.example.org', address: first.address, connected: true }]);
});

test('the funds at the address of a site stay the wallet\'s after a disconnect', async () => {
  const { wallet, settled } = await openWallet();
  const uniswap = wallet.sites.getState().sites[0]!;
  const usdc = (): number => amountOf(wallet.portfolio.getState().holdings, { token: 'USDC', network: 'ethereum', owner: uniswap.address });
  expect(usdc()).toBe(316.29);
  wallet.sites.disconnect(uniswap.origin);
  expect(wallet.sites.getState().sites).toMatchObject([{ origin: uniswap.origin, address: uniswap.address, connected: false }]);
  expect(usdc()).toBe(316.29);
  // The wallet can still move them.
  wallet.transfers.move({ to: 'private', token: 'USDC', amount: 316.29, network: 'ethereum', address: uniswap.address });
  expect(await settled()).toMatchObject({ phase: 'done', activity: { kind: 'shield', address: uniswap.address } });
  expect(usdc()).toBe(0);
});

test('an address goes to the archive and comes back, and the wallet keeps one that is not there', async () => {
  const { wallet } = await openWallet();
  const made = await wallet.accounts.create({ label: 'Savings', autoShield: true });
  expect(made).toMatchObject({ index: 3, label: 'Savings', autoShield: true, archived: false });
  // A new address is not the address in use.
  expect(wallet.accounts.getState().active).toBe(0);
  await wallet.accounts.setAutoShield(3, false);
  await wallet.accounts.setAutoShield(0, true);
  expect(wallet.accounts.getState().accounts.map((a) => a.autoShield)).toEqual([true, false, true, false]);

  // The address in use goes to the archive: the next one that is not there is in use.
  await wallet.accounts.setArchived(0, true);
  expect(wallet.accounts.getState()).toMatchObject({ active: 1, accounts: [{ archived: true }, { archived: false }, { archived: false }, { archived: false }] });
  await wallet.accounts.setArchived(2, true);
  await wallet.accounts.setArchived(3, true);
  await expect(wallet.accounts.setArchived(1, true)).rejects.toThrow('The wallet keeps one address that is not archived.');
  expect(wallet.accounts.getState().accounts.map((a) => a.archived)).toEqual([true, false, true, true]);
  // It keeps its index and its address, and comes back.
  const before = wallet.accounts.getState().accounts[0]!;
  await wallet.accounts.setArchived(0, false);
  expect(wallet.accounts.getState().accounts[0]).toEqual({ ...before, archived: false });
  expect(wallet.accounts.getState().active).toBe(1);
  // The page opens again: the archive is the same.
  expect(createMockWallet(0).accounts.getState().accounts.map((a) => a.archived)).toEqual([false, false, true, true]);
});

test('accounts and networks: add, name, choose', async () => {
  const { wallet } = await openWallet();
  await wallet.accounts.create({ label: '' });
  wallet.accounts.select((await wallet.accounts.create({ label: '  Savings ' })).index);
  const { accounts, active } = wallet.accounts.getState();
  expect(accounts.map((a) => a.label)).toEqual(['Account 1', 'NFT drops', 'Payroll', 'Account 4', 'Savings']);
  expect(new Set(accounts.map((a) => a.address)).size).toBe(5);
  expect(active).toBe(4);
  await wallet.accounts.rename(1, 'Spending');
  await wallet.accounts.rename(1, '   ');
  expect(wallet.accounts.getState().accounts[1]!.label).toBe('Spending');
  wallet.accounts.select(0);
  wallet.accounts.select(99);
  expect(wallet.accounts.getState().active).toBe(0);

  expect(wallet.networks.getState().active.key).toBe('ethereum');
  wallet.networks.select('arbitrum');
  wallet.networks.select('no such network');
  expect(wallet.networks.getState().active).toMatchObject({ key: 'arbitrum', chainId: 42161 });
  // The page opens again: the choices are still there.
  const again = createMockWallet(0);
  expect(again.networks.getState().active.key).toBe('arbitrum');
  expect(again.accounts.getState().accounts.length).toBe(5);
});

test('the sample data comes back, and the wallet stays', async () => {
  const { wallet, settled, held } = await openWallet();
  await wallet.accounts.create({ label: 'Savings' });
  wallet.transfers.send({ from: 'private', to: PRIVATE_RECEIVER, token: 'ETH', amount: 1 });
  await settled();
  wallet.mock!.request('connect');
  wallet.sites.answer(wallet.sites.getState().requests[0]!.id, true);
  wallet.mock!.request('sign');
  wallet.mock!.reset();
  expect(held('ETH').private).toBe(1.2);
  expect(wallet.activity.getState().length).toBe(5);
  expect(wallet.sites.getState()).toMatchObject({ sites: [{ origin: 'https://app.uniswap.org', connected: true }], requests: [] });
  expect(wallet.sites.getState().sites.length).toBe(1);
  expect(wallet.vault.getState().status).toBe('unlocked');
  expect(wallet.accounts.getState().accounts.length).toBe(4);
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

test('the sample wallet: each total is the exact sum of its parts, and each holder is the wallet\'s', async () => {
  const { wallet } = await openWallet();
  const { tokens, holdings } = wallet.portfolio.getState();
  const cents = (dollars: number): number => Math.round(dollars * 100);
  const total = worthOf(holdings, tokens);
  expect(total).toBe(9648.79);
  expect(cents(worthOf(holdings, tokens, { side: 'private' })) + cents(worthOf(holdings, tokens, { side: 'public' }))).toBe(cents(total));
  const networks = wallet.networks.getState().networks.map((n) => n.key);
  expect(networks.reduce((sum, network) => sum + cents(worthOf(holdings, tokens, { network })), 0)).toBe(cents(total));
  expect(tokens.reduce((sum, t) => sum + cents(worthOf(holdings, tokens, { token: t.symbol })), 0)).toBe(cents(total));
  // The parts of one token, as its sheet shows them: each network, and each side on it.
  for (const t of tokens) {
    const parts = networks.flatMap((network) => (['private', 'public'] as const).map((side) => cents(worthOf(holdings, tokens, { token: t.symbol, network, side }))));
    expect(parts.reduce((sum, part) => sum + part, 0)).toBe(cents(worthOf(holdings, tokens, { token: t.symbol })));
  }
  expect(amountOf(holdings, { token: 'ETH' })).toBeCloseTo(2.057, 12);
  expect(amountOf(holdings, { token: 'ETH', network: 'arbitrum', side: 'public' })).toBe(0.06587);

  const own = new Set([PRIVATE, ...wallet.accounts.getState().accounts.map((a) => a.address), ...wallet.sites.getState().sites.map((s) => s.address)]);
  for (const h of holdings) {
    expect(own.has(h.owner)).toBe(true);
    expect(networks).toContain(h.network);
    expect(h.amount).toBeGreaterThan(0);
  }
  // No two holdings for one token in one place.
  expect(new Set(holdings.map((h) => `${h.token} ${h.network} ${h.owner}`)).size).toBe(holdings.length);
  // Each activity is on a network of the wallet.
  for (const a of wallet.activity.getState()) expect(networks).toContain(a.network);
});

test('the two balances of the old screens are those of the active network and the active address', async () => {
  const { wallet, held } = await openWallet();
  expect(held('ETH')).toMatchObject({ private: 1.2, public: 0.15 });
  // A site has the public USDC on Ethereum, and the active address has none.
  expect(held('USDC')).toMatchObject({ private: 1000, public: 0 });
  wallet.networks.select('arbitrum');
  expect(held('ETH')).toMatchObject({ private: 0.64113, public: 0 });
  wallet.accounts.select(1);
  expect(held('ETH')).toMatchObject({ private: 0.64113, public: 0.06587 });
  wallet.networks.select('sepolia');
  for (const t of wallet.portfolio.getState().tokens) expect(held(t.symbol)).toEqual({ private: 0, public: 0 });
  // The holdings do not change with the choice.
  expect(wallet.portfolio.getState().holdings.length).toBe(10);
});

test('a transaction is on the network and at the address that its draft names', async () => {
  const { wallet, settled } = await openWallet();
  const drops = wallet.accounts.getState().accounts[1]!.address;
  const amount = (where: Parameters<typeof amountOf>[1]): number => amountOf(wallet.portfolio.getState().holdings, where);
  const ethereum = JSON.stringify(holdingsOf(wallet.portfolio.getState().holdings, { network: 'ethereum' }));

  wallet.transfers.send({ from: 'public', to: PRIVATE_RECEIVER, token: 'ETH', amount: 0.05, network: 'arbitrum', address: drops });
  expect(await settled()).toMatchObject({ phase: 'done', activity: { kind: 'send', side: 'public', network: 'arbitrum', address: drops } });
  expect(amount({ token: 'ETH', network: 'arbitrum', owner: drops })).toBeCloseTo(0.01587, 12);
  wallet.transfers.clear();

  // A move gives to the private balance of the same network.
  wallet.transfers.move({ to: 'private', token: 'ETH', amount: 0.01, network: 'arbitrum', address: drops });
  expect(await settled()).toMatchObject({ phase: 'done', activity: { kind: 'shield', side: 'public', network: 'arbitrum', address: drops } });
  expect(amount({ token: 'ETH', network: 'arbitrum', owner: PRIVATE })).toBeCloseTo(0.65113, 12);
  wallet.transfers.clear();

  // A private payment has no public address of the wallet.
  wallet.transfers.send({ from: 'private', to: PRIVATE_RECEIVER, token: 'WETH', amount: 0.12, network: 'arbitrum' });
  const paid = await settled();
  expect(paid).toMatchObject({ phase: 'done', activity: { side: 'private', network: 'arbitrum' } });
  expect(paid.activity!.address).toBeUndefined();
  // All of it went: the wallet has no holding of WETH now.
  expect(holdingsOf(wallet.portfolio.getState().holdings, { token: 'WETH' })).toEqual([]);
  wallet.transfers.clear();

  expect(JSON.stringify(holdingsOf(wallet.portfolio.getState().holdings, { network: 'ethereum' }))).toBe(ethereum);

  // The same token on the other network cannot pay, and a place that is not the wallet's is refused.
  const before = JSON.stringify(wallet.portfolio.getState().holdings);
  for (const [draft, error] of [
    [{ network: 'arbitrum' }, 'Not enough DAI in the private balance.'],
    [{ network: 'no such network' }, 'The wallet does not have this network.'],
    [{ address: '0x1111111111111111111111111111111111111111' }, 'The wallet does not have this address.'],
  ] as const) {
    wallet.transfers.send({ from: 'private', to: PRIVATE_RECEIVER, token: 'DAI', amount: 1, ...draft });
    expect(await settled()).toMatchObject({ phase: 'failed', error });
    wallet.transfers.clear();
  }
  expect(JSON.stringify(wallet.portfolio.getState().holdings)).toBe(before);
});

test('a transaction with no place stays at the place in use at its start', async () => {
  const { wallet, settled } = await openWallet();
  const [first, drops] = wallet.accounts.getState().accounts.map((a) => a.address);
  const eth = (network: string, owner: string): number => amountOf(wallet.portfolio.getState().holdings, { token: 'ETH', network, owner });
  wallet.transfers.move({ to: 'private', token: 'ETH', amount: 0.01 });
  // The network and the address in use change while it runs.
  wallet.networks.select('arbitrum');
  wallet.accounts.select(1);
  expect(await settled()).toMatchObject({ phase: 'done', draft: { network: 'ethereum', address: first }, activity: { network: 'ethereum', address: first } });
  expect(eth('ethereum', first!)).toBeCloseTo(0.14, 12);
  expect(eth('ethereum', PRIVATE)).toBeCloseTo(1.21, 12);
  expect(eth('arbitrum', drops!)).toBe(0.06587);
  expect(eth('arbitrum', PRIVATE)).toBe(0.64113);
});

test('funds that reach an archived address are in the list of the public addresses, and can leave', async () => {
  const { wallet, settled } = await openWallet();
  const payroll = wallet.accounts.getState().accounts[2]!;
  const listed = (): string[] => listedAddresses(wallet.accounts.getState().accounts, wallet.sites.getState().sites, wallet.portfolio.getState().holdings).map((a) => a.label);
  expect(listed()).toEqual(['Account 1', 'NFT drops', 'Payroll', 'app.uniswap.org']);
  // A top-up of the address runs, and the address goes to the archive while it has nothing.
  wallet.transfers.move({ to: 'public', token: 'USDC', amount: 25, network: 'ethereum', address: payroll.address });
  await wallet.accounts.setArchived(payroll.index, true);
  expect(wallet.transfers.getState().phase).toBe('proving');
  expect(listed()).toEqual(['Account 1', 'NFT drops', 'app.uniswap.org']);
  expect((await settled()).phase).toBe('done');
  // The funds are in a row, in the archive or not: the user sees them, and the address can pay.
  expect(wallet.accounts.getState().accounts[2]!.archived).toBe(true);
  expect(listed()).toEqual(['Account 1', 'NFT drops', 'Payroll', 'app.uniswap.org']);
  wallet.transfers.clear();
  wallet.transfers.move({ to: 'private', token: 'USDC', amount: 25, network: 'ethereum', address: payroll.address });
  expect((await settled()).phase).toBe('done');
  expect(listed()).toEqual(['Account 1', 'NFT drops', 'app.uniswap.org']);
});

test('the wallet has no name until the user gives one, and the name is one short line', async () => {
  const { wallet } = await openWallet();
  expect(wallet.walletName.getState()).toEqual({ name: null });
  await wallet.walletName.rename('  Cold \n storage   2026, the long name of it  ');
  expect(wallet.walletName.getState()).toEqual({ name: 'Cold storage 2026, the l' });
  expect(createMockWallet(0).walletName.getState().name).toBe('Cold storage 2026, the l');
  await wallet.walletName.rename('   ');
  expect(wallet.walletName.getState()).toEqual({ name: null });
  // The name goes with the wallet.
  await wallet.walletName.rename('Cold storage');
  await wallet.vault.destroy();
  expect(wallet.walletName.getState()).toEqual({ name: null });
});

test('the wallet says which transaction runs, with its place, and one runs at a time', async () => {
  const { wallet, settled } = await openWallet();
  const account = wallet.accounts.getState().accounts[0]!.address;
  wallet.transfers.move({ to: 'private', token: 'ETH', amount: 0.01 });
  // With no place given: on the network in use, at the address in use.
  const draft = { kind: 'move', to: 'private', token: 'ETH', amount: 0.01, network: 'ethereum', address: account } as const;
  expect(wallet.transfers.getState().draft).toEqual(draft);
  // A second one does not start, and does not take the place of the first one.
  wallet.transfers.send({ from: 'private', to: PRIVATE_RECEIVER, token: 'ETH', amount: 0.5 });
  expect(wallet.transfers.getState().draft).toEqual(draft);
  expect(await settled()).toMatchObject({ phase: 'done', draft, activity: { kind: 'shield' } });
  expect(wallet.activity.getState().length).toBe(6);
  // A failure keeps what was asked for: the user can try it again.
  wallet.transfers.send({ from: 'public', to: FAILING_ADDRESS, token: 'ETH', amount: 0.01 });
  expect(await settled()).toMatchObject({ phase: 'failed', draft: { kind: 'send', to: FAILING_ADDRESS, amount: 0.01, address: account } });
  wallet.transfers.clear();
  expect(wallet.transfers.getState()).toMatchObject({ phase: 'idle', draft: null });
});

test('a payment to an address of the wallet moves the funds inside the wallet', async () => {
  const { wallet, settled } = await openWallet();
  const total = (): number => worthOf(wallet.portfolio.getState().holdings, wallet.portfolio.getState().tokens);
  const payroll = wallet.accounts.getState().accounts[2]!.address;
  const has = (owner: string): number => amountOf(wallet.portfolio.getState().holdings, { token: 'USDC', network: 'ethereum', owner });
  const before = { total: total(), secret: has(PRIVATE) };
  expect(has(payroll)).toBe(0);
  wallet.transfers.send({ from: 'private', to: payroll, token: 'USDC', amount: 25, network: 'ethereum' });
  expect((await settled()).phase).toBe('done');
  expect(has(payroll)).toBe(25);
  expect(has(PRIVATE)).toBe(before.secret - 25);
  expect(total()).toBe(before.total);
  // The same in the other direction: a public address pays the wallet's own private address.
  wallet.transfers.send({ from: 'public', to: wallet.accounts.getState().privateAddress, token: 'USDC', amount: 5, network: 'ethereum', address: payroll });
  expect((await settled()).phase).toBe('done');
  expect(has(payroll)).toBe(20);
  expect(has(PRIVATE)).toBe(before.secret - 20);
  expect(total()).toBe(before.total);
});
