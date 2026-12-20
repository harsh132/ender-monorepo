// `bun test` in apps/extension: what the mock wallet must never do.
import { expect, test } from 'bun:test';

import { fromUnits, parseAmount, short, sumAmounts, toUnits } from '@ender/design';
import { BUILT_IN_TOKENS } from '@ender/sdk';

import { countOf } from '../src/send';
import { PRIVATE } from '../src/wallet';
import type { Holding, MoveDraft, SendDraft, SwapDraft, Wallet } from '../src/wallet';
import { listedAddresses } from '../src/wallet/addresses';
import { amountOf, assetKey, holdingsOf, tokenAt, worthOf } from '../src/wallet/holdings';

const KEY = 'ender.mock.v13';
const stored = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  },
});
/**
 * The network and the address in use, as the stored wallet has them. No screen changes them: the
 * test writes them, as another page writes the wallet, so that a draft with no place goes there.
 */
const use = (network?: string, index?: number): void => {
  const saved = JSON.parse(stored.get(KEY)!) as Record<string, unknown>;
  stored.set(KEY, JSON.stringify({ ...saved, ...(network !== undefined && { network }), ...(index !== undefined && { active: index }) }));
  hear();
};
/** This page hears that another page changed the wallet. The event can come late: the races below run without it too. */
const hear = (): boolean => dispatchEvent(Object.assign(new Event('storage'), { key: KEY }));
const THEIRS = { status: 'locked', quickUnlock: true, accounts: [{ index: 0, address: '0xabc', label: 'Theirs', autoShield: false, createdAt: 0, archived: false }], active: 0, network: 'sepolia', networks: [], tokens: [], holdings: [], activity: [], sites: [], requests: [], nfts: [], hiddenNfts: [] };

const { createMockWallet, FAILING_ADDRESS, MOCK_FEE, UNLISTED_USDC, WRONG_PASSWORD } = await import('../src/wallet/mock');

/** A payment as a screen makes it: the review, then the send of that review. */
const pay = async (wallet: Wallet, draft: SendDraft): Promise<void> => wallet.transfers.send((await wallet.transfers.review({ kind: 'send', ...draft })).id);
/** A move as a screen makes it: the review, then the send of that review. */
const move = async (wallet: Wallet, draft: MoveDraft): Promise<void> => wallet.transfers.send((await wallet.transfers.review({ kind: 'move', ...draft })).id);
const swap = async (wallet: Wallet, draft: SwapDraft): Promise<void> => wallet.transfers.send((await wallet.transfers.review({ kind: 'swap', ...draft })).id);

/** The contracts of the sample wallet's built-in tokens: the SDK's. ETH is each network's native currency. */
const CONTRACT: Record<string, Record<string, string | null>> = {
  ETH: { ethereum: null, arbitrum: null },
  USDC: { ethereum: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', arbitrum: '0xaf88d065e77c8cc2239327c5edb3a432268e5831' },
  WETH: { ethereum: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', arbitrum: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1' },
  DAI: { ethereum: '0x6b175474e89094c44da98b954eedeac495271d0f', arbitrum: '0xda10009cbd5d07dd0cecc66161fc93d7c9000da1' },
};
/** The token of a draft: a built-in token by its symbol, on Ethereum if no other network is given. */
const T = (symbol: string, network = 'ethereum'): string | null => CONTRACT[symbol]![network]!;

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
const inUse = (wallet: ReturnType<typeof createMockWallet>, asset: string): { private: string; public: string } => {
  const { tokens, holdings } = wallet.portfolio.getState();
  const network = wallet.networks.getState().active.key;
  const { accounts, active } = wallet.accounts.getState();
  const address = accounts.find((a) => a.index === active)!.address;
  return { private: amountOf(holdings, tokens, { asset, network, owner: PRIVATE }), public: amountOf(holdings, tokens, { asset, network, owner: address }) };
};
/** What one owner has of one asset on one network. */
const has = (wallet: ReturnType<typeof createMockWallet>, asset: string, network: string, owner: string): string => {
  const { tokens, holdings } = wallet.portfolio.getState();
  return amountOf(holdings, tokens, { asset, network, owner });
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
  await pay(wallet, { from: 'private', to: PRIVATE_RECEIVER, token: null, amount: '0.5' });
  expect(wallet.transfers.getState().phase).toBe('proving');
  const end = await settled();
  expect(end).toMatchObject({ phase: 'done', error: null, activity: { kind: 'send', side: 'private', token: null, amount: '0.5', usd: 1706.25 } });
  expect(before.private).toBe('1.2');
  expect(held('ETH').private).toBe('0.7');
  expect(held('ETH').public).toBe(before.public);
  expect(wallet.activity.getState()[0]).toBe(end.activity!);
  expect(wallet.activity.getState().length).toBe(9);
  wallet.transfers.clear();
  expect(wallet.transfers.getState().phase).toBe('idle');
});

