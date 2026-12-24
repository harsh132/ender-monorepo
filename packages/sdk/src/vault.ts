import { decryptKeystoreJson, encryptKeystoreJson, getAddress, Mnemonic, type KeystoreAccount } from 'ethers';

import { accountPath, deriveAccount, normaliseMnemonic, passkeyKeys } from './keys';
import { isAcceptablePassword, MIN_PASSWORD_LENGTH } from './password';
import type { PasswordGate, SecretStore, Store, WalletKey, WalletKeyRefusal, WalletPasskey } from './ports';

/**
 * The vault: the only place where the recovery phrase is stored. Ender's `src/lib/wallet/keystore.ts`.
 *
 * The format is the standard Web3 Secret Storage keystore (ethers), with the phrase in the
 * `x-ethers` extension as entropy: a reviewed format, not hand-made encryption. It is the same on
 * every platform, so a keystore written on one opens on another, and Ender's opens here (same
 * storage key, same scrypt cost).
 *
 * One phrase for each device (docs/decisions.md), and one vault for each store, so that no two can
 * write the keystore at once: `createVault` with a store that already has a vault returns that vault.
 * The registry is on `globalThis`, so a second copy of this module (a hot reload, a bundle with two
 * copies) finds it too. The boundary is one process and one store object for each storage.
 *
 * Every unlock decrypts the keystore with the password, and checks what it decrypts. Quick unlock
 * (biometrics on mobile, a passkey in the extension) keeps the password behind a `PasswordGate` and
 * opens the keystore with it the same way.
 *
 * A wallet can also have no password: a passkey makes it and opens it (`WalletPasskey`). The passkey's
 * secret gives the phrase and the keystore's password (`passkeyKeys`), so the keystore, its checks and
 * every service after the unlock are the same. The passkey is then the wallet: on a new device it
 * gives the phrase again, and without it only the written phrase does.
 *
 * The keystore stores no address: ethers writes one (`address`, and the file name in `x-ethers`, which
 * ends with it), in the clear, and the vault takes both out, so a locked wallet names none. They are
 * optional in the format, and the MAC does not cover them. A load takes them out of a keystore of an
 * earlier build (or Ender's) with no password. The address shows only after an unlock. Quick unlock never opens the password gates: reveal, change password.
 *
 * Errors: the vault shows and throws only its own fixed messages. Errors from below (ethers, the
 * store) can carry the input, a password too, so they become a message with their code only.
 */

/** Ender's storage key, so that an Ender keystore opens here. */
export const VAULT_KEY = 'wallet.vault.v1';

/**
 * '1' while quick unlock is on; 'off' while a copy may still be behind the gate, so that each load
 * deletes it again. No secret: the password copy is behind the gate.
 */
export const QUICK_UNLOCK_KEY = 'wallet.quick-unlock.v1';

/**
 * What the keystore of a wallet that a passkey opens says of it, in the clear (`ender.passkey` in the
 * JSON): which passkey, if it syncs, and if the user saved the phrase. No secret. It is in the keystore
 * and not beside it, so that one write makes both, and neither can be there without the other. The
 * format's readers skip a field that they do not know.
 */
type PasskeyNote = { id: string | null; synced: boolean; saved: boolean };
type Noted = { ender?: { passkey?: { [K in keyof PasskeyNote]?: unknown } | null } };

/** Null: a password opens this keystore. A note with a damaged ID names no passkey: the prompt then offers every one that the user has. */
const noteOf = (json: string): PasskeyNote | null => {
  const note = (JSON.parse(json) as Noted).ender?.passkey;
  return note ? { id: typeof note.id === 'string' ? note.id : null, synced: note.synced === true, saved: note.saved === true } : null;
};
const withNote = (json: string, passkey: PasskeyNote): string => JSON.stringify({ ...(JSON.parse(json) as object), ender: { passkey } });

const REFUSED: Record<WalletKeyRefusal, string> = {
  'no-secret': 'This passkey cannot hold a wallet. Try another place to save it, or use a recovery phrase.',
  'not-a-wallet': 'That passkey does not hold a wallet. Choose another one, or use your recovery phrase.',
};

const QUICK_RESET = 'Quick unlock was turned off. Unlock with your password, then turn it on again.';
const COPY_STAYS = 'Quick unlock is off, but its copy of the password is not deleted yet. The app tries again at each start.';

