import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, createReadStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadAsset, RELEASE_RECORD_ASSET } from './release-record.mjs';
import { readEasBuild } from './store-build-runtime.mjs';
import { iosUploadFileName, releaseMarker } from './store-shipped.mjs';

const versionNumber = /^\d+(\.\d+){0,2}$/;
const expoBuildId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function publishedRelease(repository, sha) {
  const tags = git('tag', '--points-at', sha, '--sort=-version:refname', 'v*').trim().split('\n');
  for (const tag of tags.filter(tag => /^v\d+\.\d+\.\d+(?:-rc\.[1-9]\d*)?$/.test(tag))) {
    let release;
    try {
      release = JSON.parse(execFileSync('gh', ['api', `repos/${repository}/releases/tags/${tag}`],
        { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] }));
    } catch (error) {
      if (String(error.stderr).includes('HTTP 404')) continue;
      throw new Error(`Could not read GitHub release ${tag}`);
    }
    if (release.draft || release.tag_name !== tag) continue;
    const bytes = downloadAsset(repository, release, RELEASE_RECORD_ASSET);
    if (!bytes) continue;
    const record = JSON.parse(bytes);
    if (record.version !== tag || record.sourceSha !== sha) {
      throw new Error(`GitHub release ${tag} carries a mismatched release record`);
    }
    return record;
  }
  throw new Error(`No published Beeline release record names ${sha}`);
}

function httpsUrl(source, message) {
  const url = URL.parse(source ?? '');
  if (url?.protocol !== 'https:' || url.username || url.password) {
    throw new Error(message);
  }
  return url.href;
}

async function verifiedExpoIpaUrl(buildId, { sha, appVersion, buildNumber }) {
  const build = await readEasBuild(buildId, process.env.EXPO_TOKEN);
  if (build.status !== 'FINISHED' || build.platform !== 'IOS' || build.distribution !== 'STORE' ||
      build.isForIosSimulator || build.gitCommitHash !== sha ||
      build.appVersion !== appVersion || build.appBuildVersion !== buildNumber) {
    throw new Error(`Expo build ${buildId} does not match the requested iOS store release`);
  }
  return httpsUrl(build.artifacts?.applicationArchiveUrl ?? build.artifacts?.buildUrl,
    `Expo build ${buildId} has no downloadable HTTPS IPA`);
}

function downloadIpa(url, path) {
  try {
    execFileSync('curl', ['--disable', '--fail', '--silent', '--location', '--proto', '=https',
      '--proto-redir', '=https', '--max-time', '300', '--output', path, '--', url], { stdio: 'ignore' });
  } catch {
    throw new Error('Could not download the IPA over HTTPS');
  }
}

async function ipaDigest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function verifyIpa(inputs, directory) {
  const { release_sha: releaseSha, app_version: appVersion, build_number: buildNumber } = inputs;
  if (!/^[0-9a-f]{7,40}$/.test(releaseSha ?? '') || !versionNumber.test(appVersion ?? '') ||
      !versionNumber.test(buildNumber ?? '')) {
    throw new Error('Provide a release commit SHA, an iOS display version and an iOS build number');
  }
  let sha;
  try {
    sha = git('rev-parse', '--verify', `${releaseSha}^{commit}`).trim();
    git('merge-base', '--is-ancestor', sha, 'HEAD');
  } catch {
    throw new Error('The release SHA must name a commit on main');
  }
  const record = publishedRelease(process.env.GITHUB_REPOSITORY, sha);
  const runtime = JSON.parse(git('show', `${sha}:apps/mobile/native-fingerprint.json`)).ios?.runtimeVersion;
  if (typeof runtime !== 'string' || !/^\d+$/.test(runtime)) throw new Error('The release has no valid iOS runtime pin');
  const recordedBuilds = (record.storeRuntime?.builds ?? [])
    .filter(build => build.platform === 'ios' && String(build.buildNumber) === buildNumber);
  if (recordedBuilds.some(build => build.runtimeVersion !== runtime)) {
    throw new Error(`The release record's iOS build ${buildNumber} disagrees with runtime pin ${runtime}`);
  }
  const source = inputs.ipa_source;
  const directUrl = expoBuildId.test(source) ? null : httpsUrl(source,
    'Provide an Expo build ID or a direct HTTPS IPA URL without user credentials');
  const buildId = directUrl ? inputs.expo_build_id : source;
  if (!expoBuildId.test(buildId)) throw new Error('A valid expo_build_id is required with a direct IPA URL');
  const expoUrl = await verifiedExpoIpaUrl(buildId, { sha, appVersion, buildNumber });
  const marker = releaseMarker(record.version, sha);
  const ipaPath = join(directory, iosUploadFileName(marker));
  const inspectedPath = join(directory, 'ipa-inspection.json');
  mkdirSync(directory, { mode: 0o700 });
  downloadIpa(directUrl ?? expoUrl, ipaPath);
  const inspect = fileURLToPath(new URL('./ios-build-evidence.py', import.meta.url));
  execFileSync('python3', [inspect, ipaPath, inspectedPath, '--version', appVersion,
    '--build-number', buildNumber, '--runtime', runtime], { stdio: 'inherit' });
  const evidence = JSON.parse(readFileSync(inspectedPath, 'utf8'));
  if (directUrl) {
    const expoIpaPath = join(directory, 'expo-reference.ipa');
    downloadIpa(expoUrl, expoIpaPath);
    if (await ipaDigest(expoIpaPath) !== evidence.sha256) {
      throw new Error(`The direct IPA does not match the verified Expo build ${buildId}`);
    }
  }
  writeFileSync(join(directory, 'ios-build.json'),
    `${JSON.stringify({ ...evidence, expoBuildId: buildId, releaseMarker: marker, releaseSha: sha })}\n`);
  writeFileSync(join(directory, 'release-notes.txt'), git('show', `${sha}:apps/mobile/store/listing/en-US/release-notes.txt`));
  console.log(`Verified against published release ${record.version} (${sha})`);
}

function report(inputs, directory) {
  const { appVersion, buildNumber, runtimeVersion, appStore } = JSON.parse(readFileSync(join(directory, 'ios-build.json')));
  const testFlight = appStore?.processingState === 'VALID' ? `VALID (build ${appStore.buildId})`
    : appStore?.lastState ? `${appStore.lastState} (${appStore.deliveryId})` : 'Processing not confirmed';
  const reviewRequested = inputs.submit_for_review !== 'false' && inputs.submit_for_review !== false;
  const review = reviewRequested
    ? appStore?.submissionState ?? appStore?.versionState ?? appStore?.submissionOutcome ?? 'Submission not confirmed'
    : 'Skipped by request';
  const lines = [
    `### iOS ${appVersion} (${buildNumber}) · runtime ${runtimeVersion}`,
    `- TestFlight: ${testFlight}`,
    `- App Review: ${review}`,
  ];
  console.log(lines.join('\n'));
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
  if (reviewRequested && appStore?.processingState === 'VALID' && !appStore.submissionState) {
    throw new Error(`App Review did not confirm this build: ${review}`);
  }
}

try {
  const inputs = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')).inputs;
  const directory = join(process.env.RUNNER_TEMP, 'ios-store-submit');
  if (process.argv[2] === 'verify-ipa') await verifyIpa(inputs, directory);
  else if (process.argv[2] === 'report') report(inputs, directory);
  else throw new Error('Usage: ios-store-submit.mjs verify-ipa|report');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
