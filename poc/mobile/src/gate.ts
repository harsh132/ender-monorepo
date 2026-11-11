import * as SecureStore from 'expo-secure-store';
import type { PasswordGate } from '@ender/sdk';

/**
 * Quick unlock on mobile: the vault password in a Keystore (Android) or Keychain (iOS) item that
 * opens only after a strong biometric check. A new fingerprint or face voids the item: a read then
 * gives null, and the vault turns quick unlock off.
 */
const KEY = 'wallet.quick-unlock.password.v1';
const OPTIONS: SecureStore.SecureStoreOptions = {
  requireAuthentication: true,
  keychainService: 'money.ender.quick-unlock',
  authenticationPrompt: 'Unlock Ender',
};

/**
 * The user closed the prompt, or it cannot show now: the copy is not broken. Matched on the
 * message, because expo-secure-store gives no code (Ender does the same). Anything else counts as a
 * broken copy, which costs one password entry; the other default would leave a quick path that
 * fails at every tap.
 */
const NOT_NOW = /cancel|lockout|too many attempts|timeout|in progress|foreground/i;

export const gate: PasswordGate = {
  // On Android this write asks for the fingerprint: the item's key needs it to encrypt.
  // ponytail: an iOS Keychain write does not ask; an iOS host must call LocalAuthentication.authenticateAsync first.
  set: async (password) => {
    try {
      await SecureStore.setItemAsync(KEY, password, OPTIONS);
    } catch (e) {
      if (NOT_NOW.test(e instanceof Error ? e.message : String(e))) return false;
      throw e;
    }
    return true;
  },
  get: async () => {
    let value: string | null;
    try {
      value = await SecureStore.getItemAsync(KEY, OPTIONS);
    } catch (e) {
      if (NOT_NOW.test(e instanceof Error ? e.message : String(e))) return null;
      throw e;
    }
    if (value === null) throw new Error('The quick unlock copy is gone.');
    return value;
  },
  delete: () => SecureStore.deleteItemAsync(KEY, { keychainService: OPTIONS.keychainService }),
};

/** True when the device has strong biometrics set up. */
export const canQuickUnlock = SecureStore.canUseBiometricAuthentication();
