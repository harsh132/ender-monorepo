// `bun test` in packages/sdk. The vault with an in-memory secret store. Each scrypt at N = 2^17
// takes about a second here, so the tests have long time limits.
import { expect, test } from 'bun:test';
import { decryptKeystoreJson, encryptKeystoreJson, Mnemonic, Wallet } from 'ethers';

import { accountPath, createVault, deriveAccount, IncorrectPasswordError, QUICK_UNLOCK_KEY, VAULT_KEY, type PasswordGate, type SecretStore } from '../src';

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
    // The phrase is not in the stored text, and the address is not either: neither ethers' `address`
    // nor its file name, which ends with it.
    expect(json).not.toContain(phrase);
    expect(json.toLowerCase()).not.toContain(deriveAccount(phrase).address.slice(2).toLowerCase());

    // One phrase for each device.
    await expect(vault.create(Wallet.createRandom().mnemonic!.phrase, PASSWORD)).rejects.toThrow(/already has a wallet/);

    vault.lock();
    // A locked vault gives no address: the lock screen names no wallet.
    expect(vault.getState()).toMatchObject({ status: 'locked', address: null });
    expect(() => vault.phrase()).toThrow(/locked/);

    await expect(vault.unlock('wrong password 1')).rejects.toBeInstanceOf(IncorrectPasswordError);
    expect(vault.getState()).toMatchObject({ status: 'locked', address: null, error: 'Incorrect password.' });
    await vault.unlock(PASSWORD);
    expect(vault.getState()).toMatchObject({ status: 'unlocked', error: null });
    expect(vault.phrase()).toBe(phrase);

    // After a restart (a new process, so a new store object over the same data) the vault starts
    // locked, with no address.
    const again = createVault({ secrets: { ...store } });
    await again.load();
    expect(again.getState()).toMatchObject({ status: 'locked', address: null });
  },
  LONG,
);

