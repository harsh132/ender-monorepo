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

/** A store whose reads or writes wait until released. */
const gatedStore = () => {
  const { store, map } = memoryStore();
  let release: () => void = () => {};
  const ctl = { holdGet: false, holdSet: false, release: () => release() };
  const wait = () => new Promise<void>((r) => (release = r));
  const gated: SecretStore = {
    get: async (k) => (ctl.holdGet ? (await wait(), store.get(k)) : store.get(k)),
    set: async (k, v) => (ctl.holdSet ? (await wait(), store.set(k, v)) : store.set(k, v)),
    delete: (k) => store.delete(k),
  };
  return { store: gated, map, ctl };
};

test(
  'a damaged phrase in the keystore is refused, and a password change does not save it',
  async () => {
    const { store, map } = memoryStore();
    const vault = createVault({ secrets: store });
    await vault.load();
    await vault.create(Wallet.createRandom().mnemonic!.phrase, PASSWORD);
    vault.lock();
    // One flipped bit in the phrase's ciphertext still passes ethers' password check, and gives
    // another valid phrase: the vault must notice that it does not match the keystore's key.
    const json = JSON.parse(map.get(VAULT_KEY)!) as { 'x-ethers': { mnemonicCiphertext: string } };
    const c = json['x-ethers'].mnemonicCiphertext;
    json['x-ethers'].mnemonicCiphertext = c.slice(0, -1) + ((parseInt(c.slice(-1), 16) ^ 1).toString(16));
    const damaged = JSON.stringify(json);
    map.set(VAULT_KEY, damaged);
    await expect(vault.unlock(PASSWORD)).rejects.toThrow(/damaged/);
    expect(vault.getState().status).toBe('locked');
    await expect(vault.changePassword(PASSWORD, 'New Password 22')).rejects.toThrow(/damaged/);
    expect(map.get(VAULT_KEY)).toBe(damaged);
  },
  LONG,
);

test(
  'a lock during an unlock or a create wins',
  async () => {
    const { store, map, ctl } = gatedStore();
    const vault = createVault({ secrets: store });
    await vault.load();
    const phrase = Wallet.createRandom().mnemonic!.phrase;

    ctl.holdSet = true;
    const creating = vault.create(phrase, PASSWORD);
    await new Promise((r) => setTimeout(r, 1500)); // scrypt runs, then the write waits
    vault.lock();
    ctl.release();
    await expect(creating).rejects.toThrow(/locked before it opened/);
    ctl.holdSet = false;
    expect(map.has(VAULT_KEY)).toBe(true);
    expect(vault.getState().status).toBe('locked');
    expect(() => vault.phrase()).toThrow(/locked/);

    ctl.holdGet = true;
    const unlocking = vault.unlock(PASSWORD);
    vault.lock();
    ctl.holdGet = false;
    ctl.release();
    await expect(unlocking).rejects.toThrow(/locked before it opened/);
    expect(vault.getState().status).toBe('locked');
    expect(() => vault.phrase()).toThrow(/locked/);

    await vault.unlock(PASSWORD);
    expect(vault.phrase()).toBe(phrase);
  },
  LONG,
);

test(
  'no create over a keystore: not during a load, and not from a stale state',
  async () => {
    const { store, ctl } = gatedStore();
    const a = createVault({ secrets: store });
    const b = createVault({ secrets: store });
    await a.load();
    await b.load();
    // A load in progress keeps every other operation out.
    ctl.holdGet = true;
    const loading = a.load();
    await expect(a.create(Wallet.createRandom().mnemonic!.phrase, PASSWORD)).rejects.toThrow(/busy/);
    ctl.release();
    await loading;
    ctl.holdGet = false;
    // b still says none, but the store has a's keystore: b must not write over it.
    await a.create(Wallet.createRandom().mnemonic!.phrase, PASSWORD);
    expect(b.getState().status).toBe('none');
    await expect(b.create(Wallet.createRandom().mnemonic!.phrase, PASSWORD)).rejects.toThrow(/already has a wallet/);
    expect(b.getState().status).toBe('locked');
    expect(b.getState().address).toBe(a.getState().address);
  },
  LONG,
);

test(
  'no error shows a password or a phrase',
  async () => {
    const { store } = memoryStore();
    const vault = createVault({ secrets: store });
    await vault.load();
    const phrase = Wallet.createRandom().mnemonic!.phrase;
    // A lone surrogate: ethers would quote the whole password in its error.
    const odd = 'Ender Pass 42\ud800';
    const failure = await vault.create(phrase, odd).then(() => null, (e: Error) => e);
    expect(failure?.message).toMatch(/cannot be used/);
    for (const text of [failure?.message, failure?.stack, vault.getState().error]) expect(String(text)).not.toContain('Ender Pass 42');
    await vault.create(phrase, PASSWORD);
    vault.lock();
    await expect(vault.unlock(odd)).rejects.toBeInstanceOf(IncorrectPasswordError);
    // A failure from below that quotes its input becomes a message with no input in it.
    const leaky = createVault({
      secrets: { ...store, get: async () => { throw Object.assign(new Error(`could not read ${phrase}`), { code: 'IO_ERROR' }); } },
    });
    const caught = await leaky.load().then(() => null, (e: Error) => e);
    expect(caught?.message).toBe('The vault failed (IO_ERROR).');
    expect(String(leaky.getState().error)).not.toContain(phrase.split(' ')[0]!);
  },
  LONG,
);
