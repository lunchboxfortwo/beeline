import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { verifiedExpoAabUrl } from './android-store-submit.mjs';

const workflows = new URL('../../.github/workflows/', import.meta.url);
const androidWorkflow = 'android-store-submit.yml';

test('Android Production submission has only the manual dispatch trigger', () => {
  const workflow = parse(readFileSync(new URL(androidWorkflow, workflows), 'utf8'));
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
});

test('Other workflows cannot dispatch the Android Production submission', () => {
  for (const name of readdirSync(workflows)) {
    if (name === androidWorkflow || !/\.ya?ml$/.test(name)) continue;
    const source = readFileSync(new URL(name, workflows), 'utf8');
    assert.ok(!source.includes(androidWorkflow), `${name} references ${androidWorkflow}`);
  }
  const unified = parse(readFileSync(new URL('unified-release.yml', workflows), 'utf8'));
  assert.ok(!unified.on.workflow_dispatch.inputs.store_track.options.includes('production'));
});

test('The shared production release group keeps pending Android submissions and runs one at a time', () => {
  const group = 'unified-production-release';
  for (const name of [androidWorkflow, 'unified-release.yml', 'mobile-ota-rollback.yml', 'server-rollback.yml']) {
    const { concurrency } = parse(readFileSync(new URL(name, workflows), 'utf8'));
    if (name === 'unified-release.yml') {
      assert.match(concurrency.group, /'usebeeline-npm-publish' \|\| 'unified-production-release'/);
    } else {
      assert.equal(concurrency.group, group, name);
    }
    assert.equal(concurrency.queue, 'max', name);
    assert.equal(concurrency['cancel-in-progress'], false, name);
  }
});

const identity = {
  buildId: 'c77c41fc-145e-4d3a-a42f-6deb8d2e1811',
  sha: 'dd6f0041fecfa97c361f788d2138a5caa1c71927',
  appVersion: '0.2.31',
  versionCode: '169',
};
const aabUrl = 'https://expo.invalid/build.aab';

test('Expo metadata must name the requested finished Beeline Android store build', async (t) => {
  const verify = (overrides = {}) => verifiedExpoAabUrl(identity, 'fixture-token', async (url, request) => {
    assert.equal(url, 'https://api.expo.dev/graphql');
    assert.equal(JSON.parse(request.body).variables.id, identity.buildId);
    return Response.json({ data: { builds: { byId: {
      status: 'FINISHED', platform: 'ANDROID', distribution: 'STORE',
      gitCommitHash: identity.sha, appVersion: identity.appVersion, appBuildVersion: identity.versionCode,
      app: { id: '58f1e94e-5ce5-475e-9dde-3eaa9e36699c' },
      artifacts: { applicationArchiveUrl: aabUrl },
      ...overrides,
    } } } });
  });
  assert.equal(await verify(), aabUrl);
  const mismatches = {
    gitCommitHash: 'another-commit',
    appVersion: '0.2.30',
    appBuildVersion: '168',
    platform: 'IOS',
    status: 'IN_PROGRESS',
    distribution: 'INTERNAL',
  };
  for (const [field, value] of Object.entries(mismatches)) {
    await t.test(field, () => assert.rejects(verify({ [field]: value }), /does not match the requested Android store release/));
  }
});

test('Play reuses the same uploaded bundle and refuses a version code with different bytes', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'android-store-submit-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const aab = join(directory, 'fixture.aab');
  const mapping = join(directory, 'mapping.txt');
  const output = join(directory, 'output');
  const bytes = 'fixture bundle';
  writeFileSync(aab, bytes);
  writeFileSync(mapping, 'fixture mapping');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const publish = (bundleSha, releases) => {
    writeFileSync(output, '');
    return spawnSync('bash', ['packages/scripts/play-publish.sh'], {
      cwd: new URL('../../', import.meta.url), encoding: 'utf8',
      env: {
        ...process.env, PACKAGE_NAME: 'app.usebeeline', TRACK: 'production', RELEASE_STATUS: 'completed',
        PLAY_EXPECTED_VERSION_CODE: identity.versionCode, PLAY_DRY_RUN: '1', PLAY_DEFER_COMMIT: '1',
        PLAY_DRY_RUN_BUNDLES: JSON.stringify({ bundles: [{ versionCode: 169, sha256: bundleSha }] }),
        PLAY_DRY_RUN_TRACKS: JSON.stringify({ tracks: [{ track: 'production', releases }] }),
        AAB_PATH: aab, MAPPING_PATH: mapping, MAPPING_ARCHIVE_DIR: join(directory, 'mappings'),
        PLAY_LISTING_BASELINE: join(directory, 'listing.json'), PUBLISH_LISTING: 'false',
        GITHUB_OUTPUT: output, RELEASE_NAME: '0.2.31 (169)',
      },
    });
  };

  const prepared = publish(sha256, [{ name: 'Old draft', status: 'draft' }]);
  assert.equal(prepared.status, 0, prepared.stderr);
  assert.match(prepared.stdout, /Reusing uploaded AAB versionCode 169/);
  assert.match(prepared.stdout, /track update replaces draft {"name": "Old draft", "versionCodes": \[\]}/);
  assert.match(prepared.stderr, /PUT .*\/tracks\/production .*"status": "completed", "versionCodes": \["169"\]/);
  assert.doesNotMatch(prepared.stderr, /POST .*\/bundles\?/);
  assert.match(readFileSync(output, 'utf8'), /edit_id=dry-run-edit/);

  const alreadyShipped = publish(sha256, [{ name: 'Prior release name', status: 'completed', versionCodes: ['169'] }]);
  assert.equal(alreadyShipped.status, 0, alreadyShipped.stderr);
  assert.doesNotMatch(alreadyShipped.stderr, /PUT|POST .*\/bundles\?/);
  assert.match(readFileSync(output, 'utf8'), /already_shipped=true/);

  const conflicting = publish('0'.repeat(64), []);
  assert.equal(conflicting.status, 1);
  assert.match(conflicting.stderr, /versionCode 169 belongs to a different AAB/);
  assert.doesNotMatch(conflicting.stderr, /PUT|POST .*\/bundles\?/);
});
