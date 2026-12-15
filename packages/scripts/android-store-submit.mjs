import { execFileSync } from 'node:child_process';
import { openSync, closeSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { downloadStoreArchive, resolveStoreReleaseSha, verifiedExpoArchiveUrl } from './store-build-runtime.mjs';

export async function verifiedExpoAabUrl({ buildId, sha, appVersion, versionCode }, token, fetchImpl = fetch) {
  return verifiedExpoArchiveUrl({ buildId, platform: 'ANDROID', sha, appVersion, buildNumber: versionCode }, token, fetchImpl);
}

async function verifyAab(directory) {
  const { EXPO_BUILD_ID: buildId, RELEASE_SHA: releaseSha, APP_VERSION: appVersion,
    VERSION_CODE: versionCode, EXPO_TOKEN: token } = process.env;
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(buildId ?? '') ||
      !/^[0-9a-f]{7,40}$/.test(releaseSha ?? '') || !/^\d+\.\d+\.\d+$/.test(appVersion ?? '') ||
      !/^[1-9]\d*$/.test(versionCode ?? '')) {
    throw new Error('Provide an Expo build ID, a release commit SHA, an Android display version and a version code');
  }
  const sha = resolveStoreReleaseSha(releaseSha);
  const url = await verifiedExpoAabUrl({ buildId, sha, appVersion, versionCode }, token);
  const aab = join(directory, 'beeline.aab');
  downloadStoreArchive(url, aab, 'AAB');
  const manifest = field => execFileSync('java', ['-jar', join(directory, 'bundletool.jar'),
    'dump', 'manifest', `--bundle=${aab}`, `--xpath=/manifest/@${field}`], { encoding: 'utf8' }).trim();
  if (manifest('package') !== 'app.usebeeline' || manifest('android:versionCode') !== versionCode ||
      manifest('android:versionName') !== appVersion) {
    throw new Error('AAB manifest does not match the requested Beeline Android version');
  }

  const mapping = join(directory, 'mapping.txt');
  const output = openSync(mapping, 'w', 0o600);
  try {
    execFileSync('unzip', ['-p', aab, 'BUNDLE-METADATA/com.android.tools.build.obfuscation/proguard.map'],
      { stdio: ['ignore', output, 'inherit'] });
  } finally {
    closeSync(output);
  }
  if (statSync(mapping).size === 0) throw new Error('The AAB has no R8 mapping');
  console.log(`Verified Expo build ${buildId} for app.usebeeline ${appVersion} (${versionCode}) at ${sha}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await verifyAab(process.argv[2]).catch(error => {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  });
}