test('a typed receiver stays in the page that sent to it, and does not reach the storage', async () => {
  const { wallet, settled } = await openWallet();
  for (const to of ['alice.eth', PRIVATE_RECEIVER]) {
    await pay(wallet, { from: 'public', to, token: T('DAI'), amount: '1' });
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
  expect(again.length).toBe(10);
  expect(again.slice(0, 2)).toMatchObject([{ kind: 'send', amount: '1' }, { kind: 'send', amount: '1' }]);
  expect(again.slice(0, 2).map((a) => a.counterparty)).toEqual([undefined, undefined]);
  expect(again[2]!.counterparty).toBeDefined();
});

test('"Max" of a balance of 18 decimals sends all of it, and leaves nothing', async () => {
  const { wallet, settled, held } = await openWallet();
  // The private ETH on Ethereum is 1.234567890123456789: a number cannot hold it.
  const saved = JSON.parse(stored.get(KEY)!);
  saved.holdings = saved.holdings.map((h: Holding) => (h.token === null && h.network === 'ethereum' && h.owner === PRIVATE ? { ...h, amount: '1.234567890123456789' } : h));
  stored.set(KEY, JSON.stringify(saved));
  hear();
  expect(held('ETH').private).toBe('1.234567890123456789');
  expect(String(Number(held('ETH').private))).not.toBe('1.234567890123456789');
  // The form's "Max": the holding's own text, whatever the field shows.
  const { tokens } = wallet.portfolio.getState();
  const asset = { token: tokenAt(tokens, 'ethereum', null), amount: held('ETH').private, worth: 0 };
  const { count } = countOf(asset, '1.23456789', false, true);
  expect(count).toBe('1.234567890123456789');
  await pay(wallet, { from: 'private', to: PRIVATE_RECEIVER, token: null, amount: count! });
  expect(await settled()).toMatchObject({ phase: 'done', draft: { amount: '1.234567890123456789' }, activity: { amount: '1.234567890123456789' } });
  // The holding is gone: no dust.
  expect(held('ETH').private).toBe('0');
  expect(holdingsOf(wallet.portfolio.getState().holdings, tokens, { asset: 'ETH', network: 'ethereum', owner: PRIVATE })).toEqual([]);
});

test('amounts add up exactly: 0.1 and 0.2 are 0.3', async () => {
  const { wallet, settled } = await openWallet();
  const payroll = wallet.accounts.getState().accounts[2]!.address;
  expect(0.1 + 0.2).not.toBe(0.3);
  for (const [symbol, token, left] of [
    ['USDC', T('USDC'), '999.7'],
    ['ETH', null, '0.9'],
  ] as const) {
    for (const amount of ['0.1', '0.2']) {
      await pay(wallet, { from: 'private', to: payroll, token, amount, network: 'ethereum' });
      expect((await settled()).phase).toBe('done');
      wallet.transfers.clear();
    }
    expect(has(wallet, symbol, 'ethereum', payroll)).toBe('0.3');
    expect(has(wallet, symbol, 'ethereum', PRIVATE)).toBe(left);
  }
});

test('the mock refuses an amount with more decimals than the token has, and changes nothing', async () => {
  const { wallet, settled } = await openWallet();
  const before = JSON.stringify(wallet.portfolio.getState().holdings);
  await expect(wallet.transfers.review({ kind: 'send', from: 'private', to: PRIVATE_RECEIVER, token: T('USDC'), amount: '1.1234567', network: 'ethereum' })).rejects.toThrow(
    '"1.1234567" is not an amount of USDC. It can have 6 decimals at most.',
  );
  expect(JSON.stringify(wallet.portfolio.getState().holdings)).toBe(before);
});

test('a small amount that comes in stays, and "use all" can move it again', async () => {
  const { wallet, settled, held } = await openWallet();
  // The sample wallet has its WETH on Arbitrum.
  use('arbitrum');
  expect(held('WETH').public).toBe('0');
  await move(wallet, { to: 'public', token: T('WETH', 'arbitrum'), amount: '0.0000000005' });
  expect((await settled()).phase).toBe('done');
  expect(held('WETH').public).toBe('0.0000000005');
  wallet.transfers.clear();
  await move(wallet, { to: 'private', token: T('WETH', 'arbitrum'), amount: held('WETH').public });
  expect((await settled()).phase).toBe('done');
  // RAILGUN's fee (0.25%) does not arrive.
  expect(held('WETH')).toMatchObject({ public: '0', private: '0.11999999999875' });
});

test('every balance that a transaction leaves is exact text that "Max" sends, and none is below zero', async () => {
  const { wallet, settled } = await openWallet();
  // A fixed sequence of pseudo-random numbers, so that a failure repeats.
  let seed = 20261112;
  const random = (): number => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const sides = ['private', 'public'] as const;
  let done = 0;
  for (let step = 0; step < 300; step++) {
    // The two networks and the two addresses that have funds in the sample wallet.
    const network = pick(['ethereum', 'arbitrum']);
    use(network, pick([0, 1]));
    const tokens = wallet.portfolio.getState().tokens.filter((t) => t.network === network);
    const side = pick(sides);
    const token = pick(tokens);
    const held = inUse(wallet, assetKey(token))[side];
    const units = toUnits(held, token.decimals)!;
    // What a user can type: all of it, a part of it, or a very small amount.
    const typed = pick([held, fromUnits((units * BigInt(Math.floor(random() * 1e6))) / 1_000_000n, token.decimals), '0.000000000000000001', '0.0000000005', '0.000001']);
    const amount = parseAmount(typed);
    const wanted = amount === null ? null : toUnits(amount, token.decimals);
    if (amount === null || wanted === null || wanted > units) continue;
    const kind = pick(['send', 'move', 'swap'] as const);
    // A swap needs a price on both sides.
    const others = tokens.filter((t) => t !== token && t.price !== null);
    if (kind === 'swap' && (token.price === null || others.length === 0)) continue;
    if (kind === 'send') await pay(wallet, { from: side, to: PRIVATE_RECEIVER, token: token.address, amount });
    else if (kind === 'move') await move(wallet, { to: side === 'private' ? 'public' : 'private', token: token.address, amount });
    else await swap(wallet, { side, from: token.address, to: pick(others).address, amount });
    expect(await settled()).toMatchObject({ phase: 'done', error: null });
    wallet.transfers.clear();
    done++;
    for (const h of wallet.portfolio.getState().holdings) {
      const t = tokenAt(wallet.portfolio.getState().tokens, h.network, h.token);
      const exact = toUnits(h.amount, t.decimals);
      // More than zero, within the token's decimals, and the same text that its base units give.
      expect(`${h.token} ${h.network} ${h.amount}: ${exact !== null && exact > 0n && fromUnits(exact, t.decimals) === h.amount}`).toBe(`${h.token} ${h.network} ${h.amount}: true`);
      // "Max" of this holding is its text, which the form takes.
      expect(countOf({ token: t, amount: h.amount, worth: 0 }, '', false, true)).toEqual({ count: h.amount, wrong: false, fine: false, over: false });
    }
  }
  // Most steps are a transaction: a step with a balance of nothing is none.
  expect(done).toBeGreaterThan(100);
});

test('an activity names the balance that paid, whoever the receiver is', async () => {
  const { wallet, settled } = await openWallet();
  for (const [from, to] of [['private', '0x1111111111111111111111111111111111111111'], ['public', PRIVATE_RECEIVER], ['private', PRIVATE_RECEIVER]] as const) {
    await pay(wallet, { from, to, token: T('DAI'), amount: '1' });
    expect(await settled()).toMatchObject({ phase: 'done', activity: { kind: 'send', side: from } });
    wallet.transfers.clear();
  }
  await move(wallet, { to: 'public', token: T('DAI'), amount: '1' });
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
  expect(wallet.sites.getState()).toEqual({ sites: sample, requests: [], held: [], failed: [] });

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

test("a site's transaction and batch: the preview ends a moment after the question, and the yes makes a row of the site's", async () => {
  const { wallet } = await openWallet();
  const holdings = wallet.portfolio.getState().holdings;
  const before = wallet.activity.getState().length;
  for (const kind of ['transaction', 'calls'] as const) {
    wallet.mock!.request(kind);
    const asked = wallet.sites.getState().requests.at(-1)!;
    expect(asked).toMatchObject({ kind, origin: 'https://app.example.org', network: 'ethereum', preview: { status: 'pending' } });
    await new Promise((done) => setTimeout(done, 10));
    const shown = wallet.sites.getState().requests.at(-1)!;
    expect(shown).toMatchObject({ id: asked.id, preview: { status: 'done', simulated: true } });
    await wallet.sites.answer(asked.id, true);
    expect(wallet.sites.getState().requests).toEqual([]);
    expect(wallet.activity.getState()[0]).toMatchObject({ kind: 'site', side: 'public', address: asked.address, site: { origin: 'https://app.example.org', calls: kind === 'calls' }, status: 'confirmed' });
    expect(wallet.activity.getState()[0]).not.toHaveProperty('counterparty');
  }
  // The batch has a warning with danger, and says that the address gets the account's code.
  wallet.mock!.request('calls');
  await new Promise((done) => setTimeout(done, 10));
  const batch = wallet.sites.getState().requests[0]!;
  expect(batch).toMatchObject({ kind: 'calls', delegates: true, preview: { warnings: [{ danger: true }] } });
  await wallet.sites.answer(batch.id, false);
  expect(wallet.activity.getState().length).toBe(before + 2);
  // The site's own address paid: no balance of the sample changed.
  expect(wallet.portfolio.getState().holdings).toEqual(holdings);
});

test('the funds at the address of a site stay the wallet\'s after a disconnect', async () => {
  const { wallet, settled } = await openWallet();
  const uniswap = wallet.sites.getState().sites[0]!;
  const usdc = (): string => has(wallet, 'USDC', 'ethereum', uniswap.address);
  expect(usdc()).toBe('316.29');
  wallet.sites.disconnect(uniswap.origin);
  expect(wallet.sites.getState().sites).toMatchObject([{ origin: uniswap.origin, address: uniswap.address, connected: false }]);
  expect(usdc()).toBe('316.29');
  // The wallet can still move them.
  await move(wallet, { to: 'private', token: T('USDC'), amount: '316.29', network: 'ethereum', address: uniswap.address });
  expect(await settled()).toMatchObject({ phase: 'done', activity: { kind: 'shield', address: uniswap.address } });
  expect(usdc()).toBe('0');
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

test('accounts: add and name', async () => {
  const { wallet } = await openWallet();
  await wallet.accounts.create({ label: '' });
  await wallet.accounts.create({ label: '  Savings ' });
  const { accounts, active } = wallet.accounts.getState();
  expect(accounts.map((a) => a.label)).toEqual(['Account 1', 'NFT drops', 'Payroll', 'Account 4', 'Savings']);
  expect(new Set(accounts.map((a) => a.address)).size).toBe(5);
  // No screen changes the address in use.
  expect(active).toBe(0);
  await wallet.accounts.rename(1, 'Spending');
  await wallet.accounts.rename(1, '   ');
  expect(wallet.accounts.getState().accounts[1]!.label).toBe('Spending');
  // The page opens again: the addresses are still there.
  expect(createMockWallet(0).accounts.getState().accounts.length).toBe(5);
});

test("a network that the user adds: the SDK's refusals, its native currency with no price, its removal with its tokens and its rows", async () => {
  const { wallet } = await openWallet();
  const form = { name: 'Local', chainId: 31337, rpcUrl: 'http://127.0.0.1:8545/a-key', symbol: 'ETH', explorer: '' };
  await expect(wallet.networks.add({ ...form, chainId: 1 })).rejects.toThrow('Chain ID 1 is already in the list: Ethereum Mainnet.');
  await expect(wallet.networks.add({ ...form, rpcUrl: 'http://rpc.example.com/a-key' })).rejects.toThrow('Not an HTTPS URL: rpc.example.com');
  await expect(wallet.networks.add({ ...form, rpcUrl: 'https://dead.example.com/a-key' })).rejects.toThrow('dead.example.com did not answer');
  await expect(wallet.networks.add({ ...form, rpcUrl: 'https://other.example.com/a-key' })).rejects.toThrow('is an RPC of chain ID 1, not 31337.');
  // The three mainnets: the test networks are off in a new wallet.
  expect(wallet.networks.getState().networks.map((n) => n.key)).toEqual(['ethereum', 'arbitrum', 'polygon']);
  expect(await wallet.networks.add(form)).toBe('custom-31337');
  // The page has the host only: never the URL, with its key.
  const local = wallet.networks.getState().networks.find((n) => n.key === 'custom-31337')!;
  expect(local).toMatchObject({ builtIn: false, rpcHost: '127.0.0.1:8545', rpcUrls: [], nativeCurrency: { symbol: 'ETH', name: 'Local ETH', decimals: 18 } });
  expect(JSON.stringify(stored.get(KEY))).not.toContain('a-key');
  expect(tokenAt(wallet.portfolio.getState().tokens, 'custom-31337', null)).toMatchObject({ builtIn: false, price: null });
  const token = await wallet.portfolio.addToken('custom-31337', '0x' + '12'.repeat(20));
  expect(wallet.portfolio.getState().holdings.some((h) => h.network === 'custom-31337' && h.token === token.address)).toBe(true);
  await wallet.networks.remove('ethereum');
  expect(wallet.portfolio.getState().tokens.some((t) => t.network === 'ethereum')).toBe(false);
  await wallet.networks.restore('ethereum');
  expect(wallet.portfolio.getState().tokens.some((t) => t.network === 'ethereum')).toBe(true);
  await wallet.networks.remove('custom-31337');
  const { tokens, holdings } = wallet.portfolio.getState();
  expect([...tokens, ...holdings, ...wallet.activity.getState()].some((x) => x.network === 'custom-31337')).toBe(false);
});

test('"Enable test networks": off in a new wallet, Sepolia with it on, and the page that opens again has the choice', async () => {
  const { wallet } = await openWallet();
  expect(wallet.networks.getState()).toMatchObject({ showTestnets: false });
  expect(wallet.networks.getState().networks.some((n) => n.isTestnet)).toBe(false);
  await wallet.networks.setShowTestnets(true);
  expect(wallet.networks.getState().showTestnets).toBe(true);
  expect(wallet.networks.getState().networks.filter((n) => n.isTestnet).map((n) => n.key)).toEqual(['sepolia']);
  expect(createMockWallet(0).networks.getState()).toMatchObject({ showTestnets: true });
  await wallet.networks.setShowTestnets(false);
  expect(wallet.networks.getState().networks.some((n) => n.isTestnet)).toBe(false);
});

test('a token that the user adds: what the wallet read, the refusals, and its removal', async () => {
  const { wallet } = await openWallet();
  const address = '0x' + 'ab'.repeat(20);
  await expect(wallet.portfolio.addToken('ethereum', '0x1234')).rejects.toThrow('That is not a valid token address.');
  await expect(wallet.portfolio.addToken('ethereum', FAILING_ADDRESS)).rejects.toThrow('That address is not an ERC-20 token on Ethereum.');
  await expect(wallet.portfolio.addToken('arbitrum', UNLISTED_USDC)).rejects.toThrow('That token is already in the list.');
  const added = await wallet.portfolio.addToken('ethereum', address.toUpperCase().replace('0X', '0x'));
  expect(added).toEqual({ network: 'ethereum', address, symbol: 'USDC', name: 'USD Coin', decimals: 6, builtIn: false, price: null });
  // Its own asset: never in the real USDC's row.
  expect(assetKey(added)).toBe(`ethereum:${address}`);
  expect(amountOf(wallet.portfolio.getState().holdings, wallet.portfolio.getState().tokens, { asset: 'USDC' })).toBe('1860.5');
  await expect(wallet.portfolio.removeToken('ethereum', T('USDC'))).rejects.toThrow('Only a token that you added can be removed.');
  await wallet.portfolio.removeToken('ethereum', address);
  expect(wallet.portfolio.getState().tokens.some((t) => t.address === address)).toBe(false);
  expect(wallet.portfolio.getState().holdings.some((h) => h.token === address)).toBe(false);
});

test('the sample data comes back, and the wallet stays', async () => {
  const { wallet, settled, held } = await openWallet();
  await wallet.accounts.create({ label: 'Savings' });
  await pay(wallet, { from: 'private', to: PRIVATE_RECEIVER, token: null, amount: '1' });
  await settled();
  wallet.mock!.request('connect');
  wallet.sites.answer(wallet.sites.getState().requests[0]!.id, true);
  wallet.mock!.request('sign');
  wallet.mock!.reset();
  expect(held('ETH').private).toBe('1.2');
  expect(wallet.activity.getState().length).toBe(8);
  expect(wallet.sites.getState()).toMatchObject({ sites: [{ origin: 'https://app.uniswap.org', connected: true }], requests: [] });
  expect(wallet.sites.getState().sites.length).toBe(1);
  expect(wallet.vault.getState().status).toBe('unlocked');
  expect(wallet.accounts.getState().accounts.length).toBe(4);
});

test('a refused payment and a payment of too much change nothing', async () => {
  const { wallet, settled, held } = await openWallet();
  const before = JSON.stringify(wallet.portfolio.getState());
  await pay(wallet, { from: 'public', to: FAILING_ADDRESS, token: null, amount: '0.01' });
  expect(wallet.transfers.getState().phase).toBe('sending');
  expect(await settled()).toMatchObject({ phase: 'failed', error: 'The network refused the transaction.', activity: null });
  wallet.transfers.clear();
  // One base unit more than the address has.
  await expect(wallet.transfers.review({ kind: 'send', from: 'public', to: PRIVATE_RECEIVER, token: null, amount: sumAmounts([held('ETH').public, '0.000000000000000001']) })).rejects.toThrow(
    'Not enough ETH in the public balance.',
  );
  expect(JSON.stringify(wallet.portfolio.getState())).toBe(before);
  expect(wallet.activity.getState().length).toBe(8);
});

test("a move takes from one balance and gives to the other, less RAILGUN's fee into the private balance", async () => {
  const { wallet, settled, held } = await openWallet();
  const before = held('DAI');
  const review = await wallet.transfers.review({ kind: 'move', to: 'private', token: T('DAI'), amount: before.public });
  // 0.25% of 183.23, exact.
  expect(review).toMatchObject({ kind: 'shield', amount: '183.23', railgunFee: '0.458075', fee: MOCK_FEE, left: 1 });
  await wallet.transfers.send(review.id);
  expect(await settled()).toMatchObject({ phase: 'done', approve: null, activity: { kind: 'shield', side: 'public', amount: '183.23' } });
  expect(held('DAI').public).toBe('0');
  expect(held('DAI').private).toBe('358.811925');
  wallet.transfers.clear();
  // "Max" of the native currency leaves its most fee, as a payment does.
  const all = held('ETH').public;
  const max = await wallet.transfers.review({ kind: 'move', to: 'private', token: null, amount: all, max: true });
  expect(max.amount).toBe(fromUnits(toUnits(all, 18)! - toUnits(MOCK_FEE, 18)!, 18));
});

test('a swap pays one token and gives what the quote said, in the same balance', async () => {
  const { wallet, settled, held } = await openWallet();
  const draft = { side: 'private', from: null, to: T('USDC'), amount: '0.5' } as const;
  const review = await wallet.transfers.review({ kind: 'swap', ...draft });
  // 0.5 × 3412.5 less 0.3%, in USDC's 6 decimals, and 0.5% less for the least, rounded down.
  expect(review).toMatchObject({ kind: 'swap', amount: '0.5', fee: null, railgunFee: null, left: 1, swap: { token: T('USDC'), quote: '1701.13125', least: '1692.625593', backFee: null, arrives: '1692.625593' } });
  const usdc = held('USDC');
  await wallet.transfers.send(review.id);
  expect(await settled()).toMatchObject({ phase: 'done', activity: { kind: 'swap', side: 'private', toToken: T('USDC'), toAmount: '1701.13125' } });
  expect(held('ETH').private).toBe('0.7');
  expect(held('USDC').private).toBe('2701.13125');
  expect(held('USDC').public).toBe(usdc.public);
});

test('a public swap has its review with the most fee; "Max" of the native currency leaves it', async () => {
  const { wallet, settled, held } = await openWallet();
  const all = held('ETH').public;
  const review = await wallet.transfers.review({ kind: 'swap', side: 'public', from: null, to: T('USDC'), amount: all, max: true });
  expect(review).toMatchObject({ kind: 'swap', fee: MOCK_FEE, left: 1, amount: fromUnits(toUnits(all, 18)! - toUnits(MOCK_FEE, 18)!, 18) });
  // The review checks the balance: more than the address has is refused, and nothing is sent.
  await expect(wallet.transfers.review({ kind: 'swap', side: 'public', from: null, to: T('USDC'), amount: '1000' })).rejects.toThrow('Not enough ETH');
  await wallet.transfers.send(review.id);
  expect(await settled()).toMatchObject({ phase: 'done', activity: { kind: 'swap', side: 'public', toToken: T('USDC') } });
  expect(held('ETH').public).toBe(MOCK_FEE);
  // One use each.
  await expect(wallet.transfers.send(review.id)).rejects.toThrow('This review is not valid any more.');
});

test('a second transaction does not start while one runs, and a locked wallet sends nothing', async () => {
  const { wallet, settled, held } = await openWallet();
  const before = held('ETH').private;
  expect(before).toBe('1.2');
  await pay(wallet, { from: 'private', to: PRIVATE_RECEIVER, token: null, amount: '0.1' });
  await expect(pay(wallet, { from: 'private', to: PRIVATE_RECEIVER, token: null, amount: '0.1' })).rejects.toThrow('Another transaction is on its way. Wait until it is over.');
  await settled();
  expect(held('ETH').private).toBe('1.1');
  wallet.transfers.clear();
  await pay(wallet, { from: 'private', to: PRIVATE_RECEIVER, token: null, amount: '0.1' });
  wallet.vault.lock();
  expect(await settled()).toMatchObject({ phase: 'failed', error: 'The wallet is locked.' });
  expect(held('ETH').private).toBe('1.1');
});

test('the sample wallet: each total is the exact sum of its parts, and each holder is the wallet\'s', async () => {
  const { wallet } = await openWallet();
  const { tokens, holdings } = wallet.portfolio.getState();
  const cents = (dollars: number): number => Math.round(dollars * 100);
  const total = worthOf(holdings, tokens);
  // Each holding rounds down to the cent: what the user has is never more than the truth.
  expect(total).toBe(9648.77);
  expect(cents(worthOf(holdings, tokens, { side: 'private' })) + cents(worthOf(holdings, tokens, { side: 'public' }))).toBe(cents(total));
  const networks = wallet.networks.getState().networks.map((n) => n.key);
  expect(networks.reduce((sum, network) => sum + cents(worthOf(holdings, tokens, { network })), 0)).toBe(cents(total));
  const assets = [...new Set(tokens.map(assetKey))];
  expect(assets.reduce((sum, asset) => sum + cents(worthOf(holdings, tokens, { asset })), 0)).toBe(cents(total));
  // The parts of one asset, as its sheet shows them: each network, and each side on it.
  for (const asset of assets) {
    const parts = networks.flatMap((network) => (['private', 'public'] as const).map((side) => cents(worthOf(holdings, tokens, { asset, network, side }))));
    expect(parts.reduce((sum, part) => sum + part, 0)).toBe(cents(worthOf(holdings, tokens, { asset })));
  }
  expect(amountOf(holdings, tokens, { asset: 'ETH' })).toBe('2.057');
  expect(amountOf(holdings, tokens, { asset: 'ETH', network: 'arbitrum', side: 'public' })).toBe('0.06587');
  // The token that is not built in: its own asset, with the symbol USDC, and no dollar value.
  const copy = tokenAt(tokens, 'arbitrum', UNLISTED_USDC);
  expect(copy).toMatchObject({ symbol: 'USDC', builtIn: false, price: null });
  expect(assets).toContain(`arbitrum:${UNLISTED_USDC}`);
  expect(amountOf(holdings, tokens, { asset: 'USDC' })).toBe('1860.5');
  expect(amountOf(holdings, tokens, { asset: assetKey(copy) })).toBe('500');
  expect(worthOf(holdings, tokens, { asset: assetKey(copy) })).toBe(0);
  // Each built-in token is the SDK's own, with its contract and its decimals. The other one is not.
  const chainId: Record<string, number> = { ethereum: 1, arbitrum: 42161 };
  for (const t of tokens.filter((t) => t.builtIn && t.address !== null)) expect(BUILT_IN_TOKENS[chainId[t.network]!]!.find((b) => b.address === t.address)).toMatchObject({ symbol: t.symbol, decimals: t.decimals });
  expect(Object.values(BUILT_IN_TOKENS).flat().map((t) => t.address)).not.toContain(UNLISTED_USDC);

  const own = new Set([PRIVATE, ...wallet.accounts.getState().accounts.map((a) => a.address), ...wallet.sites.getState().sites.map((s) => s.address)]);
  for (const h of holdings) {
    expect(own.has(h.owner)).toBe(true);
    expect(networks).toContain(h.network);
    expect(toUnits(h.amount, tokenAt(tokens, h.network, h.token).decimals)!).toBeGreaterThan(0n);
  }
  // No two holdings for one token in one place.
  expect(new Set(holdings.map((h) => `${h.token} ${h.network} ${h.owner}`)).size).toBe(holdings.length);
  // Each activity is on a network of the wallet.
  for (const a of wallet.activity.getState()) expect(networks).toContain(a.network);
});

test('the two balances of the old screens are those of the active network and the active address', async () => {
  const { wallet, held } = await openWallet();
  expect(held('ETH')).toMatchObject({ private: '1.2', public: '0.15' });
  // A site has the public USDC on Ethereum, and the active address has none.
  expect(held('USDC')).toMatchObject({ private: '1000', public: '0' });
  use('arbitrum');
  expect(held('ETH')).toMatchObject({ private: '0.64113', public: '0' });
  use(undefined, 1);
  expect(held('ETH')).toMatchObject({ private: '0.64113', public: '0.06587' });
  // NFT drops has the USDC that is not built in, and none of the real one.
  expect(held('USDC')).toMatchObject({ private: '544.21', public: '0' });
  expect(held(`arbitrum:${UNLISTED_USDC}`)).toMatchObject({ private: '0', public: '500' });
  await wallet.networks.setShowTestnets(true);
  use('sepolia');
  for (const t of wallet.portfolio.getState().tokens) expect(held(assetKey(t))).toEqual({ private: '0', public: '0' });
  // The holdings do not change with the choice.
  expect(wallet.portfolio.getState().holdings.length).toBe(11);
});

test('a transaction is on the network and at the address that its draft names', async () => {
  const { wallet, settled } = await openWallet();
  const drops = wallet.accounts.getState().accounts[1]!.address;
  const { tokens } = wallet.portfolio.getState();
  const ethereum = JSON.stringify(holdingsOf(wallet.portfolio.getState().holdings, tokens, { network: 'ethereum' }));

  await pay(wallet, { from: 'public', to: PRIVATE_RECEIVER, token: null, amount: '0.05', network: 'arbitrum', address: drops });
  expect(await settled()).toMatchObject({ phase: 'done', activity: { kind: 'send', side: 'public', network: 'arbitrum', address: drops } });
  expect(has(wallet, 'ETH', 'arbitrum', drops)).toBe('0.01587');
  wallet.transfers.clear();

  // A move gives to the private balance of the same network.
  await move(wallet, { to: 'private', token: null, amount: '0.01', network: 'arbitrum', address: drops });
  expect(await settled()).toMatchObject({ phase: 'done', activity: { kind: 'shield', side: 'public', network: 'arbitrum', address: drops } });
  expect(has(wallet, 'ETH', 'arbitrum', PRIVATE)).toBe('0.651105');
  wallet.transfers.clear();

  // A private payment has no public address of the wallet.
  await pay(wallet, { from: 'private', to: PRIVATE_RECEIVER, token: T('WETH', 'arbitrum'), amount: '0.12', network: 'arbitrum' });
  const paid = await settled();
  expect(paid).toMatchObject({ phase: 'done', activity: { side: 'private', network: 'arbitrum' } });
  expect(paid.activity!.address).toBeUndefined();
  // All of it went: the wallet has no holding of WETH now.
  expect(holdingsOf(wallet.portfolio.getState().holdings, tokens, { asset: 'WETH' })).toEqual([]);
  wallet.transfers.clear();

  expect(JSON.stringify(holdingsOf(wallet.portfolio.getState().holdings, tokens, { network: 'ethereum' }))).toBe(ethereum);

  // The same token on the other network cannot pay, a contract of one network is not a token of
  // another one, and a place that is not the wallet's is refused.
  const before = JSON.stringify(wallet.portfolio.getState().holdings);
  for (const [draft, error] of [
    [{ network: 'arbitrum', token: T('DAI', 'arbitrum') }, 'Not enough DAI in the private balance.'],
    [{ network: 'arbitrum' }, 'The wallet does not have this token on this network.'],
    [{ network: 'no such network' }, 'The wallet does not have this network.'],
    [{ address: '0x1111111111111111111111111111111111111111' }, 'The wallet does not have this address.'],
  ] as const) {
    // The review refuses it: nothing starts.
    await expect(wallet.transfers.review({ kind: 'send', from: 'private', to: PRIVATE_RECEIVER, token: T('DAI'), amount: '1', ...draft })).rejects.toThrow(error);
    expect(wallet.transfers.getState().phase).toBe('idle');
  }
  expect(JSON.stringify(wallet.portfolio.getState().holdings)).toBe(before);
});

test('a transaction with no place stays at the place in use at its start', async () => {
  const { wallet, settled } = await openWallet();
  const [first, drops] = wallet.accounts.getState().accounts.map((a) => a.address);
  const eth = (network: string, owner: string): string => has(wallet, 'ETH', network, owner);
  await move(wallet, { to: 'private', token: null, amount: '0.01' });
  // The network and the address in use change while it runs.
  use('arbitrum', 1);
  expect(await settled()).toMatchObject({ phase: 'done', draft: { network: 'ethereum', address: first }, activity: { network: 'ethereum', address: first } });
  expect(eth('ethereum', first!)).toBe('0.14');
  expect(eth('ethereum', PRIVATE)).toBe('1.209975');
  expect(eth('arbitrum', drops!)).toBe('0.06587');
  expect(eth('arbitrum', PRIVATE)).toBe('0.64113');
});

test('funds that reach an archived address are in the list of the public addresses, and can leave', async () => {
  const { wallet, settled } = await openWallet();
  const payroll = wallet.accounts.getState().accounts[2]!;
  const listed = (): string[] => listedAddresses(wallet.accounts.getState().accounts, wallet.sites.getState().sites, wallet.portfolio.getState().holdings).map((a) => a.label);
  expect(listed()).toEqual(['Account 1', 'NFT drops', 'Payroll', 'app.uniswap.org']);
  // A top-up of the address runs, and the address goes to the archive while it has nothing.
  await move(wallet, { to: 'public', token: T('USDC'), amount: '25', network: 'ethereum', address: payroll.address });
  await wallet.accounts.setArchived(payroll.index, true);
  expect(wallet.transfers.getState().phase).toBe('proving');
  expect(listed()).toEqual(['Account 1', 'NFT drops', 'app.uniswap.org']);
  expect((await settled()).phase).toBe('done');
  // The funds are in a row, in the archive or not: the user sees them, and the address can pay.
  expect(wallet.accounts.getState().accounts[2]!.archived).toBe(true);
  expect(listed()).toEqual(['Account 1', 'NFT drops', 'Payroll', 'app.uniswap.org']);
  wallet.transfers.clear();
  await move(wallet, { to: 'private', token: T('USDC'), amount: '25', network: 'ethereum', address: payroll.address });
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
  const second = await wallet.transfers.review({ kind: 'send', from: 'private', to: PRIVATE_RECEIVER, token: null, amount: '0.5' });
  await move(wallet, { to: 'private', token: null, amount: '0.01' });
  // With no place given: on the network in use, at the address in use.
  const draft = { kind: 'move', to: 'private', token: null, amount: '0.01', network: 'ethereum', address: account } as const;
  expect(wallet.transfers.getState().draft).toEqual(draft);
  // While the first one is on its way to the network, a second one does not start, and does not take its place.
  await expect(wallet.transfers.send(second.id)).rejects.toThrow('Another transaction is on its way.');
  expect(wallet.transfers.getState().draft).toEqual(draft);
  expect(await settled()).toMatchObject({ phase: 'done', draft, activity: { kind: 'shield' } });
  expect(wallet.activity.getState().length).toBe(9);
  // A failure keeps what was asked for: the user can try it again.
  await pay(wallet, { from: 'public', to: FAILING_ADDRESS, token: null, amount: '0.01' });
  expect(await settled()).toMatchObject({ phase: 'failed', draft: { kind: 'send', to: FAILING_ADDRESS, amount: '0.01', address: account } });
  wallet.transfers.clear();
  expect(wallet.transfers.getState()).toMatchObject({ phase: 'idle', draft: null });
});

test('a payment to an address of the wallet moves the funds inside the wallet', async () => {
  const { wallet, settled } = await openWallet();
  const total = (): number => worthOf(wallet.portfolio.getState().holdings, wallet.portfolio.getState().tokens);
  const payroll = wallet.accounts.getState().accounts[2]!.address;
  const usdc = (owner: string): string => has(wallet, 'USDC', 'ethereum', owner);
  const before = { total: total(), secret: usdc(PRIVATE) };
  expect(before.secret).toBe('1000');
  expect(usdc(payroll)).toBe('0');
  await pay(wallet, { from: 'private', to: payroll, token: T('USDC'), amount: '25', network: 'ethereum' });
  expect((await settled()).phase).toBe('done');
  expect(usdc(payroll)).toBe('25');
  expect(usdc(PRIVATE)).toBe('975');
  expect(total()).toBe(before.total);
  // The same in the other direction: a public address pays the wallet's own private address.
  await pay(wallet, { from: 'public', to: wallet.accounts.getState().privateAddress, token: T('USDC'), amount: '5', network: 'ethereum', address: payroll });
  expect((await settled()).phase).toBe('done');
  expect(usdc(payroll)).toBe('20');
  expect(usdc(PRIVATE)).toBe('980');
  expect(total()).toBe(before.total);
});

test('"Max" of the native currency from a public address leaves its fee; "Max" of a token is all of it', async () => {
  const { wallet, settled, held } = await openWallet();
  const all = held('ETH').public;
  const review = await wallet.transfers.review({ kind: 'send', from: 'public', to: PRIVATE_RECEIVER, token: null, amount: all, max: true });
  expect(review).toMatchObject({ amount: fromUnits(toUnits(all, 18)! - toUnits(MOCK_FEE, 18)!, 18), fee: MOCK_FEE });
  wallet.transfers.send(review.id);
  expect(await settled()).toMatchObject({ phase: 'done', activity: { amount: review.amount, status: 'confirmed' } });
  // A review is sent one time.
  wallet.transfers.clear();
  await expect(wallet.transfers.send(review.id)).rejects.toThrow('This review is not valid any more.');
  expect(wallet.transfers.getState().phase).toBe('idle');
  const dai = await wallet.transfers.review({ kind: 'send', from: 'public', to: PRIVATE_RECEIVER, token: T('DAI'), amount: held('DAI').public, max: true });
  expect(dai.amount).toBe('183.23');
  // The private balance does not pay a fee.
  expect((await wallet.transfers.review({ kind: 'send', from: 'private', to: PRIVATE_RECEIVER, token: null, amount: '1.2', max: true })).fee).toBeNull();
});

test('a payment waits for a block, and another one can start while it waits', async () => {
  const { wallet, settled } = await openWallet();
  await pay(wallet, { from: 'public', to: PRIVATE_RECEIVER, token: T('DAI'), amount: '1' });
  while (wallet.transfers.getState().phase !== 'pending') await new Promise((next) => setTimeout(next, 1));
  expect(wallet.activity.getState()[0]).toMatchObject({ status: 'pending', amount: '1' });
  await pay(wallet, { from: 'public', to: PRIVATE_RECEIVER, token: T('DAI'), amount: '2' });
  expect(wallet.transfers.getState()).toMatchObject({ phase: 'sending', draft: { amount: '2' } });
  expect(await settled()).toMatchObject({ phase: 'done', activity: { amount: '2' } });
  expect(wallet.activity.getState().slice(0, 2).map((a) => [a.amount, a.status])).toEqual([
    ['2', 'confirmed'],
    ['1', 'confirmed'],
  ]);
});
