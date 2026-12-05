#!/usr/bin/env node
// The NATIVE FINGERPRINT gate.
//
// `app.config.js` pins `runtimeVersion` by hand, because an installed binary
// carries the stamp it was BUILT with: a stamp that recomputes itself per
// commit orphans every app already on a phone (v0.0.42 shipped that way and no
// installed app could see the update). The safety a computed stamp did give —
// "an OTA can never reach a binary built from different native code" — is kept
// here instead, at review time, where a human can bump the pin and ship a
// build.
//
// `native-fingerprint.json` records the Expo native fingerprint of each
// platform alongside the runtime version it belongs to. This script recomputes
// both fingerprints and fails when the committed record no longer describes
// the tree.
//
//   npm run fingerprint:check                 # offline tree check
//   npm run fingerprint:check -- --shipped    # also enforce store pins in CI
//   npm run fingerprint:write                 # record native changes
//
// CI and writes read the published release record. Once a pin ships, native
// changes need the next pin. Further changes can share that pin until it ships.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { numericRuntimeVersion, readShippedRuntimes } from '../../../packages/scripts/shipped-native-runtimes.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROJECT_DIR = resolve(scriptDir, '..');
export const BASELINE_FILENAME = 'native-fingerprint.json';
export const PLATFORMS = ['android', 'ios'];

function parseArgs(argv) {
  const options = { write: false, shipped: false, projectDir: DEFAULT_PROJECT_DIR, baseline: null };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--write') {
      options.write = true;
      continue;
    }
    if (token === '--shipped') {
      const value = argv[index + 1];
      options.shipped = true;
      if (value && !value.startsWith('--')) {
        options.shipped = resolve(value);
        index += 1;
      }
      continue;
    }
    if (token === '--project-dir' || token === '--baseline') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) {
        throw new Error(`Missing value for ${token}`);
      }
      options[token === '--project-dir' ? 'projectDir' : 'baseline'] = resolve(value);
      index += 1;
      continue;
    }
    throw new Error(`Unexpected argument: ${token}`);
  }
  return options;
}

export function baselinePath(projectDir) {
  return join(projectDir, BASELINE_FILENAME);
}

// The pin lives in the real Expo config, not in a regex over the source, so the
// gate reads exactly what EAS Build and `eas update` read.
export function readPinnedRuntimeVersion(projectDir) {
  const require = createRequire(join(projectDir, 'package.json'));
  const { getConfig } = require('@expo/config');
  const { exp } = getConfig(projectDir, {
    skipSDKVersionRequirement: true,
    isPublicConfig: false,
  });
  return runtimeVersionsFromConfig(exp);
}

// Old release records used one global pin; Expo platform overrides win.
export function runtimeVersionsFromConfig(config) {
  return Object.fromEntries(
    PLATFORMS.map((platform) => {
      const pin = config?.[platform]?.runtimeVersion ?? config?.runtimeVersion;
      if (typeof pin !== 'string' || !pin.trim()) {
        throw new Error(`${platform}.runtimeVersion must be a nonempty literal string`);
      }
      return [platform, pin];
    }),
  );
}