test(
  'one vault for each store, also from a second copy of the module: no two creates can both write',
  async () => {
    const { store, map } = memoryStore();
    const first = createVault({ secrets: store });
    expect(createVault({ secrets: store })).toBe(first);
    // A second copy of the module (a hot reload, a bundle with two copies) shares the registry.
    const copy = (await import('../src/vault.ts?copy=1')) as typeof import('../src/vault');
    expect(copy.createVault).not.toBe(createVault);
    const second = copy.createVault({ secrets: store });
    expect(second).toBe(first);
    await first.load();
    const results = await Promise.allSettled([
      first.create(Wallet.createRandom().mnemonic!.phrase, PASSWORD),
      second.create(Wallet.createRandom().mnemonic!.phrase, PASSWORD),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(map.size).toBe(1);
  },
  LONG,
);

test(
  'a load that finds a damaged stored value leaves the vault locked, not unlocked without a phrase',
  async () => {
    const { store, map } = memoryStore();
    const vault = createVault({ secrets: store });
    await vault.load();
    await vault.create(Wallet.createRandom().mnemonic!.phrase, PASSWORD);
    map.set(VAULT_KEY, '{not json');
    await expect(vault.load()).rejects.toThrow('The vault failed.');
    expect(vault.getState().status).toBe('locked');
    expect(() => vault.phrase()).toThrow(/locked/);
  },
  LONG,
);

test(
  'a lock that a listener makes when it sees the unlock start still wins',
  async () => {
    const { store } = memoryStore();
    const vault = createVault({ secrets: store });
    await vault.load();
    await vault.create(Wallet.createRandom().mnemonic!.phrase, PASSWORD);
    vault.lock();
    let locked = false;
    const off = vault.subscribe(() => {
      if (!locked && vault.getState().busy === 'unlock') {
        locked = true;
        vault.lock();
      }
    });
    await expect(vault.unlock(PASSWORD)).rejects.toThrow(/locked before it opened/);
    off();
    expect(vault.getState().status).toBe('locked');
    expect(() => vault.phrase()).toThrow(/locked/);
  },
  LONG,
);

test(
  'a destroy shows locked until the keystore is gone, and stays locked if the delete fails',
  async () => {
    const { store: base, map } = memoryStore();
    let failDelete = false;
    let hold = false;
    let release: () => void = () => {};
    const store: SecretStore = {
      ...base,
      delete: async (k) => {
        if (hold && k === VAULT_KEY) await new Promise<void>((r) => (release = r));
        if (failDelete && k === VAULT_KEY) throw new Error('disk full');
        return base.delete(k);
      },
    };
    const vault = createVault({ secrets: store });
    await vault.load();
    await vault.create(Wallet.createRandom().mnemonic!.phrase, PASSWORD);

    failDelete = true;
    await expect(vault.destroy()).rejects.toThrow('The vault failed.');
    expect(vault.getState().status).toBe('locked');
    expect(map.has(VAULT_KEY)).toBe(true);
    expect(() => vault.phrase()).toThrow(/locked/);

    failDelete = false;
    hold = true;
    const destroying = vault.destroy();
    await new Promise((r) => setTimeout(r, 10));
    expect(vault.getState().status).toBe('locked');
    release();
    await destroying;
    expect(vault.getState().status).toBe('none');
    expect(map.has(VAULT_KEY)).toBe(false);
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
    // The new keystore has no address either.
    expect(map.get(VAULT_KEY)!.toLowerCase()).not.toContain(deriveAccount(phrase).address.slice(2).toLowerCase());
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
  'no create over a keystore: not during a load, and not when one came from outside',
  async () => {
    const { store, map, ctl } = gatedStore();
    const vault = createVault({ secrets: store });
    await vault.load();
    // A load in progress keeps every other operation out.
    ctl.holdGet = true;
    const loading = vault.load();
    await expect(vault.create(Wallet.createRandom().mnemonic!.phrase, PASSWORD)).rejects.toThrow(/busy/);
    ctl.holdGet = false;
    ctl.release();
    await loading;
    expect(vault.getState().status).toBe('none');
    // A keystore written by something else (another process, an older build): the state still
    // says none, but create reads the store and must not write over it.
    const other = await encryptKeystoreJson(
      { address: deriveAccount(Wallet.createRandom().mnemonic!.phrase).address, privateKey: Wallet.createRandom().privateKey },
      PASSWORD,
      { scrypt: { N: 1024 } },
    );
    map.set(VAULT_KEY, other);
    await expect(vault.create(Wallet.createRandom().mnemonic!.phrase, PASSWORD)).rejects.toThrow(/already has a wallet/);
    expect(vault.getState().status).toBe('locked');
    expect(map.get(VAULT_KEY)).toBe(other);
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

/** Quick unlock's gate over memory. `answer` is what the user or the device does at the check. */
const memoryGate = () => {
  const ctl = {
    copy: null as string | null,
    answer: 'pass' as 'pass' | 'cancel' | 'fail',
    /** What the user does at the check when the copy is kept. */
    setAnswer: 'pass' as 'pass' | 'cancel' | 'fail',
    failDelete: false,
    /** While set, the check stays open. */
    wait: null as Promise<void> | null,
  };
  const gate: PasswordGate = {
    set: async (password) => {
      if (ctl.setAnswer === 'cancel') return false;
      if (ctl.setAnswer === 'fail') throw new Error(`no strong biometrics for ${password}`);
      ctl.copy = password;
      return true;
    },
    get: async () => {
      if (ctl.wait) await ctl.wait;
      if (ctl.answer === 'cancel') return null;
      // A device error can quote what it holds: the vault must not show it.
      if (ctl.answer === 'fail' || ctl.copy === null) throw new Error(`key voided, copy ${ctl.copy}`);
      return ctl.copy;
    },
    delete: async () => {
      if (ctl.failDelete) throw new Error('the key refuses its delete');
      ctl.copy = null;
    },
  };
  return { gate, ctl };
};

test(
  'quick unlock: on with the right password only, then it opens the vault, also after a restart',
  async () => {
    const { store, map } = memoryStore();
    const { gate, ctl } = memoryGate();
    const vault = createVault({ secrets: store, gate });
    await vault.load();
    const phrase = Wallet.createRandom().mnemonic!.phrase;
    await vault.create(phrase, PASSWORD);
    expect(vault.getState().quickUnlock).toBe(false);
    await expect(vault.quickUnlock()).rejects.toThrow(/Quick unlock is off/);

    // A wrong password is never kept: it would only fail later, at the lock screen.
    await expect(vault.enableQuickUnlock('wrong password 1')).rejects.toBeInstanceOf(IncorrectPasswordError);
    expect(ctl.copy).toBeNull();
    expect(map.has(QUICK_UNLOCK_KEY)).toBe(false);
    // A cancel at the gate: still off, and no error.
    ctl.setAnswer = 'cancel';
    expect(await vault.enableQuickUnlock(PASSWORD)).toBe(false);
    expect(vault.getState()).toMatchObject({ quickUnlock: false, error: null });
    expect(map.has(QUICK_UNLOCK_KEY)).toBe(false);
    // A failed check: still off, with a fixed message.
    ctl.setAnswer = 'fail';
    const failed = await vault.enableQuickUnlock(PASSWORD).then(() => null, (e: Error) => e);
    expect(failed?.message).toBe('Quick unlock was not turned on.');
    for (const text of [failed?.message, failed?.stack, vault.getState().error]) expect(String(text)).not.toContain(PASSWORD);
    expect(map.has(QUICK_UNLOCK_KEY)).toBe(false);
    ctl.setAnswer = 'pass';

    expect(await vault.enableQuickUnlock(PASSWORD)).toBe(true);
    expect(vault.getState()).toMatchObject({ quickUnlock: true, error: null });
    expect(ctl.copy).toBe(PASSWORD);
    expect(map.get(QUICK_UNLOCK_KEY)).toBe('1');

    vault.lock();
    expect(await vault.quickUnlock()).toBe(true);
    expect(vault.getState()).toMatchObject({ status: 'unlocked', error: null });
    expect(vault.phrase()).toBe(phrase);

    // After a restart: locked, with quick unlock on, and it opens.
    const again = createVault({ secrets: { ...store }, gate });
    await again.load();
    expect(again.getState()).toMatchObject({ status: 'locked', quickUnlock: true });
    expect(await again.quickUnlock()).toBe(true);
    expect(again.phrase()).toBe(phrase);

    // A host with no gate: off, though the flag is stored.
    const noGate = createVault({ secrets: { ...store } });
    await noGate.load();
    expect(noGate.getState().quickUnlock).toBe(false);
    await expect(noGate.enableQuickUnlock(PASSWORD)).rejects.toThrow(/no quick unlock/);
    await expect(noGate.quickUnlock()).rejects.toThrow(/Quick unlock is off/);
  },
  LONG,
);

test(
  'quick unlock: a cancel changes nothing; an unreadable or out-of-date copy turns it off',
  async () => {
    const { store, map } = memoryStore();
    const { gate, ctl } = memoryGate();
    const vault = createVault({ secrets: store, gate });
    await vault.load();
    await vault.create(Wallet.createRandom().mnemonic!.phrase, PASSWORD);
    await vault.enableQuickUnlock(PASSWORD);
    vault.lock();

    ctl.answer = 'cancel';
    expect(await vault.quickUnlock()).toBe(false);
    expect(vault.getState()).toMatchObject({ status: 'locked', quickUnlock: true, error: null });

    // The device voided the copy (a new fingerprint): off, and the user goes back to the password.
    ctl.answer = 'fail';
    const voided = await vault.quickUnlock().then(() => null, (e: Error) => e);
    expect(voided?.message).toMatch(/turned off/);
    for (const text of [voided?.message, voided?.stack, vault.getState().error]) expect(String(text)).not.toContain(PASSWORD);
    expect(vault.getState()).toMatchObject({ status: 'locked', quickUnlock: false });
    expect(map.has(QUICK_UNLOCK_KEY)).toBe(false);
    expect(ctl.copy).toBeNull();
    await expect(vault.quickUnlock()).rejects.toThrow(/Quick unlock is off/);

    // Out of date: the gate holds a password that the keystore no longer has.
    ctl.answer = 'pass';
    await vault.enableQuickUnlock(PASSWORD);
    ctl.copy = 'another Horse 8';
    await expect(vault.quickUnlock()).rejects.toThrow(/turned off/);
    expect(vault.getState()).toMatchObject({ status: 'locked', quickUnlock: false });
    expect(ctl.copy).toBeNull();

    // The password still opens it.
    await vault.unlock(PASSWORD);
    expect(vault.getState().status).toBe('unlocked');
  },
  LONG,
);

test(
  'quick unlock: a password change and a destroy take the copy away; a lock during the check wins',
  async () => {
    const { store, map } = memoryStore();
    const { gate, ctl } = memoryGate();
    const vault = createVault({ secrets: store, gate });
    await vault.load();
    await vault.create(Wallet.createRandom().mnemonic!.phrase, PASSWORD);
    await vault.enableQuickUnlock(PASSWORD);

    const next = 'another Horse 8';
    await vault.changePassword(PASSWORD, next);
    expect(vault.getState().quickUnlock).toBe(false);
    expect(ctl.copy).toBeNull();
    expect(map.has(QUICK_UNLOCK_KEY)).toBe(false);
    await vault.enableQuickUnlock(next);

    // The user locks while the check is still open: the check must not unlock afterwards.
    vault.lock();
    let release!: () => void;
    ctl.wait = new Promise((r) => (release = r));
    const opening = vault.quickUnlock();
    await Promise.resolve();
    vault.lock();
    release();
    await expect(opening).rejects.toThrow(/locked before it opened/);
    expect(vault.getState()).toMatchObject({ status: 'locked', quickUnlock: true });
    expect(() => vault.phrase()).toThrow(/locked/);
    ctl.wait = null;

    // Quick unlock can be turned off while locked.
    await vault.disableQuickUnlock();
    expect(vault.getState().quickUnlock).toBe(false);
    expect(ctl.copy).toBeNull();
    await vault.enableQuickUnlock(next);

    await vault.destroy();
    expect(vault.getState()).toMatchObject({ status: 'none', quickUnlock: false });
    expect(ctl.copy).toBeNull();
    expect(map.size).toBe(0);
  },
  LONG,
);

test(
  'quick unlock: a copy that refuses its delete does not stop a destroy, and each load deletes it again',
  async () => {
    const { store, map } = memoryStore();
    const { gate, ctl } = memoryGate();
    const vault = createVault({ secrets: store, gate });
    await vault.load();
    await vault.create(Wallet.createRandom().mnemonic!.phrase, PASSWORD);
    await vault.enableQuickUnlock(PASSWORD);

    // A voided copy must not keep the wallet on the device.
    ctl.failDelete = true;
    await vault.destroy();
    expect(vault.getState()).toMatchObject({ status: 'none', quickUnlock: false });
    expect(map.has(VAULT_KEY)).toBe(false);
    expect(ctl.copy).toBe(PASSWORD);
    expect(map.get(QUICK_UNLOCK_KEY)).toBe('off');

    // A load whose delete fails again still loads.
    const again = createVault({ secrets: { ...store }, gate });
    await again.load();
    expect(again.getState()).toMatchObject({ status: 'none', quickUnlock: false });
    expect(ctl.copy).toBe(PASSWORD);

    ctl.failDelete = false;
    const third = createVault({ secrets: { ...store }, gate });
    await third.load();
    expect(ctl.copy).toBeNull();
    expect(map.has(QUICK_UNLOCK_KEY)).toBe(false);
  },
  LONG,
);

test(
  'quick unlock: a failed delete shows, and a new wallet never takes over an old copy',
  async () => {
    const { store, map } = memoryStore();
    const { gate, ctl } = memoryGate();
    const vault = createVault({ secrets: store, gate });
    await vault.load();
    await vault.create(Wallet.createRandom().mnemonic!.phrase, PASSWORD);
    await vault.enableQuickUnlock(PASSWORD);

    // The user turns quick unlock off and the delete fails: the user must know.
    ctl.failDelete = true;
    await expect(vault.disableQuickUnlock()).rejects.toThrow(/not deleted yet/);
    expect(vault.getState().quickUnlock).toBe(false);
    // A password change succeeds, and says that the copy is still there.
    const next = 'another Horse 8';
    await vault.enableQuickUnlock(PASSWORD);
    await vault.changePassword(PASSWORD, next);
    expect(vault.getState()).toMatchObject({ quickUnlock: false, error: expect.stringMatching(/not deleted yet/) });
    ctl.failDelete = false;
    await vault.enableQuickUnlock(next);

    // A host with no gate destroys the wallet: the copy must not come back on later.
    const noGate = createVault({ secrets: { ...store } });
    await noGate.load();
    await noGate.destroy();
    expect(map.get(QUICK_UNLOCK_KEY)).toBe('off');
    // It cannot delete the copy, and says so.
    expect(noGate.getState()).toMatchObject({ status: 'none', error: expect.stringMatching(/not deleted yet/) });
    // A new wallet with the same password, then a host with the gate again: off, and the copy is gone.
    await noGate.create(Wallet.createRandom().mnemonic!.phrase, next);
    const withGate = createVault({ secrets: { ...store }, gate });
    await withGate.load();
    expect(withGate.getState()).toMatchObject({ status: 'locked', quickUnlock: false });
    await expect(withGate.quickUnlock()).rejects.toThrow(/Quick unlock is off/);
    expect(ctl.copy).toBeNull();
  },
  LONG,
);

test(
  'a load takes the address out of an earlier keystore, with no password, and the unlock still gives it',
  async () => {
    // A keystore of an earlier build (or Ender's): ethers' format, with the address in the clear.
    const phrase = Wallet.createRandom().mnemonic!.phrase;
    const account = deriveAccount(phrase);
    const old = await encryptKeystoreJson(
      { address: account.address, privateKey: account.privateKey, mnemonic: { entropy: Mnemonic.fromPhrase(phrase).entropy, path: accountPath(0), locale: 'en' } },
      PASSWORD,
      { scrypt: { N: 1024 } },
    );
    const hex = account.address.slice(2).toLowerCase();
    expect(old.toLowerCase()).toContain(hex);

    // A write that fails does not stop the load: the keystore stays, and the next load tries again.
    const { store, map } = memoryStore();
    map.set(VAULT_KEY, old);
    // A store can fail in a promise or throw at once.
    for (const set of [async () => Promise.reject(new Error('disk full')), () => { throw new Error('disk full'); }]) {
      const failing = createVault({ secrets: { ...store, set } });
      await failing.load();
      expect(failing.getState()).toMatchObject({ status: 'locked', address: null, error: null });
      expect(map.get(VAULT_KEY)).toBe(old);
    }

    const vault = createVault({ secrets: store });
    await vault.load();
    expect(vault.getState()).toMatchObject({ status: 'locked', address: null });
    const stored = map.get(VAULT_KEY)!;
    expect(stored.toLowerCase()).not.toContain(hex);
    // Only the address went: the key, the phrase and their MAC are as they were.
    const expected = JSON.parse(old) as { address?: string; 'x-ethers': { gethFilename?: string } };
    delete expected.address;
    delete expected['x-ethers'].gethFilename;
    expect(JSON.parse(stored)).toEqual(expected);

    await vault.unlock(PASSWORD);
    expect(vault.getState()).toMatchObject({ status: 'unlocked', address: account.address });
    expect(vault.phrase()).toBe(phrase);
    // A later load writes nothing.
    await vault.load();
    expect(map.get(VAULT_KEY)).toBe(stored);
  },
  LONG,
);

test(
  'a new phrase is new one time; an imported phrase and a phrase after a lock are not',
  async () => {
    const make = async (isNew?: boolean) => {
      const vault = createVault({ secrets: memoryStore().store });
      await vault.load();
      await vault.create(Wallet.createRandom().mnemonic!.phrase, PASSWORD, isNew);
      return vault;
    };
    const made = await make(true);
    expect([made.takeNew(), made.takeNew()]).toEqual([true, false]);
    expect((await make()).takeNew()).toBe(false);

    const locked = await make(true);
    locked.lock();
    expect(locked.takeNew()).toBe(false);
    await locked.unlock(PASSWORD);
    expect(locked.takeNew()).toBe(false);
  },
  120_000,
);
