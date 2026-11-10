// `bun test` in packages/sdk. The vault with an in-memory secret store. Each scrypt at N = 2^17
// takes about a second here, so the tests have long time limits.
import { expect, test } from 'bun:test';
import { decryptKeystoreJson, Mnemonic, Wallet } from 'ethers';

import { createVault, deriveAccount, IncorrectPasswordError, VAULT_KEY, type SecretStore } from '../src';

const memoryStore = () => {
  const map = new Map<string, string>();
  const store: SecretStore = {
    get: async (k) => map.get(k) ?? null,
    set: async (k, v) => void map.set(k, v),
    delete: async (k) => void map.delete(k),
  };
  return { store, map };
};

const PASSWORD = 'correct Horse 9';
const LONG = 60_000;

test(
  'create, lock, unlock, and the keystore format',
  async () => {
    const { store, map } = memoryStore();
    const vault = createVault({ secrets: store });
    await vault.load();
    expect(vault.getState().status).toBe('none');

    const phrase = Wallet.createRandom().mnemonic!.phrase;
    await expect(vault.create(phrase, 'short')).rejects.toThrow(/stronger password/);
    await expect(vault.create(phrase, 'aaaaaaaaaaaa')).rejects.toThrow(/stronger password/);
    expect(map.size).toBe(0);

    const progress: number[] = [];
    const off = vault.subscribe(() => {
      const p = vault.getState().progress;
      if (p != null) progress.push(p);
    });
    // Odd spacing and capitals: the vault stores the normal form.
    await vault.create(`  ${phrase.toUpperCase().replaceAll(' ', '   ')} `, PASSWORD);
    off();
    expect(progress.length).toBeGreaterThan(0);
    expect(vault.getState()).toMatchObject({ status: 'unlocked', address: deriveAccount(phrase).address, busy: null, error: null });
    expect(vault.phrase()).toBe(phrase);

    // The standard format, at the standard cost, with the phrase inside.
    const json = map.get(VAULT_KEY)!;
    // ethers writes `Crypto`; the Web3 Secret Storage spec allows either case.
    const parsed = JSON.parse(json) as { Crypto?: { kdf: string; kdfparams: { n: number } }; crypto?: { kdf: string; kdfparams: { n: number } } };
    const kdf = parsed.Crypto ?? parsed.crypto;
    expect(kdf?.kdf).toBe('scrypt');
    expect(kdf?.kdfparams.n).toBe(1 << 17);
    const account = await decryptKeystoreJson(json, PASSWORD);
    expect(Mnemonic.fromEntropy(account.mnemonic!.entropy).phrase).toBe(phrase);
    // The phrase is not in the stored text.
    expect(json).not.toContain(phrase);

    // One phrase for each device.
    await expect(vault.create(Wallet.createRandom().mnemonic!.phrase, PASSWORD)).rejects.toThrow(/already has a wallet/);

    vault.lock();
    expect(vault.getState().status).toBe('locked');
    expect(() => vault.phrase()).toThrow(/locked/);

    await expect(vault.unlock('wrong password 1')).rejects.toBeInstanceOf(IncorrectPasswordError);
    expect(vault.getState()).toMatchObject({ status: 'locked', error: 'Incorrect password.' });
    await vault.unlock(PASSWORD);
    expect(vault.getState()).toMatchObject({ status: 'unlocked', error: null });
    expect(vault.phrase()).toBe(phrase);

    // A new service over the same store starts locked, with the address known.
    const again = createVault({ secrets: store });
    await again.load();
    expect(again.getState()).toMatchObject({ status: 'locked', address: deriveAccount(phrase).address });
  },
  LONG,
);

test(
  'unlock with a phrase from a quick path: only this vault\'s phrase',
  async () => {
    const { store } = memoryStore();
    const vault = createVault({ secrets: store });
    await vault.load();
    const phrase = Wallet.createRandom().mnemonic!.phrase;
    await vault.create(phrase, PASSWORD);
    vault.lock();
    await expect(vault.unlockWithPhrase(Wallet.createRandom().mnemonic!.phrase)).rejects.toThrow(/not the one in this vault/);
    expect(vault.getState().status).toBe('locked');
    await vault.unlockWithPhrase(phrase);
    expect(vault.getState().status).toBe('unlocked');
  },
  LONG,
);

test(
  'change the password, verify it, reveal the phrase, destroy',
  async () => {
    const { store, map } = memoryStore();
    const vault = createVault({ secrets: store });
    await vault.load();
    const phrase = Wallet.createRandom().mnemonic!.phrase;
    await vault.create(phrase, PASSWORD);

    await expect(vault.changePassword('wrong password 1', 'New Password 22')).rejects.toBeInstanceOf(IncorrectPasswordError);
    await expect(vault.changePassword(PASSWORD, 'weak')).rejects.toThrow(/stronger password/);
    await vault.changePassword(PASSWORD, 'New Password 22');
    expect(await vault.verifyPassword(PASSWORD)).toBe(false);
    expect(await vault.verifyPassword('New Password 22')).toBe(true);
    expect(vault.getState().error).toBeNull();
    await expect(vault.revealPhrase(PASSWORD)).rejects.toBeInstanceOf(IncorrectPasswordError);
    expect(await vault.revealPhrase('New Password 22')).toBe(phrase);

    await vault.destroy();
    expect(vault.getState()).toMatchObject({ status: 'none', address: null });
    expect(map.size).toBe(0);
    expect(() => vault.phrase()).toThrow(/locked/);
  },
  LONG,
);

test(
  'one operation at a time',
  async () => {
    const { store } = memoryStore();
    const vault = createVault({ secrets: store });
    await vault.load();
    await vault.create(Wallet.createRandom().mnemonic!.phrase, PASSWORD);
    vault.lock();
    const first = vault.unlock(PASSWORD);
    await expect(vault.unlock(PASSWORD)).rejects.toThrow(/busy/);
    await first;
    expect(vault.getState().status).toBe('unlocked');
  },
  LONG,
);
