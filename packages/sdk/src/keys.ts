import { HDNodeWallet, Mnemonic, computeHmac, concat, dataSlice, keccak256, randomBytes, toUtf8Bytes } from 'ethers';

const derive = (label: string, mnemonic: string): string => keccak256(toUtf8Bytes(`${label}:${mnemonic}`)).slice(2);

/** Ender's wallet database key (`src/lib/db/key.ts` in ender-wallet): an existing database still opens. */
export const walletDbKey = (mnemonic: string): string => derive('wallet-db-sqlcipher-v1', mnemonic);

/** Encrypts the RAILGUN wallet in the engine host's own store. */
export const engineKey = (mnemonic: string): string => derive('ender-engine-v1', mnemonic);

/** Keys the encrypted SQLite that holds the engine's store (`packages/engine/src/sql-store.ts`). */
export const engineStoreKey = (mnemonic: string): string => derive('ender-engine-store-v1', mnemonic);

/**
 * Keys the app database in a host that has no secure store readable before an unlock (the
 * extension): that host opens the app database at unlock, with this key.
 */
export const appDbKeyFromPhrase = (mnemonic: string): string => derive('ender-app-db-v1', mnemonic);

/**
 * A new 12-word phrase: 16 bytes of entropy, the BIP-39 standard for consumer wallets (Ender's
 * `generateMnemonicPhrase`). ethers' `randomBytes` throws when there is no secure random source;
 * on React Native the host must install one (`react-native-get-random-values`).
 */
export const generateMnemonic = (): string => Mnemonic.fromEntropy(randomBytes(16)).phrase;

/** One block of HKDF-SHA256 (RFC 5869): 32 bytes, as hex. */
const hkdf = (secret: Uint8Array, salt: string, info: string): string =>
  computeHmac('sha256', computeHmac('sha256', toUtf8Bytes(salt), secret), concat([toUtf8Bytes(info), '0x01']));

/**
 * The wallet that a passkey's 32-byte secret (its PRF output) holds: a 12-word phrase, and the
 * password of its keystore on this device. The same passkey gives the same phrase on each device that
 * it syncs to, with no server. CAUTION: never change the labels: each wallet made with a passkey
 * would open as another, empty one.
 */
export const passkeyKeys = (secret: Uint8Array): { phrase: string; password: string } => ({
  phrase: Mnemonic.fromEntropy(dataSlice(hkdf(secret, 'ender-passkey-wallet-v1', 'phrase'), 0, 16)).phrase,
  password: hkdf(secret, 'ender-passkey-wallet-v1', 'keystore').slice(2),
});

/** MetaMask's standard path. Account 0 is the one that the keystore names. */
export const accountPath = (index: number): string => `m/44'/60'/0'/0/${index}`;

export const deriveAccount = (mnemonic: string, index = 0): HDNodeWallet => HDNodeWallet.fromPhrase(mnemonic, undefined, accountPath(index));

/** Lower case, single spaces. Throws on a phrase that is not valid BIP-39. */
export const normaliseMnemonic = (phrase: string): string => {
  const m = phrase.trim().toLowerCase().split(/\s+/).join(' ');
  if (!Mnemonic.isValidMnemonic(m)) throw new Error('That is not a valid recovery phrase.');
  return m;
};
