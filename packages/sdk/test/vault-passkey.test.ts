// `bun test` in packages/sdk. Wallets that a passkey alone makes and opens, with an in-memory store
// and a passkey provider that keeps one secret for each passkey, as an authenticator's PRF does.
import { expect, test } from 'bun:test';
import { decryptKeystoreJson, Mnemonic, Wallet } from 'ethers';

import { createVault, deriveAccount, VAULT_KEY, type SecretStore, type WalletKey, type WalletKeyRefusal, type WalletPasskey } from '../src';
import { passkeyKeys } from '../src/keys';

const memoryStore = () => {
  const map = new Map<string, string>();
  const store: SecretStore = { get: async (k) => map.get(k) ?? null, set: async (k, v) => void map.set(k, v), delete: async (k) => void map.delete(k) };
  return { store, map };
};

/** What the keystore says of its passkey. */
const noteIn = (map: Map<string, string>): unknown => (JSON.parse(map.get(VAULT_KEY)!) as { ender?: { passkey?: unknown } }).ender?.passkey;
const setNote = (map: Map<string, string>, passkey: unknown): void => void map.set(VAULT_KEY, JSON.stringify({ ...JSON.parse(map.get(VAULT_KEY)!), ender: { passkey } }));

/** An account with a passkey provider: its passkeys are on each device that uses it. `next` answers the next prompt in place of a passkey. */
const provider = () => {
  const keys: WalletKey[] = [];
  const asked: Array<string | null> = [];
  const answers: Array<WalletKey | WalletKeyRefusal | null | Error> = [];
  const next = (): { answer: WalletKey | WalletKeyRefusal | null } | null => {
    if (!answers.length) return null;
    const answer = answers.shift()!;
    if (answer instanceof Error) throw answer;
    return { answer };
  };
  const port: WalletPasskey = {
    create: async () => {
      const set = next();
      if (set) return set.answer;
      const key = { id: `key-${keys.length + 1}`, secret: crypto.getRandomValues(new Uint8Array(32)), synced: true };
      keys.push(key);
      return key;
    },
    get: async (id) => {
      asked.push(id);
      const set = next();
      if (set) return set.answer;
      return keys.find((k) => id === null || k.id === id) ?? null;
    },
  };
  return { port, keys, asked, answers };
};

const LONG = 60_000;

test('the phrase and the password of a passkey are HKDF-SHA256 with fixed labels', async () => {
  const secret = Uint8Array.from({ length: 32 }, (_, i) => i);
  // The same with WebCrypto, so that a change of the labels or of the function fails here.
  const key = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  const bits = async (info: string, n: number) =>
    Buffer.from(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode('ender-passkey-wallet-v1'), info: new TextEncoder().encode(info) }, key, n)).toString('hex');
  const { phrase, password } = passkeyKeys(secret);
  expect(Mnemonic.fromPhrase(phrase).entropy).toBe(`0x${await bits('phrase', 128)}`);
  expect(phrase.split(' ')).toHaveLength(12);
  expect(password).toBe(await bits('keystore', 256));
  // The words themselves: the wallets that exist depend on them.
  expect(phrase).toBe('tenant differ sugar aspect sea now century spike core rather rare asthma');
});

test(
  'a passkey makes a wallet, opens it, and gives its phrase; a password does none of these',
  async () => {
    const { store, map } = memoryStore();
    const p = provider();
    const vault = createVault({ secrets: store, passkey: p.port });
    await vault.load();
    expect(vault.getState().passkey).toBeNull();
    expect(await vault.createWithPasskey()).toBe(true);
    const phrase = vault.phrase();
    expect(vault.getState()).toMatchObject({ status: 'unlocked', address: deriveAccount(phrase).address, passkey: { synced: true, saved: false }, quickUnlock: false, busy: null, error: null });
    expect(vault.takeNew()).toBe(true);
    // The store has the standard keystore and the passkey's name, and no secret in the clear.
    const { password } = passkeyKeys(p.keys[0]!.secret);
    expect((await decryptKeystoreJson(map.get(VAULT_KEY)!, password)).address).toBe(deriveAccount(phrase).address);
    const stored = [...map.values()].join('\n');
    expect(stored).not.toContain(password);
    expect(stored).not.toContain(phrase);
    expect(noteIn(map)).toEqual({ id: 'key-1', synced: true, saved: false });

    // A new process.
    const again = createVault({ secrets: { ...store }, passkey: p.port });
    await again.load();
    expect(again.getState()).toMatchObject({ status: 'locked', address: null, passkey: { synced: true, saved: false } });
    p.answers.push(null);
    expect(await again.unlockWithPasskey()).toBe(false);
    expect(again.getState()).toMatchObject({ status: 'locked', error: null });
    expect(await again.unlockWithPasskey()).toBe(true);
    expect(p.asked).toEqual(['key-1', 'key-1']);
    expect(again.phrase()).toBe(phrase);
    expect(again.takeNew()).toBe(false);
    // The phrase needs a prompt of its own, also while unlocked.
    p.answers.push(null);
    expect(await again.revealPhraseWithPasskey()).toBeNull();
    expect(await again.revealPhraseWithPasskey()).toBe(phrase);
    expect(p.asked).toHaveLength(4);
    // The user wrote the phrase down: this stays over a lock, a restart, and a change of the passkey's sync.
    await again.phraseSaved();
    expect(again.getState().passkey).toEqual({ synced: true, saved: true });
    again.lock();
    await expect(again.phraseSaved()).rejects.toThrow(/no open passkey wallet/);
    p.keys[0]!.synced = false;
    await again.unlockWithPasskey();
    const third = createVault({ secrets: { ...store }, passkey: p.port });
    await third.load();
    expect(third.getState().passkey).toEqual({ synced: false, saved: true });
  },
  LONG,
);