export async function computeNativeFingerprints(projectDir) {
  const require = createRequire(join(projectDir, 'package.json'));
  const { createFingerprintAsync } = require('@expo/fingerprint');
  const computed = {};
  for (const platform of PLATFORMS) {
    // `withoutIosPushCapabilities` only changed iOS native output. Normalize it
    // out of Android's inputs so removing that plugin to enable APNs does not
    // falsely require a new Android runtime and binary. `withAndroidPushRouting`
    // is the inverse: it only writes Android manifest/Kotlin output, so it must
    // not force an unrelated iOS runtime bump.
    // `expo-navigation-bar` is an Android-only package whose plugin only writes
    // Android styles, so it is left out of iOS's inputs for the same reason.
    const config = require(join(projectDir, 'fingerprint.config.js'));
    const ignoredPlugin =
      platform === 'android' ? 'withoutIosPushCapabilities' : 'withAndroidPushRouting';
    const ignoredPlugins =
      platform === 'android' ? [ignoredPlugin] : [ignoredPlugin, 'expo-navigation-bar', 'withAndroidBuildTooling'];
    const platformSpecific = {
      ignorePaths: [
        ...(config.ignorePaths ?? []),
        `plugins/${ignoredPlugin}.js`,
        ...(platform === 'ios' ? [
          'node_modules/expo-navigation-bar/**',
          'plugins/withAndroidBuildTooling.js',
          'plugins/android-release.pro',
          'patches/expo-updates+55.0.26.patch',
          'patches/expo-notifications+55.0.25+001+android-direct-launch.patch',
          'patches/expo-notifications+55.0.25+002+android-shade-reply.patch',
          'modules/android-shade-reply/**',
        ] : []),
      ],
      // Rules loaded with fs.readFile are not discovered as JS imports.
      extraSources: platform === 'android' ? [{ type: 'file', filePath: 'plugins/android-release.pro', reasons: ['Android release shrinker rules'] }] : [],
      fileHookTransform(source, chunk, ...rest) {
        // A streaming hook intentionally returns null while buffering a file.
        // Preserve that signal rather than hashing the original chunk as well.
        const transformed = config.fileHookTransform
          ? config.fileHookTransform(source, chunk, ...rest)
          : chunk;
        if (
          source.type !== 'contents' ||
          source.id !== 'expoConfig' ||
          typeof transformed !== 'string'
        )
          return transformed;
        const value = JSON.parse(transformed);
        // Platform permission/service changes must not require rebuilding the
        // other platform. Expo otherwise hashes both platform config blocks.
        delete value[platform === 'ios' ? 'android' : 'ios'];
        if (platform === 'ios') {
          delete value.androidNavigationBar;
          delete value.extra?.['expo-navigation-bar'];
        }
        value.plugins = value.plugins?.filter(
          (plugin) => !ignoredPlugins.includes(Array.isArray(plugin) ? plugin[0] : plugin),
        );
        return JSON.stringify(value);
      },
    };
    const { hash } = await createFingerprintAsync(projectDir, {
      platforms: [platform],
      ...platformSpecific,
    });
    computed[platform] = hash;
  }
  return computed;
}

export function readBaseline(projectDir, baselineFile = baselinePath(projectDir)) {
  const parsed = JSON.parse(readFileSync(baselineFile, 'utf8'));
  runtimeVersionsFromConfig(parsed);
  for (const platform of PLATFORMS) {
    if (typeof parsed.fingerprints?.[platform] !== 'string' || !parsed.fingerprints[platform]) {
      throw new Error(`${baselineFile} records no ${platform} fingerprint`);
    }
  }
  return parsed;
}

function describeMove(baseline, computed) {
  return PLATFORMS.map(
    (platform) =>
      `  ${platform}: ${baseline.fingerprints[platform]} -> ${computed[platform]}${
        baseline.fingerprints[platform] === computed[platform] ? ' (unchanged)' : ''
      }`,
  ).join('\n');
}

function shippedPinProblem(platform, pin, computed, shipped) {
  const label = `${platform}.runtimeVersion`;
  const released = shipped.runtimeVersion;
  const number = numericRuntimeVersion(pin);
  const next = Number(released) + 1;
  if (number === null || String(number) !== pin) return `${label} must be a numeric runtime pin.`;
  if (number > next) {
    return `${label} is "${pin}", but runtime "${next}" has not shipped to a store yet. Keep ${label} at "${next}".`;
  }
  if (number < Number(released)) {
    return `${label} is "${pin}", below the highest shipped runtime "${released}". Keep "${released}" if native inputs match it, or bump to "${next}".`;
  }
  if (number === next) {
    if (shipped.fingerprint && computed === shipped.fingerprint) {
      return `${label} is "${next}", but its native inputs still match shipped runtime "${released}". Keep ${label} at "${released}".`;
    }
    return null;
  }
  if (shipped.fingerprint && computed === shipped.fingerprint) return null;

  const reason = shipped.fingerprint ? 'Native inputs changed since' : 'Cannot verify native inputs for';
  return `${reason} shipped ${label} "${released}". Bump ${label} in apps/mobile/app.config.js to "${next}".`;
}

