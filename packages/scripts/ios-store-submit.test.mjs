import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

const root = resolve(import.meta.dirname, '../..');
const workflow = parse(readFileSync(join(root, '.github/workflows/ios-store-submit.yml'), 'utf8'));
const job = workflow.jobs.submit;
const [credentials, , , verify, prepareKey, upload, resume, review, report, cleanup] = job.steps;
const version = '0.2.31';
const buildNumber = '124';
const expoId = '79f120fd-1dab-4b2b-86c4-305f8d94ee6e';
const deliveryId = '3fca7f29-7f56-47f0-8cf9-6a7fe3a782be';

function shell(step, env) {
  const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', step.run], { cwd: root, encoding: 'utf8', env, timeout: 10_000 });
  if (result.error) throw result.error;
  return result;
}

test('Reproduction S1: iOS submission is manual and validates credentials first', () => {
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.equal(workflow.on.workflow_dispatch.inputs.submit_for_review.default, true);
  assert.match(job.if, /github\.ref == 'refs\/heads\/main'/);
  assert.equal(verify.id, 'ipa');
  assert.equal(workflow.on.workflow_dispatch.inputs.delivery_id.required, false);
  assert.equal(upload.if, "inputs.delivery_id == ''");
  assert.equal(resume.if, "inputs.delivery_id != ''");
  assert.equal(resume.env.DELIVERY_ID, '${{ inputs.delivery_id }}');
  assert.equal(review.if, 'inputs.submit_for_review');
  assert.equal(cleanup.if, 'always()');
  const env = {
    PATH: process.env.PATH, EXPO_TOKEN: 'expo-fixture',
    EXPO_ASC_KEY_ID: 'FIXTURE', EXPO_ASC_ISSUER_ID: 'issuer', EXPO_ASC_API_KEY_P8: 'encoded',
  };
  for (const name of ['EXPO_ASC_KEY_ID', 'EXPO_ASC_ISSUER_ID', 'EXPO_ASC_API_KEY_P8']) {
    const result = shell(credentials, { ...env, [name]: '' });
    assert.equal(result.status, 1);
    assert.equal(result.stderr, `${name} is required for iOS store submission\n`);
  }
  const missingExpo = shell(credentials, { ...env, EXPO_TOKEN: '' });
  assert.equal(missingExpo.status, 1);
  assert.equal(missingExpo.stderr, 'EXPO_TOKEN is required to verify the Expo build\n');
});