test(
  'the passkey gives the same wallet on another device, also after the wallet is deleted here',
  async () => {
    const p = provider();
    const first = memoryStore();
    const vault = createVault({ secrets: first.store, passkey: p.port });
    await vault.load();
    await vault.createWithPasskey();
    const phrase = vault.phrase();
    await vault.destroy();
    expect(first.map.size).toBe(0);
    expect(vault.getState()).toMatchObject({ status: 'none', passkey: null });

    const other = createVault({ secrets: memoryStore().store, passkey: p.port });
    await other.load();
    expect(await other.restoreWithPasskey()).toBe(true);
    // Any passkey with a wallet: this device does not know which.
    expect(p.asked).toEqual([null]);
    expect(other.phrase()).toBe(phrase);
    // Its private notes can be older than this device: the scan must look for them.
    expect(other.takeNew()).toBe(false);
  },
  LONG,
);

test('a cancel, a passkey with no secret, another passkey and a failure make no wallet', async () => {
  const { store, map } = memoryStore();
  const p = provider();
  const vault = createVault({ secrets: store, passkey: p.port });
  await expect(vault.createWithPasskey()).rejects.toThrow(/not loaded/);
  await vault.load();
  p.answers.push(null, null, 'no-secret', { id: 'x', secret: new Uint8Array(16), synced: true }, new Error('NotSupportedError secret'), 'not-a-wallet');
  expect(await vault.createWithPasskey()).toBe(false);
  expect(await vault.restoreWithPasskey()).toBe(false);
  await expect(vault.createWithPasskey()).rejects.toThrow(/cannot hold a wallet/);
  await expect(vault.createWithPasskey()).rejects.toThrow(/cannot hold a wallet/);
  await expect(vault.createWithPasskey()).rejects.toThrow(/^The passkey did not work. Try again.$/);
  await expect(vault.restoreWithPasskey()).rejects.toThrow(/does not hold a wallet/);
  expect(map.size).toBe(0);
  expect(vault.getState()).toMatchObject({ status: 'none', passkey: null, busy: null });
  const none = createVault({ secrets: memoryStore().store });
  await none.load();
  await expect(none.createWithPasskey()).rejects.toThrow(/no passkeys/);
});

test(
  'a passkey that gives another secret opens nothing and changes nothing',
  async () => {
    const { store, map } = memoryStore();
    const p = provider();
    const vault = createVault({ secrets: store, passkey: p.port });
    await vault.load();
    await vault.createWithPasskey();
    const phrase = vault.phrase();
    vault.lock();
    const before = new Map(map);
    p.answers.push({ id: 'key-9', secret: new Uint8Array(32).fill(7), synced: false });
    await expect(vault.unlockWithPasskey()).rejects.toThrow(/does not open this wallet/);
    expect(new Map(map)).toEqual(before);
    expect(vault.getState()).toMatchObject({ status: 'locked', passkey: { synced: true, saved: false } });
    // A damaged note still opens: the prompt offers every passkey, and the note is written again.
    setNote(map, { id: 7, saved: 'yes' });
    await vault.load();
    expect(vault.getState().passkey).toEqual({ synced: false, saved: false });
    expect(await vault.unlockWithPasskey()).toBe(true);
    expect(p.asked.at(-1)).toBeNull();
    expect(vault.phrase()).toBe(phrase);
    expect(noteIn(map)).toEqual({ id: 'key-1', synced: true, saved: false });
    expect(vault.getState().passkey).toEqual({ synced: true, saved: false });
  },
  LONG,
);