export function compareNativeFingerprints({ runtimeVersion, computed, baseline, shipped, write = false }) {
  const pins =
    typeof runtimeVersion === 'string'
      ? Object.fromEntries(PLATFORMS.map((platform) => [platform, runtimeVersion]))
      : runtimeVersion;
  const recordHint = `Run \`npm run fingerprint:write --prefix apps/mobile\` and commit ${BASELINE_FILENAME}.`;
  if (shipped) {
    const problems = PLATFORMS.map(platform => shippedPinProblem(platform, pins[platform], computed[platform], shipped[platform])).filter(Boolean);
    if (problems.length) return { ok: false, message: [...problems, recordHint].join('\n') };
  }
  if (write) return { ok: true };

  const previous = runtimeVersionsFromConfig(baseline);
  const mismatches = PLATFORMS.filter(platform => previous[platform] !== pins[platform]);
  const hashesMatch = PLATFORMS.every(platform => baseline.fingerprints[platform] === computed[platform]);
  if (hashesMatch && !mismatches.length) return { ok: true };

  const pinDetails = mismatches.map(platform =>
    `  ${platform}.runtimeVersion: "${previous[platform]}" in the baseline, "${pins[platform]}" in app.config.js`,
  );
  return {
    ok: false,
    message: ['The committed native fingerprint record does not describe this tree.', ...pinDetails, describeMove(baseline, computed), recordHint].join('\n'),
  };
}

function writeBaseline(baselineFile, runtimeVersion, computed, existing) {
  const record = {
    note: 'Runtime pin plus the Expo native fingerprint it belongs to. Regenerate with `npm run fingerprint:write --prefix apps/mobile`; the NATIVE FINGERPRINT gate compares this to the tree.',
    ...Object.fromEntries(
      PLATFORMS.map((platform) => [platform, { runtimeVersion: runtimeVersion[platform] }]),
    ),
    fingerprints: Object.fromEntries(PLATFORMS.map((platform) => [platform, computed[platform]])),
  };
  if (existing?.note && typeof existing.note === 'string') record.note = existing.note;
  writeFileSync(baselineFile, `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

export async function run(argv, { log = console.log, error = console.error } = {}) {
  const options = parseArgs(argv);
  const baselineFile = options.baseline ?? baselinePath(options.projectDir);
  const runtimeVersion = readPinnedRuntimeVersion(options.projectDir);
  const shipped = options.shipped || options.write ? await readShippedRuntimes({
    cwd: options.projectDir,
    recordPath: typeof options.shipped === 'string' ? options.shipped : undefined,
  }) : undefined;
  const computed = await computeNativeFingerprints(options.projectDir);

  let baseline = null;
  try {
    baseline = readBaseline(options.projectDir, baselineFile);
  } catch (cause) {
    if (!options.write) {
      error(
        `${baselineFile} is missing or unreadable (${cause.message}). Run \`npm run fingerprint:write --prefix apps/mobile\` and commit it.`,
      );
      return 1;
    }
  }

  const verdict = compareNativeFingerprints({ runtimeVersion, computed, baseline, shipped, write: options.write });
  if (!verdict.ok) {
    error(verdict.message);
    return 1;
  }

  if (options.write) {
    const record = writeBaseline(baselineFile, runtimeVersion, computed, baseline);
    log(
      `Recorded runtime ${JSON.stringify(runtimeVersion)}: android ${record.fingerprints.android}, ios ${record.fingerprints.ios}`,
    );
    return 0;
  }

  log(
    `runtime ${JSON.stringify(runtimeVersion)} still describes this tree: android ${computed.android}, ios ${computed.ios}`,
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((cause) => {
      console.error(cause.message);
      process.exit(1);
    });
}
