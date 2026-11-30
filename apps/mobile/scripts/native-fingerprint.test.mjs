import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readPublishedNativeRecord, readShippedRuntimes, shippedRuntimesFromRecord } from '../../../packages/scripts/shipped-native-runtimes.mjs';
import { compareNativeFingerprints } from './native-fingerprint.mjs';

const baseline = (android, androidHash, ios = '41') => ({
  android: { runtimeVersion: android },
  ios: { runtimeVersion: ios },
  fingerprints: { android: androidHash, ios: 'ios-shipped' },
});

test('R1: a recorded open runtime still needs native changes, and redundant bumps fail even with a matching baseline', () => {
  const shipped = shippedRuntimesFromRecord({ components: { 'mobile-native': { sourceSha: 'a'.repeat(40) } } },
    () => baseline('53', 'android-shipped'));
  for (const write of [false, true]) {
    for (const [pin, hash, expected] of [
      ['53', 'android-shipped', null],
      ['52', 'android-shipped', /below the highest shipped runtime "53"/],
      ['53', 'android-new', /Bump android\.runtimeVersion.*to "54"/],
      ['54', 'android-shipped', /native inputs still match shipped runtime "53"/],
      ['54', 'android-new', null],
      ['55', 'android-new', /Keep android\.runtimeVersion at "54"/],
      ['56', 'android-new', /Keep android\.runtimeVersion at "54"/],
    ]) {
      const recorded = baseline(pin, hash);
      const result = compareNativeFingerprints({
        runtimeVersion: { android: pin, ios: '41' }, computed: recorded.fingerprints, baseline: recorded, shipped, write,
      });
      assert.equal(result.ok, expected === null, `${pin}, ${hash}, write=${write}`);
      if (expected) assert.match(result.message, expected);
    }
  }
});

test('store build evidence seals a newer runtime and an Android beta source leaves the iOS pin open', () => {
  const productionSha = 'a'.repeat(40);
  const betaSha = 'b'.repeat(40);
  const build = (platform, runtimeVersion, sha) => ({ platform, runtimeVersion, evidence: `release (${sha})` });
  const record = {
    components: { 'mobile-native': { sourceSha: productionSha, storeTrack: 'production' } },
    storeRuntime: {
      builds: [build('android', '54', betaSha), build('ios', '41', productionSha), build('android', '99-beta', betaSha)],
      previouslyLive: [{ platform: 'android', runtimeVersion: '53' }],
    },
  };
  const readFingerprint = sha => ({
    [productionSha]: baseline('53', 'android-shipped'),
    [betaSha]: baseline('54', 'android-beta', '42'),
  })[sha];
  const expected = { android: { runtimeVersion: '54', fingerprint: 'android-beta' }, ios: { runtimeVersion: '41', fingerprint: 'ios-shipped' } };
  assert.deepEqual(shippedRuntimesFromRecord(record, readFingerprint), expected);
  record.components['mobile-native'] = { sourceSha: betaSha, storeTrack: 'beta' };
  assert.deepEqual(shippedRuntimesFromRecord(record, readFingerprint), expected);
  record.storeRuntime.previouslyLive.push({ platform: 'ios', runtimeVersion: '42' });
  const shipped = shippedRuntimesFromRecord(record, readFingerprint);
  assert.deepEqual(shipped.ios, { runtimeVersion: '42', fingerprint: undefined });
  const candidate = baseline('54', 'android-beta', '42');
  assert.match(compareNativeFingerprints({
    runtimeVersion: { android: '54', ios: '42' }, computed: candidate.fingerprints, baseline: candidate, shipped,
  }).message, /Cannot verify native inputs for shipped ios\.runtimeVersion "42"/);
});

test('published lookup selects the newest record including prereleases and skips drafts and missing assets', async () => {
  const selected = 'v0.1.4-rc.2';
  const asset = { name: 'release.json', id: 54, browser_download_url: 'https://github.com/example/beeline/releases/download/v0.1.4-rc.2/release.json' };
  const releases = [
    { tag_name: 'v0.1.4-rc.3', prerelease: true, published_at: '2026-01-04', assets: [] },
    { tag_name: 'v0.1.4-rc.4', draft: true, published_at: '2026-01-05', assets: [asset] },
    { tag_name: 'v0.2.0', published_at: '2026-01-02', assets: [asset] },
    { tag_name: selected, prerelease: true, published_at: '2026-01-03', assets: [asset] },
  ];
  for (const token of [undefined, 'fixture-token']) {
    const calls = [];
    const record = await readPublishedNativeRecord({ repository: 'example/beeline', token, fetchImpl: async (url, options) => {
      calls.push({ url, headers: options.headers });
      return Response.json(calls.length === 1 ? releases : { version: selected });
    } });
    assert.equal(record.version, selected);
    assert.equal(calls[0].url, 'https://api.github.com/repos/example/beeline/releases?per_page=20');
    assert.equal(calls[1].url, token ? 'https://api.github.com/repos/example/beeline/releases/assets/54' : asset.browser_download_url);
    assert.equal(calls[1].headers.Authorization, token && `Bearer ${token}`);
  }
});