/**
 * scrypt N = 2^17, the Web3 Secret Storage standard. This cost is what makes an offline attack on a
 * stolen keystore expensive: do not lower it. In Hermes the JS scrypt takes about 51 s, so the
 * mobile host registers a native one with ethers (`scrypt.register`), as Ender does.
 */
const SCRYPT_N = 1 << 17;

export class IncorrectPasswordError extends Error {
  constructor() {
    super('Incorrect password.');
    this.name = 'IncorrectPasswordError';
  }
}

/** A failure with a message that the vault wrote itself: no secret is in it. */
export class VaultError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VaultError';
  }
}

/** Errors from below can quote their input. Keep only a short code, never the message. */
const safe = (e: unknown): Error => {
  if (e instanceof IncorrectPasswordError || e instanceof VaultError) return e;
  const code = (e as { code?: unknown } | null)?.code;
  return new VaultError(`The vault failed${typeof code === 'string' && /^[A-Z_]{1,40}$/.test(code) ? ` (${code})` : ''}.`);
};

/** False for a string with a lone UTF-16 surrogate: it has no UTF-8 form, and ethers would quote it in its error. */
const wellFormed = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) return false;
  }
  return true;
};

export type VaultState = {
  status: 'loading' | 'none' | 'locked' | 'unlocked';
  /** Account 0, while unlocked only: the keystore does not store it. */
  address: string | null;
  /** On: `quickUnlock` can open the vault. */
  quickUnlock: boolean;
  /**
   * This wallet opens with a passkey and has no password. `synced`: false when the passkey is on this
   * device only, so that a lost device is a lost wallet without the written phrase. `saved`: the user
   * said that the phrase is written down (`phraseSaved`); until then a deleted passkey loses the wallet.
   */
  passkey: { synced: boolean; saved: boolean } | null;
  /** The operation that runs now, if any. */
  busy: 'load' | 'create' | 'unlock' | 'change-password' | 'verify' | 'reveal' | 'phrase-saved' | 'destroy' | 'quick-unlock-on' | 'quick-unlock-off' | null;
  /** 0 to 1 while scrypt runs. */
  progress: number | null;
  error: string | null;
};

export type VaultService = Store<VaultState> & {
  /** Reads the store: `none` or `locked`. */
  load(): Promise<void>;
  /**
   * Creates the keystore from a new or an imported phrase, and leaves the vault unlocked. `isNew`:
   * this app made the phrase a few minutes ago, so no older private note can be its own. Never for
   * an imported phrase: the scan would not find its older notes.
   */
  create(phrase: string, password: string, isNew?: boolean): Promise<void>;
  /** Makes a passkey, and the wallet that it holds. False when the user cancels. */
  createWithPasskey(): Promise<boolean>;
  /** On a device with no wallet: opens the wallet of a passkey that the user has already. False when the user cancels. */
  restoreWithPasskey(): Promise<boolean>;
  unlock(password: string): Promise<void>;
  /**
   * Opens a wallet that a passkey made. False when the user cancels. `any`: the prompt offers every
   * passkey with a wallet, for a user whose stored one does not answer; only this wallet's own opens it.
   */
  unlockWithPasskey(any?: boolean): Promise<boolean>;
  /**
   * Opens the vault with the password behind the gate. False when the user cancels the check. When
   * the copy is unreadable or out of date, it turns quick unlock off and throws.
   */
  quickUnlock(): Promise<boolean>;
  /** Checks the password against the keystore, then keeps it behind the gate (which asks the user). False when the user cancels. */
  enableQuickUnlock(password: string): Promise<boolean>;
  /** Works while locked too: the user can always take the copy away. */
  disableQuickUnlock(): Promise<void>;
  /** Locks at once. An open that is still running does not unlock afterwards. */
  lock(): void;
  /** Turns quick unlock off: its copy holds the old password. */
  changePassword(current: string, next: string): Promise<void>;
  /** For gates such as "show the recovery phrase". Quick paths do not count here. */
  verifyPassword(password: string): Promise<boolean>;
  revealPhrase(password: string): Promise<string>;
  /** The phrase of a wallet that a passkey opens, after a new prompt. Null when the user cancels. */
  revealPhraseWithPasskey(): Promise<string | null>;
  /** The user wrote down the phrase of a wallet that a passkey opens: no more reminders on this device. */
  phraseSaved(): Promise<void>;
  /** Deletes the keystore and the quick unlock copy. The phrase is gone unless the user wrote it down. */
  destroy(): Promise<void>;
  /** The phrase, for the other SDK services. Throws while locked. Never store or log it. */
  phrase(): string;
  /** True one time, after a `create` with `isNew`. A lock ends it: the wallet can have notes by the next unlock. */
  takeNew(): boolean;
};

