import { decryptKeystoreJson, encryptKeystoreJson, getAddress, Mnemonic, type KeystoreAccount } from 'ethers';

import { accountPath, deriveAccount, normaliseMnemonic } from './keys';
import { isAcceptablePassword, MIN_PASSWORD_LENGTH } from './password';
import type { SecretStore, Store } from './ports';

/**
 * The vault: the only place where the recovery phrase is stored. Ender's `src/lib/wallet/keystore.ts`.
 *
 * The format is the standard Web3 Secret Storage keystore (ethers), with the phrase in the
 * `x-ethers` extension as entropy: a reviewed format, not hand-made encryption. It is the same on
 * every platform, so a keystore written on one opens on another, and Ender's opens here (same
 * storage key, same scrypt cost).
 *
 * One phrase for each device (docs/decisions.md). The password is the base unlock. A host can add
 * its own quicker path (biometrics on mobile, a passkey in the extension) that gives the phrase
 * back from its own secure storage; `unlockWithPhrase` checks that phrase against this keystore.
 *
 * Errors: the vault shows and throws only its own fixed messages. Errors from below (ethers, the
 * store) can carry the input, a password too, so they become a message with their code only.
 */

/** Ender's storage key, so that an Ender keystore opens here. */
export const VAULT_KEY = 'wallet.vault.v1';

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
  /** Account 0. The keystore stores it in the clear, so it is known while locked. */
  address: string | null;
  /** The operation that runs now, if any. */
  busy: 'load' | 'create' | 'unlock' | 'change-password' | 'verify' | 'reveal' | 'destroy' | null;
  /** 0 to 1 while scrypt runs. */
  progress: number | null;
  error: string | null;
};

export type VaultService = Store<VaultState> & {
  /** Reads the store: `none` or `locked`. */
  load(): Promise<void>;
  /** Creates the keystore from a new or an imported phrase, and leaves the vault unlocked. */
  create(phrase: string, password: string): Promise<void>;
  unlock(password: string): Promise<void>;
  /** For a host's quick path: the phrase must be this vault's. */
  unlockWithPhrase(phrase: string): Promise<void>;
  /** Locks at once. An open that is still running does not unlock afterwards. */
  lock(): void;
  changePassword(current: string, next: string): Promise<void>;
  /** For gates such as "show the recovery phrase". Quick paths do not count here. */
  verifyPassword(password: string): Promise<boolean>;
  revealPhrase(password: string): Promise<string>;
  /** Deletes the keystore. The phrase is gone unless the user wrote it down. */
  destroy(): Promise<void>;
  /** The phrase, for the other SDK services. Throws while locked. Never store or log it. */
  phrase(): string;
};

const addressOf = (json: string): string => {
  const address = (JSON.parse(json) as { address?: unknown }).address;
  if (typeof address !== 'string') throw new VaultError('The keystore has no address.');
  return getAddress(address.startsWith('0x') ? address : `0x${address}`);
};

const normal = (phrase: string): string => {
  try {
    return normaliseMnemonic(phrase);
  } catch {
    throw new VaultError('That is not a valid recovery phrase.');
  }
};

export const createVault = ({ secrets }: { secrets: SecretStore }): VaultService => {
  let state: VaultState = { status: 'loading', address: null, busy: null, progress: null, error: null };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<VaultState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };
  let mnemonic: string | null = null;
  /** Moves on at each lock and destroy. An operation that began before cannot unlock afterwards. */
  let generation = 0;

  /**
   * One operation at a time, load too, so that no stale read can follow a write. Each records a
   * safe form of its error and throws that form.
   */
  const run = async <T>(busy: NonNullable<VaultState['busy']>, body: (started: number) => Promise<T>): Promise<T> => {
    if (state.busy) throw new VaultError('The vault is busy.');
    set({ busy, progress: null, error: null });
    try {
      return await body(generation);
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
  const decrypt = async (json: string, password: string): Promise<string> => {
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
    return phrase;
  };

  const encrypt = async (phrase: string, password: string): Promise<string> => {
    const account = deriveAccount(phrase);
    return encryptKeystoreJson(
      {
        address: account.address,
        privateKey: account.privateKey,
        mnemonic: { entropy: Mnemonic.fromPhrase(phrase).entropy, path: accountPath(0), locale: 'en' },
      },
      password,
      { scrypt: { N: SCRYPT_N }, progressCallback: onProgress },
    );
  };

  /** Unlocks, unless a lock or a destroy came while this operation ran. */
  const unlocked = (phrase: string, address: string, started: number): void => {
    if (generation !== started) throw new VaultError('The vault was locked before it opened.');
    mnemonic = phrase;
    set({ status: 'unlocked', address });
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
        const json = await secrets.get(VAULT_KEY);
        mnemonic = null;
        set(json ? { status: 'locked', address: addressOf(json) } : { status: 'none', address: null });
      }),

    create: (phrase, password) =>
      run('create', async (started) => {
        if (state.status === 'loading') throw new VaultError('The vault has not loaded yet.');
        // One phrase for each device: never write over a keystore. The store decides, not the
        // state, which another service over the same store may have made stale.
        const existing = await secrets.get(VAULT_KEY);
        if (state.status !== 'none' || existing) {
          if (existing) set({ status: state.status === 'unlocked' ? 'unlocked' : 'locked', address: addressOf(existing) });
          throw new VaultError('This device already has a wallet. Destroy it first.');
        }
        checkPassword(password);
        const phraseNow = normal(phrase);
        const json = await encrypt(phraseNow, password);
        await secrets.set(VAULT_KEY, json);
        // The keystore is written. A lock that came meanwhile leaves it locked.
        if (generation !== started) set({ status: 'locked', address: addressOf(json) });
        unlocked(phraseNow, addressOf(json), started);
      }),

    unlock: (password) =>
      run('unlock', async (started) => {
        const json = await keystore();
        unlocked(await decrypt(json, password), addressOf(json), started);
      }),

    unlockWithPhrase: (phrase) =>
      run('unlock', async (started) => {
        const json = await keystore();
        const phraseNow = normal(phrase);
        const address = addressOf(json);
        if (deriveAccount(phraseNow).address !== address) throw new VaultError('This recovery phrase is not the one in this vault.');
        unlocked(phraseNow, address, started);
      }),

    lock: () => {
      generation += 1;
      mnemonic = null;
      if (state.status === 'unlocked') set({ status: 'locked' });
    },

    changePassword: (current, next) =>
      run('change-password', async () => {
        checkPassword(next);
        const phrase = await decrypt(await keystore(), current);
        // The new keystore replaces the old in one write: there is never a moment with no keystore.
        await secrets.set(VAULT_KEY, await encrypt(phrase, next));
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

    revealPhrase: (password) => run('reveal', async () => decrypt(await keystore(), password)),

    destroy: () =>
      run('destroy', async () => {
        generation += 1;
        mnemonic = null;
        await secrets.delete(VAULT_KEY);
        set({ status: 'none', address: null });
      }),

    phrase: () => {
      if (!mnemonic) throw new VaultError('The wallet is locked.');
      return mnemonic;
    },
  };
};
