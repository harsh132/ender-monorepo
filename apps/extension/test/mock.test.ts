// `bun test` in apps/extension: what the mock wallet must never do.
import { expect, test } from 'bun:test';

const KEY = 'ender.mock.v1';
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
const THEIRS = { status: 'locked', quickUnlock: true, accounts: [{ index: 0, address: '0xabc', label: 'Theirs', autoShield: false, createdAt: 0, archived: false }], active: 0, tokens: [], activity: [] };

const { createMockWallet, WRONG_PASSWORD } = await import('../src/wallet/mock');

test('nothing that the user types is kept', async () => {
  stored.clear();
  const wallet = createMockWallet();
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
  const wallet = createMockWallet();
  await wallet.vault.create('phrase', 'password');
  wallet.vault.lock();
  await expect(wallet.vault.unlock(WRONG_PASSWORD)).rejects.toThrow('Incorrect password.');
  expect(wallet.vault.getState()).toMatchObject({ status: 'locked', busy: null, progress: null, error: 'Incorrect password.' });
  await wallet.vault.unlock('anything else');
  expect(wallet.vault.getState()).toMatchObject({ status: 'unlocked', busy: null, error: null });
});

test.each([true, false])('a create does not write over a wallet that another page made during it (its event came: %p)', async (heard) => {
  stored.clear();
  const wallet = createMockWallet();
  const pending = wallet.vault.create('phrase', 'password');
  stored.set(KEY, JSON.stringify(THEIRS));
  if (heard) hear();
  await expect(pending).rejects.toThrow('A wallet already exists.');
  expect(JSON.parse(stored.get(KEY)!)).toMatchObject({ status: 'locked', quickUnlock: true, accounts: [{ label: 'Theirs' }] });
  expect(wallet.vault.getState()).toMatchObject({ status: 'locked', quickUnlock: true, busy: null });
});

test.each([true, false])('an operation on a wallet that another page deleted fails (its event came: %p)', async (heard) => {
  stored.clear();
  const wallet = createMockWallet();
  await wallet.vault.create('phrase', 'password');
  const pending = wallet.vault.enableQuickUnlock('password');
  stored.delete(KEY);
  if (heard) hear();
  await expect(pending).rejects.toThrow('There is no wallet.');
  expect(wallet.vault.getState()).toMatchObject({ status: 'none', quickUnlock: false, busy: null });
  expect(stored.has(KEY)).toBe(false);
});
