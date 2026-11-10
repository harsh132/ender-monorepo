import * as SecureStore from 'expo-secure-store';
import type { SecretStore } from '@ender/sdk';

/** The vault's store on mobile: the Keychain on iOS, the Keystore on Android. */
export const secrets: SecretStore = {
  get: (key) => SecureStore.getItemAsync(key),
  set: (key, value) => SecureStore.setItemAsync(key, value),
  delete: (key) => SecureStore.deleteItemAsync(key),
};
