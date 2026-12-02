// Native-change detector for the NATIVE FINGERPRINT gate
// (`scripts/native-fingerprint.mjs`). `app.config.js` pins the runtime version
// by hand; this file decides which changes count as a native change, so the
// gate can tell an author that the pin has to move and a new binary has to
// ship. It is NOT bound to `runtimeVersion` as a policy — a computed runtime
// orphans every already-installed binary the moment the stamp moves.
//
// @expo/fingerprint reads this file automatically, so `npx expo-updates
// runtimeversion:resolve` and `npx @expo/fingerprint` agree with the gate.
//
// The stamp must be the SAME for every artifact built from one commit: the
// store AAB/IPA (`production`), the sideload APK (`production-apk`), the OTA
// canary vehicle (`beta-apk`, built with EXPO_UPDATES_CHANNEL=beta), and the
// `eas update` export run by the release governor. Anything that differs
// between those runs without changing native code is removed here.
//
// Verify: cd apps/mobile && npm run fingerprint:check
// The recorded hashes must survive `rm -rf node_modules && npm ci`.

// File hooks receive 1 KB chunks. Buffer each EAS source independently so the
// submit section can be removed without ignoring build profiles or env inputs.
const easChunks = new WeakMap();

/** @type {import('@expo/fingerprint').Config} */
/** @public Expo fingerprint loads this configuration by filename. */
module.exports = {
  // JavaScript-only patches do not change native compatibility. Keep native patches counted.
  ignorePaths: [
    // Router path parsing and its Node test contain no native source or configuration.
    'patches/expo-router+55.0.17.patch',
    'patches/expo-router.test.cjs',
    // FlashList's keyboard follow boundary changes only JS and TypeScript declarations.
    'patches/@shopify+flash-list+2.3.2.patch',
    'patches/@expo+vector-icons+15.1.1.patch',
    'patches/react-native-unistyles+3.1.1.patch',
    // Autolinking hashes the installed package too. These are the exact web-only
    // files covered by unistyles-batching.test.ts; native inputs remain counted.
    'node_modules/react-native-unistyles/src/web/css/state.ts',
    'node_modules/react-native-unistyles/lib/module/web/css/state.js',
    'node_modules/react-native-unistyles/lib/commonjs/web/css/state.js',
  ],
  sourceSkips: [
    // The whole `scripts` section is JS/CI tooling. The library hashes it by
    // default only because `expo prebuild` rewrites the android/ios entries,
    // and its narrower default skip (`PackageJsonAndroidAndIosScriptsIfNotContainRun`)
    // does not apply here: this app's `android`/`ios` scripts are `expo
    // run:*`, so every unrelated npm-script edit would otherwise read as a
    // native change and train authors to bump the pin for nothing.
    'PackageJsonScriptsAll',
    // apps/mobile/package.json `version` follows the release; EAS owns
    // versionCode/buildNumber remotely. Neither changes native compatibility.
    'ExpoConfigVersions',
    // The hand-pinned `runtimeVersion` is the ANSWER to a native change, not an
    // input to it. Skipping it keeps "the fingerprint moved" meaning exactly
    // "native code changed", so bumping the pin settles the gate instead of
    // moving the very number the gate compares.
    'ExpoConfigRuntimeVersionIfString',
    // `extra` is JS-only data (release version/SHA, commit metadata, service
    // URLs from EXPO_PUBLIC_*): it changes on every commit and never touches
    // native code, so it must not fork the stamp.
    'ExpoConfigExtraSection',
  ],
  fileHookTransform(source, chunk, _isEndOfFile, _encoding) {
    if (source.type === 'file' && source.filePath === 'eas.json') {
      const chunks = easChunks.get(source) ?? [];
      if (!_isEndOfFile) {
        chunks.push(Buffer.from(chunk));
        easChunks.set(source, chunks);
        return null;
      }
      easChunks.delete(source);
      const eas = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      // Store destination/status/review settings apply after the binary exists.
      // Build profiles still count because they can change native compilation.
      delete eas.submit;
      return JSON.stringify(eas);
    }
    if (source.type !== 'contents' || source.id !== 'expoConfig' || typeof chunk !== 'string') {
      return chunk;
    }
    const config = JSON.parse(chunk);
    // The update channel is the delivery vehicle, not the compatibility
    // boundary: `beta-apk` bakes `beta`, every other artifact bakes
    // `production`, and both must accept the same update group.
    if (config.updates && typeof config.updates === 'object') {
      delete config.updates.requestHeaders;
    }
    // Local development (NODE_ENV unset) relaxes ATS; no store binary or OTA
    // is ever produced that way, so the stamp reads the production shape.
    const ats = config.ios?.infoPlist?.NSAppTransportSecurity;
    if (ats && typeof ats === 'object') {
      delete ats.NSAllowsArbitraryLoads;
    }
    return JSON.stringify(config);
  },
};
