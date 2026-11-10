import { Mnemonic, keccak256, toUtf8Bytes } from 'ethers';

const derive = (label: string, mnemonic: string): string => keccak256(toUtf8Bytes(`${label}:${mnemonic}`)).slice(2);

/** Ender's wallet database key (`src/lib/db/key.ts` in ender-wallet): an existing database still opens. */
export const walletDbKey = (mnemonic: string): string => derive('wallet-db-sqlcipher-v1', mnemonic);

/** Encrypts the RAILGUN wallet in the engine host's own store. */
export const engineKey = (mnemonic: string): string => derive('ender-engine-v1', mnemonic);

/** Keys the encrypted SQLite that holds the engine's store (`packages/engine/src/sql-store.ts`). */
export const engineStoreKey = (mnemonic: string): string => derive('ender-engine-store-v1', mnemonic);

/** Lower case, single spaces. Throws on a phrase that is not valid BIP-39. */
export const normaliseMnemonic = (phrase: string): string => {
  const m = phrase.trim().toLowerCase().split(/\s+/).join(' ');
  if (!Mnemonic.isValidMnemonic(m)) throw new Error('That is not a valid recovery phrase.');
  return m;
};
