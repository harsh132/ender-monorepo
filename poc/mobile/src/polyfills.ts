/**
 * Globals and native crypto for Hermes. Imported first, in index.ts. From Ender's
 * `src/polyfills.ts`, `native-scrypt.native.ts` and `native-hashes.native.ts`.
 */

/**
 * A secure `crypto.getRandomValues`, which React Native does not have. ethers takes the phrase's
 * entropy and the keystore's salt from it; without it ethers throws. Never move it below the
 * ethers import.
 */
import 'react-native-get-random-values';

/** WalletConnect's libraries use Node's `Buffer`, which React Native does not have (Ender's `shims/node-buffer.ts`). */
import { Buffer } from 'buffer';

if (typeof (globalThis as { Buffer?: unknown }).Buffer === 'undefined') (globalThis as { Buffer?: unknown }).Buffer = Buffer;

import { computeHmac, pbkdf2, scrypt, scryptSync, sha256, sha512 } from 'ethers';
import {
  createHash,
  createHmac,
  pbkdf2Sync,
  scrypt as nativeScrypt,
  scryptSync as nativeScryptSync,
} from 'react-native-quick-crypto';

/**
 * Native scrypt for the vault. ethers' pure-JS scrypt takes about 51 s at N = 2^17 in Hermes (no
 * JIT). The cost is the protection, so it is not lowered; the work is done natively instead. The
 * parameters do not change, so a keystore stays byte-compatible across platforms.
 *
 * N = 2^17 with r = 8 needs 128 MB, and OpenSSL refuses more than 32 MB unless told.
 */
const MAXMEM = 512 * 1024 * 1024;

scrypt.register(
  (passwd, salt, N, r, p, dkLen, progress) =>
    new Promise((resolve, reject) => {
      // Native scrypt reports no progress. The callback still fires at both ends.
      progress?.(0);
      nativeScrypt(passwd, salt, dkLen, { N, r, p, maxmem: MAXMEM }, (err, key) => {
        if (err || !key) return reject(err ?? new Error('Native scrypt returned no key.'));
        progress?.(1);
        resolve(new Uint8Array(key));
      });
    }),
);
scryptSync.register((passwd, salt, N, r, p, dkLen) => new Uint8Array(nativeScryptSync(passwd, salt, dkLen, { N, r, p, maxmem: MAXMEM })));

/**
 * Native hashes. BIP-39's phrase-to-seed is 2,048 rounds of HMAC-SHA512 (every
 * `HDNodeWallet.fromPhrase`), and BIP-32 runs an HMAC for each path level. Pure functions, so a key
 * derived here is bit-identical to one derived anywhere else.
 */
pbkdf2.register((password, salt, iterations, keylen, algo) => new Uint8Array(pbkdf2Sync(password, salt, iterations, keylen, algo)));
computeHmac.register((algorithm, key, data) => new Uint8Array(createHmac(algorithm, key).update(data).digest()));
sha256.register((data) => new Uint8Array(createHash('sha256').update(data).digest()));
sha512.register((data) => new Uint8Array(createHash('sha512').update(data).digest()));
