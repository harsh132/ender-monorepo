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

export type VaultState = {
  status: 'loading' | 'none' | 'locked' | 'unlocked';
  /** Account 0. The keystore stores it in the clear, so it is known while locked. */
  address: string | null;
  /** The operation that runs now, if any. */
  busy: 'create' | 'unlock' | 'change-password' | 'verify' | 'reveal' | 'destroy' | null;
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
  if (typeof address !== 'string') throw new Error('The keystore has no address.');
  return getAddress(address.startsWith('0x') ? address : `0x${address}`);
};

export const createVault = ({ secrets }: { secrets: SecretStore }): VaultService => {
  let state: VaultState = { status: 'loading', address: null, busy: null, progress: null, error: null };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<VaultState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };
  let mnemonic: string | null = null;

  /** One operation at a time; each records its error and passes it on. */
  const run = async <T>(busy: NonNullable<VaultState['busy']>, body: () => Promise<T>): Promise<T> => {
    if (state.busy) throw new Error('The vault is busy.');
    set({ busy, progress: null, error: null });
    try {
      return await body();
    } catch (e) {
      set({ error: e instanceof Error ? e.message : String(e) });
      throw e;
    } finally {
      set({ busy: null, progress: null });
    }
  };
  const onProgress = (fraction: number): void => set({ progress: fraction });

  const keystore = async (): Promise<string> => {
    const json = await secrets.get(VAULT_KEY);
    if (!json) throw new Error('There is no wallet on this device.');
    return json;
  };

  /** The phrase in the keystore, or IncorrectPasswordError. Other failures pass as themselves. */
  const decrypt = async (password: string): Promise<string> => {
    let account: KeystoreAccount;
    try {
      account = await decryptKeystoreJson(await keystore(), password, onProgress);
    } catch (e) {
      // ethers says "incorrect password"; anything else is a real failure (a damaged keystore, a
      // storage error), and telling the user "wrong password" for it would mislead them.
      if (/incorrect password/i.test(e instanceof Error ? e.message : String(e))) throw new IncorrectPasswordError();
      throw e;
    }
    // A keystore without the phrase can sign but cannot derive accounts. This vault never writes one.
    if (!account.mnemonic?.entropy) throw new Error('The keystore holds no recovery phrase.');
    return Mnemonic.fromEntropy(account.mnemonic.entropy).phrase;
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

  const unlocked = (phrase: string, address: string): void => {
    mnemonic = phrase;
    set({ status: 'unlocked', address });
  };

  const checkPassword = (password: string): void => {
    if (!isAcceptablePassword(password)) {
      throw new Error(`Choose a stronger password: at least ${MIN_PASSWORD_LENGTH} characters, not all of one kind.`);
    }
  };

  return {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },

    load: async () => {
      const json = await secrets.get(VAULT_KEY);
      mnemonic = null;
      set(json ? { status: 'locked', address: addressOf(json) } : { status: 'none', address: null });
    },

    create: (phrase, password) =>
      run('create', async () => {
        // One phrase for each device: never write over a keystore.
        if (state.status !== 'none') throw new Error('This device already has a wallet. Destroy it first.');
        checkPassword(password);
        const normal = normaliseMnemonic(phrase);
        const json = await encrypt(normal, password);
        await secrets.set(VAULT_KEY, json);
        unlocked(normal, addressOf(json));
      }),

    unlock: (password) =>
      run('unlock', async () => {
        const json = await keystore();
        unlocked(await decrypt(password), addressOf(json));
      }),

    unlockWithPhrase: (phrase) =>
      run('unlock', async () => {
        const json = await keystore();
        const normal = normaliseMnemonic(phrase);
        const address = addressOf(json);
        if (deriveAccount(normal).address !== address) throw new Error('This recovery phrase is not the one in this vault.');
        unlocked(normal, address);
      }),

    lock: () => {
      mnemonic = null;
      if (state.status === 'unlocked') set({ status: 'locked' });
    },

    changePassword: (current, next) =>
      run('change-password', async () => {
        checkPassword(next);
        const phrase = await decrypt(current);
        // The new keystore replaces the old in one write: there is never a moment with no keystore.
        await secrets.set(VAULT_KEY, await encrypt(phrase, next));
      }),

    verifyPassword: (password) =>
      run('verify', async () => {
        try {
          await decrypt(password);
          return true;
        } catch (e) {
          if (e instanceof IncorrectPasswordError) return false;
          throw e;
        }
      }),

    revealPhrase: (password) => run('reveal', () => decrypt(password)),

    destroy: () =>
      run('destroy', async () => {
        await secrets.delete(VAULT_KEY);
        mnemonic = null;
        set({ status: 'none', address: null });
      }),

    phrase: () => {
      if (!mnemonic) throw new Error('The wallet is locked.');
      return mnemonic;
    },
  };
};