/** The keystore without its address: no `address`, and no file name in `x-ethers`. Throws on a keystore that is not JSON. */
const bare = (json: string): string => {
  const k = JSON.parse(json) as { address?: unknown; 'x-ethers'?: { gethFilename?: unknown } };
  delete k.address;
  if (k['x-ethers']) delete k['x-ethers'].gethFilename;
  return JSON.stringify(k);
};

const normal = (phrase: string): string => {
  try {
    return normaliseMnemonic(phrase);
  } catch {
    throw new VaultError('That is not a valid recovery phrase.');
  }
};

/** The vault of each store in this process, shared by every copy of this module. */
const registry = globalThis as { [key: symbol]: WeakMap<SecretStore, VaultService> | undefined };
const vaults = (registry[Symbol.for('@ender/sdk/vaults')] ??= new WeakMap<SecretStore, VaultService>());

/**
 * The vault for this store: the one that it already has, or a new one. `gate` is for quick unlock;
 * without it, quick unlock is off. `passkey` is for wallets with no password. A store's first vault
 * keeps its ports.
 */
export const createVault = ({ secrets, gate, passkey }: { secrets: SecretStore; gate?: PasswordGate; passkey?: WalletPasskey }): VaultService => {
  const existing = vaults.get(secrets);
  if (existing) return existing;
  const vault = makeVault(secrets, gate, passkey);
  vaults.set(secrets, vault);
  return vault;
};

