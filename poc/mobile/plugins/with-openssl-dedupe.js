const { withGradleProperties, withProjectBuildGradle } = require('@expo/config-plugins');

/**
 * Reconciles the two OpenSSL builds that end up in this app.
 *
 * `expo-sqlite` compiled with `useSQLCipher` links SQLCipher against OpenSSL
 * (`-DSQLCIPHER_CRYPTO_OPENSSL`), and `react-native-quick-crypto` links its own.
 * Both take `io.github.ronickg:openssl` as a prefab, at different versions, and
 * both hand AGP a `lib/<abi>/libcrypto.so` — which fails `mergeDebugNativeLibs`
 * with "2 files found with path 'lib/arm64-v8a/libcrypto.so'".
 *
 * Two changes, and both are needed:
 *
 * 1. Force one version for every subproject. Without this the file that
 *    `pickFirst` keeps is whichever module AGP happened to visit first, and if
 *    that is the older OpenSSL then quick-crypto is left calling symbols its
 *    headers promised and the packaged library does not have. Forcing the newer
 *    one is safe in the other direction: OpenSSL keeps ABI compatibility across
 *    3.x, so SQLCipher built against 3.3.2 headers runs on 3.6.2.
 *
 * 2. Then pick one of the two identical copies, via the `gradle.properties`
 *    hook the generated `app/build.gradle` already reads.
 *
 * Both edits live in `android/`, which prebuild regenerates, which is why this
 * is a config plugin and not a patch.
 */

const OPENSSL = 'io.github.ronickg:openssl:3.6.2-1';

const PICK_FIRSTS = ['lib/**/libcrypto.so', 'lib/**/libssl.so'].join(',');

const FORCE_BLOCK = `allprojects {
  configurations.all {
    resolutionStrategy {
      // See plugins/with-openssl-dedupe.js
      force '${OPENSSL}'
    }
  }
}

`;

const withForcedOpenSsl = (config) =>
  withProjectBuildGradle(config, (cfg) => {
    if (cfg.modResults.language !== 'groovy') {
      throw new Error('with-openssl-dedupe: expected a Groovy android/build.gradle.');
    }
    if (cfg.modResults.contents.includes(OPENSSL)) return cfg;
    cfg.modResults.contents = `${cfg.modResults.contents.trimEnd()}\n\n${FORCE_BLOCK}`;
    return cfg;
  });

const withPickFirst = (config) =>
  withGradleProperties(config, (cfg) => {
    const key = 'android.packagingOptions.pickFirsts';
    const existing = cfg.modResults.find((item) => item.type === 'property' && item.key === key);
    if (existing) {
      // Additive, so a value someone else set keeps working.
      const values = new Set(`${existing.value},${PICK_FIRSTS}`.split(',').filter(Boolean));
      existing.value = [...values].join(',');
      return cfg;
    }
    cfg.modResults.push({ type: 'property', key, value: PICK_FIRSTS });
    return cfg;
  });

module.exports = (config) => withPickFirst(withForcedOpenSsl(config));