function setup(t, scenario) {
  const dir = mkdtempSync(join(tmpdir(), 'beeline-ios-submit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mobile = join(dir, 'apps/mobile');
  const listing = join(mobile, 'store/listing/en-US');
  mkdirSync(listing, { recursive: true });
  writeFileSync(join(mobile, 'native-fingerprint.json'), '{"ios":{"runtimeVersion":"42"}}');
  writeFileSync(join(listing, 'release-notes.txt'), 'Notes from the source commit.\n');
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '--quiet');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'Published release');
  git('tag', 'v0.3.3-rc.1');
  const sha = git('rev-parse', 'HEAD');

  const ipa = join(dir, 'fixture.ipa');
  const mirrorIpa = scenario.differentIpa ? join(dir, 'different.ipa') : ipa;
  execFileSync('python3', ['-c', `
import plistlib, sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w') as ipa:
    ipa.writestr('Payload/Beeline.app/Info.plist', plistlib.dumps({
        'CFBundleIdentifier': 'app.usebeeline.mobile',
        'CFBundleShortVersionString': sys.argv[2],
        'CFBundleVersion': sys.argv[3],
        'NSPhotoLibraryUsageDescription': 'Choose a photo',
    }))
    ipa.writestr('Payload/Beeline.app/Expo.plist', plistlib.dumps({'EXUpdatesRuntimeVersion': sys.argv[4]}))
    ipa.writestr('Payload/Beeline.app/main.jsbundle', 'Approved build')
if sys.argv[5] != sys.argv[1]:
    with zipfile.ZipFile(sys.argv[1]) as trusted, zipfile.ZipFile(sys.argv[5], 'w') as mirror:
        for name in trusted.namelist():
            payload = b'Different release' if name.endswith('main.jsbundle') else trusted.read(name)
            mirror.writestr(name, payload)
`, ipa, scenario.version ?? version, scenario.buildNumber ?? buildNumber, scenario.runtime ?? '42', mirrorIpa]);

  const event = join(dir, 'dispatch.json');
  writeFileSync(event, JSON.stringify({ inputs: {
    ipa_source: scenario.useUrl ? 'https://example.invalid/build.ipa' : expoId,
    expo_build_id: scenario.useUrl && !scenario.noExpoProof ? expoId : undefined,
    release_sha: sha.slice(0, 8), app_version: version, build_number: buildNumber,
    submit_for_review: String(scenario.review !== false), delivery_id: scenario.resume ? deliveryId : undefined,
  } }));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node
const endpoint = process.argv.at(-1);
if (endpoint.endsWith('/tags/v0.3.3-rc.1')) {
  console.log(JSON.stringify({ tag_name: 'v0.3.3-rc.1', draft: false, assets: [{ name: 'release.json', id: 42 }] }));
} else if (endpoint.endsWith('/assets/42')) {
  console.log(JSON.stringify({ version: 'v0.3.3-rc.1', sourceSha: process.env.FIXTURE_SHA }));
} else throw Error('Unexpected GitHub lookup');
`, { mode: 0o755 });
  writeFileSync(join(bin, 'curl'), `#!/usr/bin/env node
const args = process.argv.slice(2);
const files = {
  'https://example.invalid/build.ipa': process.env.FIXTURE_MIRROR_IPA,
  'https://expo.invalid/build.ipa': process.env.FIXTURE_IPA,
};
if (!Object.hasOwn(files, args.at(-1))) throw Error('Unexpected download target');
require('node:fs').copyFileSync(files[args.at(-1)], args[args.indexOf('--output') + 1]);
`, { mode: 0o755 });
  writeFileSync(join(bin, 'xcrun'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const ipa = args[args.indexOf('-f') + 1];
if (!args.includes('--upload-app') || !ipa.endsWith('beeline-v0.3.3-rc.1-' + process.env.FIXTURE_SHA.slice(0, 12) + '.ipa')) {
  throw Error('Unexpected upload');
}
if (!fs.readFileSync(ipa).equals(fs.readFileSync(process.env.FIXTURE_IPA))) throw Error('Upload was not the verified IPA');
if ((fs.statSync(process.env.EXPO_ASC_API_KEY_PATH).mode & 0o777) !== 0o600) throw Error('Key file permissions');
if (process.env.EXPO_ASC_API_KEY_P8) throw Error('Unneeded copy of key passed to uploader');
fs.writeFileSync(process.env.FIXTURE_UPLOADED, ipa);
if (['printed-receipt', 'missing-uuid', 'missing-success'].includes(process.env.FIXTURE_STATE)) {
  // Xcode 16.4 wrote a JSON receipt to stdout and the delivery line outside it in job 149288707231.
  console.error('==========================================');
  const receipt = {
    'tool-version': '8.303.16303',
    'tool-path': '/Applications/Xcode_16.4.app/Contents/SharedFrameworks/ContentDeliveryServices.framework/Versions/A/Frameworks/AppStoreService.framework',
    'os-version': '15.8.3',
    warnings: [{ message: 'SDK version issue.', code: 90725 }],
  };
  if (process.env.FIXTURE_STATE !== 'missing-success') {
    console.error('UPLOAD SUCCEEDED with 1 warning, 0 messages');
    receipt['success-message'] = "No errors uploading '/Users/runner/work/_temp/ios-store-submit/beeline-v0.3.3-rc.5-dd6f0041fecf.ipa'";
  }
  console.log(JSON.stringify(receipt));
  if (process.env.FIXTURE_STATE !== 'missing-uuid') console.error('Delivery UUID: ' + process.env.FIXTURE_DELIVERY);
  console.error('Transferred 39724404 bytes in 0.567 seconds (70.1MB/s)');
  console.error('==========================================');
} else {
  console.log(JSON.stringify({ 'success-message': 'Uploaded', details: { 'delivery-uuid': process.env.FIXTURE_DELIVERY } }));
}
`, { mode: 0o755 });
  const mock = join(dir, 'fetch.mjs');
  writeFileSync(mock, `
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
const clock = Date.now;
let elapsed = 0;
Date.now = () => clock() + elapsed;
const resume = Boolean(process.env.DELIVERY_ID);
const state = process.env.FIXTURE_STATE;
const uploadedDate = new Date(clock() - (resume ? 3_600_000 : 0)).toISOString();
const train = { id: 'train', type: 'preReleaseVersions', attributes: { version: '${version}', platform: 'IOS' } };
const upload = {
  id: process.env.FIXTURE_DELIVERY, attributes: {
    cfBundleShortVersionString: state === 'delivery-version-mismatch' ? '0.2.30' : '${version}',
    cfBundleVersion: state === 'delivery-build-mismatch' ? '123' : '${buildNumber}', platform: 'IOS',
    createdDate: uploadedDate,
    state: { state: state === 'slow' ? 'PROCESSING' : 'COMPLETE' },
  },
  relationships: { build: { data: { type: 'builds', id: 'apple-build' } } },
};
const build = {
  id: 'apple-build',
  attributes: { version: '${buildNumber}', processingState: 'VALID', usesNonExemptEncryption: false,
    uploadedDate },
  relationships: { preReleaseVersion: { data: { id: 'train' } } },
};
globalThis.fetch = async (address, options) => {
  const url = new URL(address);
  if (url.hostname === 'api.expo.dev') {
    assert.equal(options.headers.Authorization, 'Bearer expo-fixture');
    assert.equal(JSON.parse(options.body).variables.id, '${expoId}');
    const metadata = { status: 'FINISHED', platform: 'IOS', distribution: 'STORE',
      gitCommitHash: process.env.FIXTURE_STATE === 'expo-mismatch' ? 'another-commit' : process.env.FIXTURE_SHA,
      appVersion: '${version}', appBuildVersion: '${buildNumber}', app: { id: '58f1e94e-5ce5-475e-9dde-3eaa9e36699c' },
      artifacts: { applicationArchiveUrl: 'https://expo.invalid/build.ipa' },
    };
    return Response.json({ data: { builds: { byId: metadata } } });
  }
  assert.equal(url.hostname, 'api.appstoreconnect.apple.com');
  const path = url.pathname;
  const respond = (data, included) => Response.json({ data, included });
  if (path.endsWith('/buildUploads')) {
    assert.equal(url.searchParams.get('filter[cfBundleVersion]'), '${buildNumber}');
    return respond(resume || state === 'duplicate' ? [upload] : []);
  }
  if (path === '/v1/apps/6803948500') return respond({ attributes: { bundleId: 'app.usebeeline.mobile' } });
  if (path === '/v1/builds') return respond(resume || existsSync(process.env.FIXTURE_UPLOADED) ? [build] : [], [train]);
  if (path === '/v1/builds/apple-build') return respond(build, [train]);
  if (path === '/v1/buildUploads/' + process.env.FIXTURE_DELIVERY) {
    if (resume) assert.equal(url.searchParams.get('include'), 'build');
    if (process.env.FIXTURE_STATE === 'slow') elapsed = 21 * 60_000;
    return respond(upload);
  }
  if (path.endsWith('/betaBuildLocalizations')) return respond([]);
  if (path.endsWith('/appStoreVersions')) return respond(options.method === 'POST' ? { id: 'version' } : []);
  if (path.endsWith('/reviewSubmissions')) {
    if (options.method === 'POST') return respond({ id: 'review' });
    return respond(process.env.FIXTURE_STATE === 'active-review' ? [{ id: 'older', attributes: { state: 'IN_REVIEW' } }] : []);
  }
  if (path === '/v1/appStoreVersions/version/appStoreVersionLocalizations') return respond([{ id: 'english' }]);
  if (path === '/v1/appStoreVersionLocalizations/english') {
    assert.equal(JSON.parse(options.body).data.attributes.whatsNew, 'Notes from the source commit.');
  }
  if (path === '/v1/reviewSubmissions/review') {
    assert.equal(JSON.parse(options.body).data.attributes.submitted, true);
    return respond({ attributes: { state: 'WAITING_FOR_REVIEW' } });
  }
  return respond({});
};
`);
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`, NODE_OPTIONS: `--import "${mock}"`,
    GIT_DIR: join(dir, '.git'), GIT_WORK_TREE: dir,
    GITHUB_REPOSITORY: 'lunchboxfortwo/beeline', GITHUB_EVENT_PATH: event,
    GITHUB_ENV: join(dir, 'env'), GITHUB_STEP_SUMMARY: join(dir, 'summary'),
    RUNNER_TEMP: dir, EXPO_TOKEN: 'expo-fixture',
    EXPO_ASC_KEY_ID: 'FIXTURE', EXPO_ASC_ISSUER_ID: 'issuer',
    EXPO_ASC_API_KEY_P8: Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' })).toString('base64'),
    FIXTURE_UPLOADED: join(dir, 'uploaded'), FIXTURE_IPA: ipa, FIXTURE_MIRROR_IPA: mirrorIpa,
    FIXTURE_SHA: sha, FIXTURE_STATE: scenario.state ?? '',
    FIXTURE_DELIVERY: deliveryId, DELIVERY_ID: scenario.resume ? deliveryId : '',
  };
}

for (const [name, scenario] of [
  ['Expo build reaches TestFlight and App Review', { result: 'WAITING_FOR_REVIEW' }],
  ['Reproduction ios-uuid-1: Xcode 16.4 prints the delivery UUID outside the JSON receipt', { state: 'printed-receipt', result: 'WAITING_FOR_REVIEW' }],
  ['a receipt without a UUID cannot reach App Review', { state: 'missing-uuid', uploadError: /altool did not provide a delivery UUID/, uploaded: true }],
  ['a delivery line without a success marker cannot reach App Review', { state: 'missing-success', uploadError: /altool did not provide a delivery UUID/, uploaded: true }],
  ['direct IPA URL reaches TestFlight only', { useUrl: true, review: false, result: 'Skipped by request' }],
  ['direct IPA with identical metadata but different bytes blocks upload', { useUrl: true, differentIpa: true, invalidIpa: /does not match the verified Expo build/ }],
  ['direct IPA without an Expo build ID blocks upload', { useUrl: true, noExpoProof: true, invalidIpa: /expo_build_id is required/ }],
  ['wrong Expo source commit blocks upload', { state: 'expo-mismatch', invalidIpa: /does not match the requested iOS store release/ }],
  ['wrong IPA version blocks upload', { useUrl: true, version: '0.2.30', invalidIpa: /IPA version '0.2.30' does not match 0.2.31/ }],
  ['wrong IPA build number blocks upload', { buildNumber: '123', invalidIpa: /IPA build number 123 does not match 124/ }],
  ['wrong IPA runtime blocks upload', { runtime: '41', invalidIpa: /IPA runtime '41' does not match the release's iOS pin 42/ }],
  ['accepted delivery blocks a duplicate upload', { state: 'duplicate', uploadError: /already uploaded: Apple delivery .* is COMPLETE/ }],
  ['an accepted delivery resumes to App Review without an upload', { resume: true, result: 'WAITING_FOR_REVIEW' }],
  ['resume rejects a delivery for a different iOS version', { resume: true, state: 'delivery-version-mismatch', uploadError: /does not match the IPA identity/ }],
  ['resume rejects a delivery for a different build number', { resume: true, state: 'delivery-build-mismatch', uploadError: /does not match the IPA identity/ }],
  ['slow processing stops before App Review and reports the Apple state', { state: 'slow', uploadError: /within 20 minutes .*delivery PROCESSING/, uploaded: true }],
  ['a resumed delivery still processing reports the Apple state without an upload', { resume: true, state: 'slow', uploadError: /within 20 minutes .*delivery PROCESSING/ }],
  ['another active review leaves this submission unconfirmed', { state: 'active-review', result: 'existing-review-active', reportFailure: true }],
]) {
  test(`Reproduction S1: ${name}`, t => {
    const env = setup(t, scenario);
    try {
      assert.equal(shell(credentials, env).status, 0);
      const verified = shell(verify, env);
      if (scenario.invalidIpa) {
        assert.equal(verified.status, 1);
        assert.match(verified.stderr, scenario.invalidIpa);
        assert.equal(existsSync(env.FIXTURE_UPLOADED), false);
        assert.equal(existsSync(env.GITHUB_ENV), false);
        assert.equal(existsSync(join(env.RUNNER_TEMP, 'ios-store-submit', 'ios-build.json')), false);
        return;
      }
      assert.equal(verified.status, 0, verified.stderr);
      const key = shell(prepareKey, env);
      assert.equal(key.status, 0, key.stderr);
      const keyPath = readFileSync(env.GITHUB_ENV, 'utf8').trim().split('=')[1];
      const appleEnv = { ...env, EXPO_ASC_API_KEY_PATH: keyPath, EXPO_ASC_API_KEY_P8: '' };
      const submitted = shell(scenario.resume ? resume : upload, appleEnv);
      if (scenario.uploadError) {
        assert.equal(submitted.status, 1);
        assert.match(submitted.stderr, scenario.uploadError);
        assert.equal(existsSync(env.FIXTURE_UPLOADED), Boolean(scenario.uploaded));
        if (scenario.state === 'slow' || scenario.resume) {
          const summary = shell(report, env);
          assert.equal(summary.status, 0, summary.stderr);
          assert.match(summary.stdout, scenario.state === 'slow' ? /TestFlight: delivery PROCESSING/ : /TestFlight: Processing not confirmed/);
          assert.match(summary.stdout, /App Review: Submission not confirmed/);
        }
        return;
      }
      assert.equal(submitted.status, 0, submitted.stderr);
      assert.equal(existsSync(env.FIXTURE_UPLOADED), !scenario.resume);
      if (scenario.review !== false) {
        const reviewed = shell(review, appleEnv);
        assert.equal(reviewed.status, 0, reviewed.stderr);
      }
      const summary = shell(report, env);
      assert.equal(summary.status, scenario.reportFailure ? 1 : 0, summary.stderr);
      assert.match(summary.stdout, /TestFlight: VALID \(build apple-build\)/);
      assert.ok(readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8').includes(`App Review: ${scenario.result}`));
    } finally {
      assert.equal(shell(cleanup, env).status, 0);
      assert.equal(existsSync(join(env.RUNNER_TEMP, 'ios-store-submit')), false);
    }
  });
}
