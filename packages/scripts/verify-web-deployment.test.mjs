import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { verifyWebDeployment, verifyWebExportIdentity, WEB_APP_ORIGIN } from './verify-web-deployment.mjs';
import { syncStoneCss } from './generate-stone-css.mjs';

function expectedRelease() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'beeline-web-release.'));
  const file = path.join(directory, 'release.json');
  fs.writeFileSync(file, JSON.stringify({ version: 'v1.2.3', sourceSha: 'a'.repeat(40) }));
  return { directory, file };
}

test('proves the canonical deployment marker and Expo root', async () => {
  const fixture = expectedRelease();
  const requests = [];
  try {
    const result = await verifyWebDeployment({
      expectedReleasePath: fixture.file,
      attempts: 1,
      fetchImpl: async (url) => {
        requests.push(url);
        return url.endsWith('.json')
          ? Response.json({ version: 'v1.2.3', sourceSha: 'a'.repeat(40) })
          : new Response('<!doctype html><div id="root"></div>');
      },
    });
    assert.equal(result.version, 'v1.2.3');
    assert.deepEqual(requests, [
      `${WEB_APP_ORIGIN}/beeline-web-release.json`,
      `${WEB_APP_ORIGIN}/`,
    ]);
  } finally {
    fs.rmSync(fixture.directory, { recursive: true, force: true });
  }
});

test('rejects a cached candidate bundle at the stable source commit', async t => {
  const { directory, file } = expectedRelease();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { version, sourceSha } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const chunks = path.join(directory, '_expo/static/js/web');
  fs.mkdirSync(chunks, { recursive: true });
  const bundle = path.join(chunks, 'index.js');
  fs.writeFileSync(bundle, JSON.stringify({ releaseVersion: version + '-rc.1', sourceSha }));
  await assert.rejects(verifyWebExportIdentity(directory, version, sourceSha), /missing the stable release identity/);
  fs.writeFileSync(bundle, JSON.stringify({ releaseVersion: version, sourceSha }));
  await verifyWebExportIdentity(directory, version, sourceSha);
});

test('refuses alternate origins and stale deployments', async () => {
  const fixture = expectedRelease();
  try {
    await assert.rejects(
      verifyWebDeployment({
        origin: 'https://usebeeline.app',
        expectedReleasePath: fixture.file,
        attempts: 1,
      }),
      /must be https:\/\/web\.usebeeline\.app/,
    );
    await assert.rejects(
      verifyWebDeployment({
        expectedReleasePath: fixture.file,
        attempts: 1,
        fetchImpl: async () => Response.json({ version: 'v1.2.2', sourceSha: 'b'.repeat(40) }),
      }),
      /did not converge.*release marker is v1\.2\.2/,
    );
  } finally {
    fs.rmSync(fixture.directory, { recursive: true, force: true });
  }
});

test('keeps generated apps/site/stone.css and server MCP join.html Brass tokens in sync with @beeline/design-tokens', () => {
  assert.equal(syncStoneCss({ check: true }).status, 'ok');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'beeline-stone-css.'));
  try {
    const drifted = path.join(directory, 'stone.css');
    fs.writeFileSync(drifted, ':root { --canvas: #000000; }\n');
    assert.throws(() => syncStoneCss({ check: true, target: drifted }), /out of date/);

    const driftedJoin = path.join(directory, 'join.html');
    fs.writeFileSync(driftedJoin, '<style>/* brass-tokens:start */\n:root { --canvas: #000000; }\n/* brass-tokens:end */</style>');
    assert.throws(() => syncStoneCss({ check: true, serverJoinHtml: driftedJoin }), /out of date/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
