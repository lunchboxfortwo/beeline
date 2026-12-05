import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promote } from './release-promote.mjs';
import { assignReleaseVersion } from './release-record.mjs';

const version = 'v0.3.0-rc.1';
const stableVersion = 'v0.3.0';
const sourceSha = 'a'.repeat(40);
const source = `release-${version}`;
const old = 'release-v0.1.244';
const desktopVersion = '0.2.11';
const pages = { id: 'a1-b2', sourceSha, branch: `next-${version}`, manifest: { '/index.html': 'prepared-hash' }, files: { _headers: 'prepared headers' } };
const easProject = { name: 'Beeline', slug: 'beeline', version: '0.0.0', extra: { eas: { projectId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' } } };
const website = { webDeployment: 'sample', sourceSha, version, pages, easProject };
const delivered = {
  channel: 'next', state: 'delivered', version, sourceSha, staged: website,
  components: {
    server: { version, sourceSha, imageRef: 'registry.fly.io/beeline-server:candidate' },
    helper: { version, sourceSha },
    'mobile-ota': { version, sourceSha, otaBranch: source, otaTargets: ['ios@41', 'android@53'] },
    desktop: { version, sourceSha, desktopVersion },
    website: { version, sourceSha },
  },
};
test('promotion refuses a missing or mismatched staged candidate before calling a provider', async () => {
  const unexpected = () => assert.fail('Promotion started with an incomplete candidate');
  for (const staged of [undefined, { ...website, sourceSha: 'b'.repeat(40) }]) {
    await assert.rejects(promote('/unused', delivered, staged, {}, {}, {}, unexpected, unexpected, unexpected), /Publish a complete next candidate/);
  }
  await assert.rejects(promote('/unused', { ...delivered, version: 'v0.1.249-rc.22' }, website, {}, {}, {},
    unexpected, unexpected, unexpected), /v0.3.0 line or later/);
  const carried = { ...delivered, components: { ...delivered.components,
    'mobile-ota': { ...delivered.components['mobile-ota'], sourceSha: 'b'.repeat(40) } } };
  await assert.rejects(promote('/unused', carried, website, {}, {}, {}, unexpected, unexpected, unexpected), /OTA.*candidate commit/);
  assert.equal(assignReleaseVersion({ releases: [], previous: { ...delivered, channel: 'latest' }, sha: sourceSha }).version, 'v0.3.1-rc.1');
});

test('promotion publishes a stable release from the tested candidate and retries a partial staging failure', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'release-promotion-fixture-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const dispatch = { auditMessageId: 'owner-audit' };
  const previous = { version: 'v0.1.244', components: { 'mobile-ota': { otaBranch: old } } };
  const env = { CLOUDFLARE_PAGES_TOKEN: 'fixture', CLOUDFLARE_R2_TOKEN: 'fixture', CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32) };
  const writes = [], updatedMachines = new Set();
  let target, record;
  const groups = new Map();
  let productionBranch = old;
  const prepare = async (_directory, candidate, stable, _put, branch) => {
    assert.equal(candidate, delivered);
    assert.equal(stable, stableVersion);
    target = branch;
    // EAS keeps the first group staged for a target at the same SHA.
    if (!groups.has(branch)) groups.set(branch, groups.size ? stable : candidate.version);
    if (groups.get(branch) !== stable) throw new Error('Staged phone bundle has the RC label');
    return { helpers: { bundles: {} }, files: ['Beeline-universal.dmg'], tarball: 'stable.tgz', webDeployment: 'stable-web' };
  };
  const run = (tool, args) => {
    if (tool === 'git') assert.equal(args[0], 'init');
    else if (tool === 'npm') {
      assert.deepEqual(args, ['publish', 'stable.tgz', '--ignore-scripts', '--no-provenance', '--tag', 'latest']);
      writes.push('npm latest');
    } else if (tool === 'flyctl') {
      if (args[1] === 'list') return JSON.stringify([{ id: 'a', state: 'started' }, { id: 'b', state: 'started' }]);
      assert.ok(args.includes('BEELINE_RELEASE_VERSION=' + stableVersion));
      assert.deepEqual(args.slice(0, 2), ['machine', 'update']);
      updatedMachines.add(args[2]);
      writes.push('server');
    } else {
      assert.equal(tool, 'gh');
      assert.equal(args[2], stableVersion);
      if (args[1] === 'create') assert.equal(args[args.indexOf('--target') + 1], sourceSha);
      if (args[1] === 'upload' && args[3].endsWith('/release.json')) {
        record = JSON.parse(readFileSync(args[3], 'utf8'));
        assert.equal(record.version, stableVersion);
        assert.equal(record.sourceSha, sourceSha);
        assert.equal(record.promotedFrom, version);
        assert.equal(record.components['mobile-ota'].previousOtaBranch, old);
        assert.equal(record.components['mobile-ota'].otaBranch, target);
      }
      writes.push('GitHub ' + args[1]);
    }
    return '';
  };
  const eas = args => {
    if (args[0] === 'channel:view') return { branchMapping: { data: [{ branchId: 'b', branchMappingLogic: 'true' }] },
      updateBranches: [{ id: 'b', name: productionBranch }] };
    if (args[0] === 'channel:edit') {
      assert.equal(args[3], target);
      assert.equal(groups.get(target), stableVersion);
      productionBranch = target;
    }
    else assert.deepEqual(args.slice(0, 4), ['deploy:alias', '--prod', '--id', 'stable-web']);
    writes.push(args[0]);
  };
  const cloudflare = (result) => Response.json({ success: true, result });
  const fetchImpl = async (url, options) => {
    const path = new URL(url).pathname;
    if (path === '/version') return Response.json({ version: updatedMachines.has(options.headers['fly-force-instance-id']) ? stableVersion : version, sourceSha });
    if (path.endsWith('/deployments') && options.method === 'POST') {
      assert.equal(options.body.get('branch'), 'main');
      assert.equal(options.body.get('manifest'), JSON.stringify(pages.manifest));
      assert.equal(await options.body.get('_headers').text(), pages.files._headers);
      writes.push('Pages manifest');
      return cloudflare({ id: 'c3-d4' });
    }
    if (path.endsWith('/deployments/c3-d4')) return cloudflare({ latest_stage: { name: 'deploy', status: 'success' } });
    if (options.method === 'PUT' && path.endsWith('/objects/latest-release.json')) {
      const chunks = [];
      for await (const chunk of options.body) chunks.push(chunk);
      assert.deepEqual(JSON.parse(Buffer.concat(chunks)), { version: stableVersion, sourceSha });
      writes.push('download pointer');
      return cloudflare({});
    }
    if (options.method === 'PUT' && path.endsWith('/objects/dl/promotions/' + version + '.json')) {
      const chunks = [];
      for await (const chunk of options.body) chunks.push(chunk);
      assert.deepEqual(JSON.parse(Buffer.concat(chunks)), { promotedFrom: version, version: stableVersion, sourceSha });
      writes.push('desktop promotion');
      return cloudflare({});
    }
    assert.fail(`Unexpected URL ${url}`);
  };
  await assert.rejects(promote(directory, delivered, website, previous, dispatch, env, run, eas, fetchImpl, prepare), /Staged phone bundle has the RC label/);
  assert.deepEqual(writes, []);
  const rejected = target;
  await promote(directory, delivered, website, previous, dispatch, env, run, eas, fetchImpl, prepare);
  assert.notEqual(target, rejected);
  assert.equal(groups.get(rejected), version);
  assert.equal(groups.get(target), stableVersion);
  const expected = ['GitHub create', 'GitHub upload', 'GitHub upload', 'npm latest', 'channel:edit', 'deploy:alias', 'Pages manifest',
    'server', 'server', 'download pointer', 'desktop promotion', 'GitHub edit'];
  assert.deepEqual(writes, expected);
  await promote(directory, delivered, website, record, dispatch, {}, run, eas, fetchImpl, prepare);
  assert.deepEqual(writes, expected);
  assert.equal(groups.size, 2);

  // Resume a run that moved production and stopped before publishing GitHub Latest.
  const alreadyServing = productionBranch;
  await promote(directory, delivered, website, previous, dispatch, env, run, eas, fetchImpl, prepare, { record });
  assert.notEqual(productionBranch, alreadyServing);
  assert.equal(record.components['mobile-ota'].previousOtaBranch, old);
});

test('workflow entry recognizes the stable record after promoting a legacy latest RC', t => {
  const directory = mkdtempSync(join(tmpdir(), 'completed-promotion-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const candidate = { id: 1, tag_name: version, published_at: '2026-01-01', prerelease: false,
    assets: [{ name: 'release.json', id: 11 }] };
  const stable = { id: 2, tag_name: stableVersion, published_at: '2026-01-02', prerelease: false,
    assets: [{ name: 'release.json', id: 12 }] };
  const replies = {
    'repos/test/repo/releases?per_page=100': [stable, candidate],
    'repos/test/repo/releases/latest': stable,
    'repos/test/repo/releases/assets/11': delivered,
    'repos/test/repo/releases/assets/12': { ...delivered, version: stableVersion, channel: 'latest', promotedFrom: version },
  };
  writeFileSync(join(directory, 'gh'), `#!${process.execPath}
const response = JSON.parse(process.env.GH_REPLIES)[process.argv.at(-1)];
if (process.argv[2] !== 'api' || !response) throw new Error('Unexpected GitHub command');
console.log(JSON.stringify(response));
`, { mode: 0o755 });
  const dispatched = Object.fromEntries(['agentId', 'handle', 'place', 'humanCommandMessageId', 'auditMessageId'].map(key => [key, key]));
  const output = execFileSync(process.execPath, ['packages/scripts/release-promote.mjs', 'promote', directory], {
    encoding: 'utf8', env: { ...process.env, PATH: directory + ':' + process.env.PATH,
      GITHUB_REPOSITORY: 'test/repo', GH_REPLIES: JSON.stringify(replies), GITHUB_REF: 'refs/heads/main',
      SELECTION: 'auto', STORE_TRACK: 'none', DISPATCHED_BY: JSON.stringify(dispatched) },
  });
  assert.equal(output.trim(), stableVersion + ' is already latest');
});
