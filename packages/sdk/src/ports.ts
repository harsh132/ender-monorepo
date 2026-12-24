import type { EngineCommand, EngineEvent } from './engine/protocol';

/**
 * What the SDK needs from its platform. Each app gives the adapters; the SDK imports no
 * platform module.
 */

export type SqlValue = string | number | null | Uint8Array;

/** An open, keyed SQLite database. */
export interface Sql {
  /** Runs one or more statements, with no parameters and no result. */
  exec(sql: string): Promise<void>;
  run(sql: string, params?: SqlValue[]): Promise<void>;
  all<T>(sql: string, params?: SqlValue[]): Promise<T[]>;
  close(): Promise<void>;
}

/**
 * Opens a database and keys it with a 32-byte hex key. It must throw when the build has no
 * cipher (a stock SQLite accepts `PRAGMA key` and writes plaintext) and when the key is wrong.
 * Each call gives a new connection: a connection that is already keyed ignores a second key.
 *
 * Mobile: SQLCipher through `expo-sqlite`. Extension: SQLite3 Multiple Ciphers over OPFS.
 *
 * An open that fails after it opened a connection closes it. If that close fails too, the error
 * carries the connection (`withUnclosed`): a host can refuse to delete an open file, so a reset
 * closes it again first.
 */
export type OpenSql = (name: string, keyHex: string) => Promise<Sql>;

/** A connection that did not close. */
export type Closable = { close(): Promise<void> };

/** Gives an error the connection that did not close, for `unclosedOf`. */
export const withUnclosed = (e: unknown, connection: Closable): Error =>
  Object.assign(e instanceof Error ? e : new Error(String(e)), { unclosed: connection });

export const unclosedOf = (e: unknown): Closable | null => (e as { unclosed?: Closable } | null)?.unclosed ?? null;

/**
 * Deletes a database file and a journal that a crash left beside it. The SDK closes its
 * connections to the file first. A file that does not exist is no error: a reset that failed part
 * way must be able to run again.
 */
export type DeleteSql = (name: string) => Promise<void>;

/**
 * Where the vault keeps its keystore. Mobile: `expo-secure-store` (the Keychain or the Keystore).
 * Extension: the offscreen document's local storage. The keystore is scrypt-protected ciphertext
 * either way; a secure store adds that the file is also out of other apps' reach.
 */
export interface SecretStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/**
 * Quick unlock: the vault password, kept a second time behind a device check (biometrics on
 * mobile, a passkey in the extension). The vault decides when to write and delete it, and keeps
 * the "on" flag in its `SecretStore`, so that a lock screen can show the button without a prompt.
 *
 * It holds the password, not the phrase: every quick unlock still decrypts and checks the keystore.
 */
export interface PasswordGate {
  /**
   * Keeps the password. The user must pass the check first: on iOS a Keychain write does not ask
   * by itself, and without the check anyone holding an unlocked phone could turn this on. False when
   * the user cancels.
   */
  set(password: string): Promise<boolean>;
  /**
   * Asks for the check, then gives the password. Null when the user cancels. Throws when the copy
   * is gone or cannot be read (deleted, or voided by a new fingerprint or face): the vault then
   * turns quick unlock off.
   */
  get(): Promise<string | null>;
  delete(): Promise<void>;
}

/** What a passkey that holds a wallet gives. `secret`: its PRF output, 32 bytes, the same each time and on each device. */
export type WalletKey = {
  /** The credential, for the next prompts. */
  id: string;
  secret: Uint8Array;
  /** The passkey is in the user's account with its provider, not on this device only. */
  synced: boolean;
};

/** Why a passkey gave no wallet. `no-secret`: it has no PRF. `not-a-wallet`: another passkey of Ender, such as quick unlock's. */
export type WalletKeyRefusal = 'no-secret' | 'not-a-wallet';

/**
 * A passkey that is the wallet: its secret gives the phrase (`passkeyKeys`). Not `PasswordGate`, whose
 * passkey only keeps a password. Each prompt must check the user (fingerprint, face or PIN), and null
 * is a cancel. A host with no passkeys gives no port.
 */
export interface WalletPasskey {
  /** Makes a new passkey. */
  create(): Promise<WalletKey | WalletKeyRefusal | null>;
  /** Asks for this passkey; `null`: for any that holds a wallet, from this device or synced to it. */
  get(id: string | null): Promise<WalletKey | WalletKeyRefusal | null>;
}

/** The RAILGUN engine host, `@ender/engine`: in a WebView on mobile, in the same document in the extension. */
export interface Engine {
  send<T = unknown>(command: EngineCommand): Promise<T>;
  onEvent(listener: (event: EngineEvent) => void): () => void;
  /**
   * Gives a new engine document: the old one, and all that it held in memory, is gone. Commands
   * after this wait for the new document's `ready`; commands still waiting on the old one fail.
   */
  restart(): void;
}

/** A value that changes, for `useSyncExternalStore` and for a proxy over a port. */
export interface Store<S> {
  getState(): S;
  subscribe(listener: () => void): () => void;
}