test('R1: the fingerprint CLI rewrites the open pin, rejects drift after a beta upload, and fails closed if release lookup is unavailable', async t => {
  const root = mkdtempSync(join(tmpdir(), 'native-fingerprint-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'apps/mobile');
  const write = (path, contents) => {
    const file = join(project, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
  };
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const committed = record => {
    write('native-fingerprint.json', JSON.stringify(record));
    git('add', 'apps/mobile/native-fingerprint.json');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Record native fingerprint');
    return git('rev-parse', 'HEAD');
  };
  const recordPath = join(project, 'release.json');
  const recorded = () => JSON.parse(readFileSync(join(project, 'native-fingerprint.json'), 'utf8'));
  const script = fileURLToPath(new URL('./native-fingerprint.mjs', import.meta.url));
  const cli = (...args) => spawnSync(process.execPath, [script, '--project-dir', project, ...args], {
    cwd: project, encoding: 'utf8', env: { ...process.env, GITHUB_REPOSITORY: '', GH_TOKEN: '', GITHUB_TOKEN: '' },
  });
  const run = (...args) => cli('--shipped', recordPath, ...args);
  git('init', '-q');
  const nativeSha = committed(baseline('53', 'android-shipped'));
  const record = { components: { 'mobile-native': { sourceSha: nativeSha } } };
  write('release.json', JSON.stringify(record));
  // Stub Expo's computation so this tests the CLI and real git history without a native install.
  write('package.json', '{}');
  write('fingerprint.config.js', 'module.exports = {};');
  write('node_modules/@expo/config/index.js', 'exports.getConfig = dir => ({ exp: require(dir + "/config.json") });');
  write('node_modules/@expo/fingerprint/index.js', 'exports.createFingerprintAsync = async (dir, { platforms: [platform] }) => ({ hash: require(dir + "/config.json").fingerprints[platform] });');

  const first = baseline('54', 'android-first');
  const candidate = baseline('54', 'android-second');
  write('native-fingerprint.json', JSON.stringify(first));
  write('config.json', JSON.stringify(baseline('56', 'android-second')));
  const redundant = run('--write');
  assert.equal(redundant.status, 1);
  assert.match(redundant.stderr, /Keep android\.runtimeVersion at "54"/);

  write('config.json', JSON.stringify(candidate));
  const stale = run();
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /record does not describe this tree/);
  const missing = cli('--write');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Cannot resolve shipped store runtimes/);
  assert.deepEqual(recorded(), first);
  const update = run('--write');
  assert.equal(update.status, 0, update.stderr);
  assert.deepEqual(recorded().fingerprints, candidate.fingerprints);
  assert.equal(recorded().android.runtimeVersion, '54');
  assert.equal(run().status, 0);
  assert.equal(cli().status, 0);

  const betaSha = committed({ ...candidate, fingerprints: { ...candidate.fingerprints, ios: 'ios-pending' }, ios: { runtimeVersion: '42' } });
  const iosLive = { platform: 'ios', buildNumber: '123', runtimeVersion: '41' };
  const betaRecord = {
    version: 'v0.1.4-rc.2', sourceSha: betaSha,
    supersedes: { version: 'v0.1.3', sourceSha: nativeSha },
    components: { 'mobile-native': { sourceSha: betaSha, storeTrack: 'beta' } },
    storeRuntime: {
      builds: [{ platform: 'android', runtimeVersion: '54', evidence: `v0.1.4-rc.2 (${betaSha})` }],
      previouslyLive: [iosLive],
    },
  };
  const productionRecord = { ...record, version: 'v0.1.3', sourceSha: nativeSha };
  const asset = release => `https://github.com/example/beeline/releases/download/${release.version}/release.json`;
  const release = (entry, prerelease) => ({ tag_name: entry.version, prerelease, assets: [{ name: 'release.json', browser_download_url: asset(entry) }] });
  const api = 'https://api.github.com/repos/example/beeline/releases';
  const responses = new Map([
    [`${api}?per_page=20`, [release(betaRecord, true)]],
    [asset(betaRecord), betaRecord],
    [`${api}/tags/v0.1.3`, release(productionRecord, false)],
    [asset(productionRecord), productionRecord],
  ]);
  const shipped = await readShippedRuntimes({
    cwd: project, env: { GITHUB_REPOSITORY: 'example/beeline' }, fetchImpl: async url => {
      assert.ok(responses.has(url), url);
      return Response.json(responses.get(url));
    },
  });
  for (const [ios, expected] of [['41', true], ['42', false]]) {
    const stored = baseline('54', 'android-second', ios);
    const verdict = compareNativeFingerprints({
      runtimeVersion: { android: '54', ios }, computed: stored.fingerprints, baseline: stored, shipped,
    });
    assert.equal(verdict.ok, expected, verdict.message);
    if (!expected) assert.match(verdict.message, /ios\.runtimeVersion.*native inputs still match shipped runtime "41"/);
  }

  betaRecord.storeRuntime.previouslyLive = [{ ...iosLive, evidence: `ASC build fixture; source-commit derived from v0.1.3@${nativeSha.slice(0, 12)} (${nativeSha})` }];
  write('release.json', JSON.stringify(betaRecord));
  write('native-fingerprint.json', JSON.stringify(candidate));
  write('config.json', JSON.stringify(candidate));
  const unchanged = run();
  assert.equal(unchanged.status, 0, unchanged.stderr);
  const unnecessaryIosBump = baseline('54', 'android-second', '42');
  write('native-fingerprint.json', JSON.stringify(unnecessaryIosBump));
  write('config.json', JSON.stringify(unnecessaryIosBump));
  const unnecessary = run();
  assert.equal(unnecessary.status, 1);
  assert.match(unnecessary.stderr, /ios\.runtimeVersion.*native inputs still match shipped runtime "41"/);

  const changed = baseline('54', 'android-third');
  write('config.json', JSON.stringify(changed));
  // Even a manually re-recorded baseline cannot overwrite the published fingerprint.
  write('native-fingerprint.json', JSON.stringify(changed));
  for (const args of [[], ['--write']]) {
    const result = run(...args);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /Bump android\.runtimeVersion.*to "55"/);
  }
  write('config.json', JSON.stringify(baseline('55', 'android-third')));
  assert.equal(run('--write').status, 0);
  assert.equal(run().status, 0);
});