test(
  'one wallet for each device, no prompt when there is one, and a lock during the prompt wins',
  async () => {
    const { store, map } = memoryStore();
    const p = provider();
    const vault = createVault({ secrets: store, passkey: p.port });
    await vault.load();
    const phrase = Wallet.createRandom().mnemonic!.phrase;
    await vault.create(phrase, 'correct Horse 9');
    // One value in the store for each wallet: nothing beside it can say that another way opens it.
    expect([...map.keys()]).toEqual([VAULT_KEY]);
    expect(noteIn(map)).toBeUndefined();
    expect(vault.getState().passkey).toBeNull();
    await expect(vault.createWithPasskey()).rejects.toThrow(/already has a wallet/);
    await expect(vault.restoreWithPasskey()).rejects.toThrow(/already has a wallet/);
    await expect(vault.unlockWithPasskey()).rejects.toThrow(/opens with its password/);
    expect(p.keys).toHaveLength(0);
    expect(p.asked).toHaveLength(0);
    await vault.destroy();

    // The wallet is made, because the passkey is, but it stays locked.
    const create = p.port.create;
    p.port.create = async () => {
      vault.lock();
      return create();
    };
    await expect(vault.createWithPasskey()).rejects.toThrow(/locked before it opened/);
    expect(vault.getState()).toMatchObject({ status: 'locked', address: null, passkey: { synced: true, saved: false } });
    expect(() => vault.phrase()).toThrow(/locked/);
    expect(await vault.unlockWithPasskey()).toBe(true);
  },
  LONG,
);

test(
  'a lock during the prompt or the check gives no phrase, with a passkey or with a password',
  async () => {
    const p = provider();
    const vault = createVault({ secrets: memoryStore().store, passkey: p.port });
    await vault.load();
    await vault.createWithPasskey();
    const get = p.port.get;
    p.port.get = async (id) => {
      vault.lock();
      return get(id);
    };
    await expect(vault.revealPhraseWithPasskey()).rejects.toThrow(/locked before it showed/);
    p.port.get = get;
    await vault.unlockWithPasskey();
    /** Locks as soon as the keystore's check has started. */
    const lockAtCheck = (v: typeof vault): void => {
      const off = v.subscribe(() => {
        if (v.getState().progress === null) return;
        off();
        v.lock();
      });
    };
    lockAtCheck(vault);
    await expect(vault.revealPhraseWithPasskey()).rejects.toThrow(/locked before it showed/);
    expect(vault.getState().status).toBe('locked');

    /** Locks at the last notice of the reveal, when it has the phrase already. */
    const lockAtEnd = (v: typeof vault): void => {
      let seen = false;
      const off = v.subscribe(() => {
        if (v.getState().busy === 'reveal') seen = true;
        else if (seen) {
          off();
          v.lock();
        }
      });
    };
    await vault.unlockWithPasskey();
    lockAtEnd(vault);
    await expect(vault.revealPhraseWithPasskey()).rejects.toThrow(/locked before it showed/);

    const other = createVault({ secrets: memoryStore().store });
    await other.load();
    await other.create(Wallet.createRandom().mnemonic!.phrase, 'correct Horse 9');
    lockAtCheck(other);
    await expect(other.revealPhrase('correct Horse 9')).rejects.toThrow(/locked before it showed/);
    await other.unlock('correct Horse 9');
    lockAtEnd(other);
    await expect(other.revealPhrase('correct Horse 9')).rejects.toThrow(/locked before it showed/);
  },
  LONG,
);

test(
  'a stored passkey that does not answer: the user chooses among all, and only the right one opens; a password then takes its place',
  async () => {
    const { store, map } = memoryStore();
    const p = provider();
    const vault = createVault({ secrets: store, passkey: p.port });
    await vault.load();
    await vault.createWithPasskey();
    const phrase = vault.phrase();
    vault.lock();
    setNote(map, { id: 'gone', synced: true, saved: true });
    await vault.load();
    // No passkey with that ID: the prompt ends as a cancel.
    expect(await vault.unlockWithPasskey()).toBe(false);
    p.answers.push({ id: 'key-9', secret: new Uint8Array(32).fill(9), synced: true });
    await expect(vault.unlockWithPasskey(true)).rejects.toThrow(/does not open this wallet/);
    expect(noteIn(map)).toMatchObject({ id: 'gone' });
    // The store refuses the repair of the note: this session still knows which passkey opened the wallet.
    const write = store.set;
    store.set = async () => {
      throw new Error('full');
    };
    expect(await vault.unlockWithPasskey(true)).toBe(true);
    expect(await vault.revealPhraseWithPasskey()).toBe(phrase);
    expect(noteIn(map)).toMatchObject({ id: 'gone' });
    store.set = write;
    vault.lock();
    expect(await vault.unlockWithPasskey()).toBe(true);
    expect(vault.phrase()).toBe(phrase);
    expect(noteIn(map)).toEqual({ id: 'key-1', synced: true, saved: true });

    await vault.changePassword(passkeyKeys(p.keys[0]!.secret).password, 'correct Horse 9');
    expect(vault.getState().passkey).toBeNull();
    expect(noteIn(map)).toBeUndefined();
    vault.lock();
    await vault.unlock('correct Horse 9');
    expect(vault.phrase()).toBe(phrase);
  },
  LONG,
);
