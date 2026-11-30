import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { NATIVE_FINGERPRINT_PATH, numericRuntimeVersion, readShippedRuntimes } from './shipped-native-runtimes.mjs';

export function storeBuildNotice(before, after, shipped = {}) {
  let pinRestore = false;
  const changes = ['android', 'ios'].flatMap(platform => {
    const oldPin = before[platform]?.runtimeVersion;
    const newPin = after[platform]?.runtimeVersion;
    const oldNumber = numericRuntimeVersion(oldPin);
    const newNumber = numericRuntimeVersion(newPin);
    const floor = numericRuntimeVersion(shipped[platform]?.runtimeVersion);
    if (oldPin === newPin) {
      const nativeChanged = before.fingerprints?.[platform] !== after.fingerprints?.[platform];
      return nativeChanged && floor !== null && newNumber > floor ? [`${platform}: runtime ${newPin} is still awaiting a store build`] : [];
    }
    if (oldNumber !== null && newNumber !== null && newNumber < oldNumber && (floor === null || newNumber <= floor)) {
      pinRestore = true;
    }
    return [`${platform}: ${oldPin ?? 'unset'} → ${newPin ?? 'unset'}`];
  });
  if (!changes.length) return '';
  const approval = pinRestore ? ' A restore to an already shipped runtime requires explicit pin-restore approval.' : '';
  return `Store build required (${changes.join('; ')}). Release with the changed platform's native build and an explicit store track.${approval}`;
}

export function checkStoreBuild(base, head = 'HEAD', shipped) {
  const read = ref => JSON.parse(execFileSync('git', ['show', `${ref}:${NATIVE_FINGERPRINT_PATH}`], { encoding: 'utf8' }));
  return storeBuildNotice(read(base), read(head), shipped);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [base, ...options] = process.argv.slice(2);
  const head = options[0] && !options[0].startsWith('--') ? options.shift() : undefined;
  const [flag, recordPath, ...extra] = options;
  if (!base || (flag && flag !== '--shipped') || recordPath?.startsWith('--') || extra.length) {
    throw new Error('Usage: node packages/scripts/pr-store-build.mjs <base> [head] [--shipped [release.json]]');
  }
  const shipped = flag ? await readShippedRuntimes({ recordPath }) : undefined;
  const notice = checkStoreBuild(base, head, shipped);
  if (notice) {
    console.log(`::warning title=Store build required::${notice}`);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Store build required\n\n${notice}\n`);
  }
}
