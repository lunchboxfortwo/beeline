import { execFileSync } from 'node:child_process';
import { openSync, closeSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readEasBuild } from './store-build-runtime.mjs';

export async function verifiedExpoAabUrl({ buildId, sha, appVersion, versionCode }, token, fetchImpl = fetch) {
  const build = await readEasBuild(buildId, token, fetchImpl);
  if (build.status !== 'FINISHED' || build.platform !== 'ANDROID' || build.distribution !== 'STORE' ||
      build.gitCommitHash !== sha || build.appVersion !== appVersion || build.appBuildVersion !== versionCode) {
    throw new Error(`Expo build ${buildId} does not match the requested Android store release`);
  }
  const url = URL.parse(build.artifacts?.applicationArchiveUrl ?? build.artifacts?.buildUrl ?? '');
  if (url?.protocol !== 'https:' || url.username || url.password) {
    throw new Error(`Expo build ${buildId} has no downloadable HTTPS AAB`);
  }
  return url.href;
}

async function verifyAab(directory) {
  const { EXPO_BUILD_ID: buildId, RELEASE_SHA: releaseSha, APP_VERSION: appVersion,
    VERSION_CODE: versionCode, EXPO_TOKEN: token } = process.env;
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(buildId ?? '') ||
      !/^[0-9a-f]{7,40}$/.test(releaseSha ?? '') || !/^\d+\.\d+\.\d+$/.test(appVersion ?? '') ||
      !/^[1-9]\d*$/.test(versionCode ?? '')) {
    throw new Error('Provide an Expo build ID, a release commit SHA, an Android display version and a version code');
  }
  let sha;
  try {
    const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    sha = git('rev-parse', '--verify', `${releaseSha}^{commit}`).trim();
    git('merge-base', '--is-ancestor', sha, 'HEAD');
  } catch {
    throw new Error('The release SHA must name a commit on main');
  }

  const url = await verifiedExpoAabUrl({ buildId, sha, appVersion, versionCode }, token);
  const aab = join(directory, 'beeline.aab');
  try {
    execFileSync('curl', ['--disable', '--fail', '--silent', '--location', '--proto', '=https',
      '--proto-redir', '=https', '--max-time', '300', '--output', aab, '--', url], { stdio: 'ignore' });
  } catch {
    throw new Error('Could not download the AAB over HTTPS');
  }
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