const makeVault = (secrets: SecretStore, gate: PasswordGate | undefined, passkey: WalletPasskey | undefined): VaultService => {
  let state: VaultState = { status: 'loading', address: null, quickUnlock: false, passkey: null, busy: null, progress: null, error: null };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<VaultState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };
  let mnemonic: string | null = null;
  let fresh = false;
  /** The passkey that last opened this wallet here: right also when the note could not be written again. */
  let opener: string | null = null;
  /** Moves on at each lock and destroy. An operation that began before cannot unlock afterwards. */
  let generation = 0;

  /**
   * One operation at a time, load too, so that no stale read can follow a write. Each records a
   * safe form of its error and throws that form.
   */
  const run = async <T>(busy: NonNullable<VaultState['busy']>, body: (started: number) => Promise<T>): Promise<T> => {
    if (state.busy) throw new VaultError('The vault is busy.');
    // Before any listener hears of it: a lock that a listener makes on seeing `busy` must count.
    const started = generation;
    set({ busy, progress: null, error: null });
    try {
      return await body(started);
    } catch (e) {
      const err = safe(e);
      set({ error: err.message });
      throw err;
    } finally {
      set({ busy: null, progress: null });
    }
  };
  const onProgress = (fraction: number): void => set({ progress: fraction });

  const keystore = async (): Promise<string> => {
    const json = await secrets.get(VAULT_KEY);
    if (!json) throw new VaultError('There is no wallet on this device.');
    return json;
  };

  /**
   * The phrase in the keystore, or IncorrectPasswordError.
   *
   * The keystore's MAC covers its key, not the phrase: one flipped bit in `mnemonicCiphertext`
   * gives another valid phrase that passes the password check. So the phrase must derive the very
   * key that the keystore holds, or the keystore is damaged.
   */
  const decrypt = async (json: string, password: string): Promise<{ phrase: string; address: string }> => {
    // A password that cannot be a stored one (create refuses it) is wrong, and ethers would quote it.
    if (!wellFormed(password)) throw new IncorrectPasswordError();
    let account: KeystoreAccount;
    try {
      account = await decryptKeystoreJson(json, password, onProgress);
    } catch (e) {
      // ethers says "incorrect password"; anything else is a real failure (a damaged keystore, a
      // storage error), and telling the user "wrong password" for it would mislead them.
      if (/incorrect password/i.test(e instanceof Error ? e.message : String(e))) throw new IncorrectPasswordError();
      throw e;
    }
    // A keystore without the phrase can sign but cannot derive accounts. This vault never writes one.
    if (!account.mnemonic?.entropy) throw new VaultError('The keystore holds no recovery phrase.');
    const phrase = Mnemonic.fromEntropy(account.mnemonic.entropy).phrase;
    if (deriveAccount(phrase).privateKey !== account.privateKey) {
      throw new VaultError('The keystore is damaged: its recovery phrase does not match its key.');
    }
    // ethers computes the address from the key, which matches the phrase's account 0.
    return { phrase, address: getAddress(account.address) };
  };

  const encrypt = async (phrase: string, password: string): Promise<{ json: string; address: string }> => {
    const account = deriveAccount(phrase);
    const json = await encryptKeystoreJson(
      {
        address: account.address,
        privateKey: account.privateKey,
        mnemonic: { entropy: Mnemonic.fromPhrase(phrase).entropy, path: accountPath(0), locale: 'en' },
      },
      password,
      { scrypt: { N: SCRYPT_N }, progressCallback: onProgress },
    );
    return { json: bare(json), address: account.address };
  };

  /** Unlocks, unless a lock or a destroy came while this operation ran. */
  const unlocked = (phrase: string, address: string, started: number, isNew = false): void => {
    if (generation !== started) throw new VaultError('The vault was locked before it opened.');
    mnemonic = phrase;
    fresh = isNew;
    set({ status: 'unlocked', address });
  };

  /**
   * Off first, as 'off': if anything below fails, no quick path is offered, and the next load
   * deletes the copy again. Also with no gate: a copy from a host that had one must not come back
   * on, for this wallet or a later one. False when the copy is not deleted yet.
   */
  const quickOff = async (): Promise<boolean> => {
    if (!gate) {
      // No gate to delete with here: mark a flag from a host that had one, for its next load. A
      // flag means that a copy can still be there.
      if ((await secrets.get(QUICK_UNLOCK_KEY)) === null) return true;
      await secrets.set(QUICK_UNLOCK_KEY, 'off');
      return false;
    }
    await secrets.set(QUICK_UNLOCK_KEY, 'off');
    if (state.quickUnlock) set({ quickUnlock: false });
    return sweep(gate);
  };

  /**
   * Deletes the copy, then the flag. A copy that the device voided can refuse its delete, and that
   * must not stop a destroy or a password change: the flag then stays 'off', a load tries again,
   * and the operation shows COPY_STAYS. The copy is never read while the flag is not '1'.
   */
  const sweep = async (gate: PasswordGate): Promise<boolean> => {
    try {
      await gate.delete();
    } catch {
      return false;
    }
    await secrets.delete(QUICK_UNLOCK_KEY);
    return true;
  };
  /** After an operation that succeeded: the user must know that the copy is still there. */
  const reportCopy = (swept: boolean): void => {
    if (!swept) set({ error: COPY_STAYS });
  };

  /** The answer of a prompt: the key, or null for a cancel. */
  const keyOf = (answer: WalletKey | WalletKeyRefusal | null): WalletKey | null => {
    if (typeof answer === 'string') throw new VaultError(REFUSED[answer]);
    // A shorter secret could be guessed, and a wrong one would make another wallet.
    if (answer && answer.secret.length !== 32) throw new VaultError(REFUSED['no-secret']);
    return answer;
  };
  const prompt = async (ask: (port: WalletPasskey) => Promise<WalletKey | WalletKeyRefusal | null>): Promise<WalletKey | null> => {
    if (!passkey) throw new VaultError('This device has no passkeys.');
    let answer: WalletKey | WalletKeyRefusal | null;
    try {
      answer = await ask(passkey);
    } catch {
      throw new VaultError('The passkey did not work. Try again.');
    }
    return keyOf(answer);
  };

  /** One phrase for each device: never write over a keystore. The store decides, not the state, which another service over the same store may have made stale. */
  const checkEmpty = async (): Promise<void> => {
    if (state.status === 'loading') throw new VaultError('The vault has not loaded yet.');
    const existing = await secrets.get(VAULT_KEY);
    if (state.status === 'none' && !existing) return;
    if (existing && state.status !== 'unlocked') set({ status: 'locked', address: null });
    throw new VaultError('This device already has a wallet. Destroy it first.');
  };

  /** Writes the first keystore and unlocks. `key`: the passkey that opens it; null: a password does. */
  const start = async (phrase: string, password: string, key: WalletKey | null, isNew: boolean, started: number): Promise<void> => {
    // A new wallet never takes over quick unlock from an earlier one: the user turns it on.
    const swept = await quickOff();
    const { json, address } = await encrypt(phrase, password);
    await secrets.set(VAULT_KEY, key ? withNote(json, { id: key.id, synced: key.synced, saved: false }) : json);
    opener = key && key.id;
    set({ passkey: key && { synced: key.synced, saved: false } });
    // The keystore is written. A lock that came meanwhile leaves it locked.
    if (generation !== started) set({ status: 'locked', address: null });
    unlocked(phrase, address, started, isNew);
    reportCopy(swept);
  };

  const startWithPasskey = async (ask: (port: WalletPasskey) => Promise<WalletKey | WalletKeyRefusal | null>, isNew: boolean, started: number): Promise<boolean> => {
    // Before the prompt: a passkey for a wallet that cannot be made would only confuse the user later.
    await checkEmpty();
    const key = await prompt(ask);
    if (!key) return false;
    const { phrase, password } = passkeyKeys(key.secret);
    await start(phrase, password, key, isNew, started);
    return true;
  };

  /** Asks for this wallet's passkey and opens the keystore with it. Null when the user cancels. */
  const openWithPasskey = async (any = false): Promise<{ phrase: string; address: string } | null> => {
    const json = await keystore();
    const note = noteOf(json);
    if (!note) throw new VaultError('This wallet opens with its password.');
    const key = await prompt((port) => port.get(any ? null : (opener ?? note.id)));
    if (!key) return null;
    let opened: { phrase: string; address: string };
    try {
      opened = await decrypt(json, passkeyKeys(key.secret).password);
    } catch (e) {
      // Never "incorrect password": there is none. The keystore stays as it is.
      if (e instanceof IncorrectPasswordError) throw new VaultError('That passkey does not open this wallet. Choose the one that made it.');
      throw e;
    }
    opener = key.id;
    if (key.id !== note.id || key.synced !== note.synced) {
      // A passkey can start to sync later. If the write fails, the next unlock tries again.
      await secrets.set(VAULT_KEY, withNote(json, { ...note, id: key.id, synced: key.synced })).catch(() => {});
      set({ passkey: { synced: key.synced, saved: note.saved } });
    }
    return opened;
  };

  /**
   * The phrase for a screen, unless a lock or a destroy came meanwhile: a locked wallet shows none. The
   * check is after `run`, whose last notice a listener can answer with a lock.
   */
  const reveal = async (open: () => Promise<string | null>): Promise<string | null> => {
    let from = generation;
    const phrase = await run('reveal', (started) => {
      from = started;
      return open();
    });
    if (phrase !== null && generation !== from) throw new VaultError('The wallet was locked before it showed the phrase.');
    return phrase;
  };

  const checkPassword = (password: string): void => {
    if (!wellFormed(password)) throw new VaultError('That password has a character that cannot be used.');
    if (!isAcceptablePassword(password)) {
      throw new VaultError(`Choose a stronger password: at least ${MIN_PASSWORD_LENGTH} characters, not all of one kind.`);
    }
  };

  return {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },

    load: () =>
      run('load', async () => {
        // Locked before anything can fail, so that no failure leaves `unlocked` without a phrase.
        generation += 1;
        mnemonic = null;
        opener = null;
        if (state.status === 'unlocked') set({ status: 'locked', address: null });
        const json = await secrets.get(VAULT_KEY);
        const flag = await secrets.get(QUICK_UNLOCK_KEY);
        // A cleanup that fails again must not stop the load.
        if (flag === 'off' && gate) await sweep(gate).catch(() => {});
        const quick = !!json && !!gate && flag === '1';
        const note = json ? noteOf(json) : null;
        if (json) {
          // A keystore that is not JSON fails here. One with an address (an earlier build's, or
          // Ender's) is written again without it; if that write fails, the next load tries again.
          const without = bare(json);
          if (without !== json) {
            try {
              await secrets.set(VAULT_KEY, without);
            } catch {
              // A store can also throw at once: the load goes on all the same.
            }
          }
        }
        set({ status: json ? 'locked' : 'none', address: null, quickUnlock: quick, passkey: note && { synced: note.synced, saved: note.saved } });
      }),

    create: (phrase, password, isNew) =>
      run('create', async (started) => {
        await checkEmpty();
        checkPassword(password);
        await start(normal(phrase), password, null, isNew === true, started);
      }),

    createWithPasskey: () => run('create', (started) => startWithPasskey((port) => port.create(), true, started)),
    // Not new: the wallet can have private notes from before this device.
    restoreWithPasskey: () => run('create', (started) => startWithPasskey((port) => port.get(null), false, started)),

    unlock: (password) =>
      run('unlock', async (started) => {
        const { phrase, address } = await decrypt(await keystore(), password);
        unlocked(phrase, address, started);
      }),

    unlockWithPasskey: (any) =>
      run('unlock', async (started) => {
        const opened = await openWithPasskey(any === true);
        if (!opened) return false;
        unlocked(opened.phrase, opened.address, started);
        return true;
      }),

    quickUnlock: () =>
      run('unlock', async (started) => {
        if (!gate || !state.quickUnlock) throw new VaultError('Quick unlock is off.');
        const json = await keystore();
        let password: string | null;
        try {
          password = await gate.get();
        } catch {
          await quickOff();
          throw new VaultError(QUICK_RESET);
        }
        if (password === null) return false;
        let opened: { phrase: string; address: string };
        try {
          opened = await decrypt(json, password);
        } catch (e) {
          if (!(e instanceof IncorrectPasswordError)) throw e;
          // The copy is out of date: the keystore has another password now.
          await quickOff();
          throw new VaultError(QUICK_RESET);
        }
        unlocked(opened.phrase, opened.address, started);
        return true;
      }),

    enableQuickUnlock: (password) =>
      run('quick-unlock-on', async () => {
        if (!gate) throw new VaultError('This device has no quick unlock.');
        // A wrong copy would only fail later, at the lock screen.
        await decrypt(await keystore(), password);
        let kept: boolean;
        try {
          kept = await gate.set(password);
        } catch {
          throw new VaultError('Quick unlock was not turned on.');
        }
        if (!kept) return false;
        await secrets.set(QUICK_UNLOCK_KEY, '1');
        set({ quickUnlock: true });
        return true;
      }),

    disableQuickUnlock: () =>
      run('quick-unlock-off', async () => {
        if (!(await quickOff())) throw new VaultError(COPY_STAYS);
      }),

    lock: () => {
      generation += 1;
      mnemonic = null;
      if (state.status === 'unlocked') set({ status: 'locked', address: null });
    },

    changePassword: (current, next) =>
      run('change-password', async () => {
        checkPassword(next);
        const { phrase } = await decrypt(await keystore(), current);
        // The new keystore replaces the old in one write: there is never a moment with no keystore.
        await secrets.set(VAULT_KEY, (await encrypt(phrase, next)).json);
        // The new keystore has no note of a passkey: a password opens it.
        if (state.passkey) set({ passkey: null });
        // If this fails, the old copy stays; the next quick unlock finds it out of date and turns off.
        reportCopy(await quickOff());
      }),

    verifyPassword: (password) =>
      run('verify', async () => {
        try {
          await decrypt(await keystore(), password);
          return true;
        } catch (e) {
          if (e instanceof IncorrectPasswordError) return false;
          throw e;
        }
      }),

    revealPhrase: async (password) => (await reveal(async () => (await decrypt(await keystore(), password)).phrase))!,

    revealPhraseWithPasskey: () => reveal(async () => (await openWithPasskey())?.phrase ?? null),

    phraseSaved: () =>
      run('phrase-saved', async () => {
        const json = await keystore();
        const note = noteOf(json);
        if (!note || state.status !== 'unlocked') throw new VaultError('There is no open passkey wallet.');
        await secrets.set(VAULT_KEY, withNote(json, { ...note, saved: true }));
        set({ passkey: { synced: note.synced, saved: true } });
      }),

    destroy: () =>
      run('destroy', async () => {
        // Locked first: if the delete fails, the keystore is still there, and the state says so.
        generation += 1;
        mnemonic = null;
        if (state.status === 'unlocked') set({ status: 'locked', address: null });
        const swept = await quickOff();
        await secrets.delete(VAULT_KEY);
        set({ status: 'none', address: null, passkey: null });
        reportCopy(swept);
      }),

    phrase: () => {
      if (!mnemonic) throw new VaultError('The wallet is locked.');
      return mnemonic;
    },
    takeNew: () => {
      const was = fresh && mnemonic !== null;
      fresh = false;
      return was;
    },
  };
};
