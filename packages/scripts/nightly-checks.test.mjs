import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const released = 'a'.repeat(40);
const main = 'b'.repeat(40);
const run = {
  id: 7, event: 'workflow_dispatch', head_branch: 'main', head_sha: main,
  display_title: `Nightly Checks 123 ${released}`, html_url: 'https://example.test/runs/7',
};

function nightly(t, { candidates = [run], conclusions = ['success'], responseDelays = [], releases = [], issues = [], env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nightly-checks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = join(dir, 'fixture.json');
  const calls = join(dir, 'calls.jsonl');
  const summary = join(dir, 'summary.txt');
  writeFileSync(fixture, JSON.stringify({ run, candidates, conclusions, responseDelays, releases, issues }));
  writeFileSync(calls, '');
  writeFileSync(summary, '');
  writeFileSync(join(dir, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const { run, candidates, conclusions, responseDelays, releases, issues } = JSON.parse(fs.readFileSync(process.env.NIGHTLY_FIXTURE));
const args = process.argv.slice(2);
const method = args.includes('--method') ? args[args.indexOf('--method') + 1] : 'GET';
const path = args.find(arg => arg.startsWith('repos/fixture/repo/')).slice('repos/fixture/repo/'.length);
const body = args.includes('--input') ? JSON.parse(fs.readFileSync(0, 'utf8')) : undefined;
const calls = fs.readFileSync(process.env.NIGHTLY_CALLS, 'utf8');
fs.appendFileSync(process.env.NIGHTLY_CALLS, JSON.stringify({ method, path, body }) + '\\n');
const attempt = calls.includes('/rerun-failed-jobs') ? 2 : 1;
const send = data => console.log(JSON.stringify(data));
if (path.startsWith('actions/workflows/unified-release.yml/runs?')) send({ workflow_runs: releases });
else if (path === 'commits/main') send({ sha: run.display_title.split(' ').at(-1) });
else if (path.startsWith('actions/workflows/checks.yml/runs?')) send({ workflow_runs: candidates, total_count: candidates.length });
else if (method === 'POST' && path === 'actions/workflows/checks.yml/dispatches') {}
else if (method === 'POST' && path === 'actions/runs/7/rerun-failed-jobs') {}
else if (path === 'actions/runs/7') {
  const conclusion = conclusions[attempt - 1];
  const state = { ...run, status: conclusion ? 'completed' : 'in_progress', conclusion, run_attempt: attempt };
  setTimeout(() => send(state), responseDelays[attempt - 1] ?? 0);
} else if (path.startsWith('actions/runs/7/attempts/')) {
  const number = Number(path.split('/')[4]);
  send({ total_count: 1, jobs: [{
    name: 'TYPECHECK', id: 70 + number, conclusion: conclusions[number - 1],
    started_at: '2026-12-14T07:46:00Z', completed_at: '2026-12-14T07:48:00Z',
  }] });
} else if (path.startsWith('actions/jobs/')) console.log('not ok 1 - a failing check');
else if (path.startsWith('issues?')) send(issues);
else if (path === 'issues' || path.startsWith('issues/')) send({});
else throw Error('Unexpected GitHub request: ' + method + ' ' + path);
`, { mode: 0o755 });

  const processResult = spawnSync(process.execPath, [resolve('packages/scripts/nightly-checks.mjs')], {
    cwd: dir, encoding: 'utf8', timeout: 15_000,
    env: {
      ...process.env, PATH: `${dir}:${process.env.PATH}`,
      NIGHTLY_FIXTURE: fixture, NIGHTLY_CALLS: calls,
      GITHUB_REPOSITORY: 'fixture/repo', GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1',
      GITHUB_SERVER_URL: 'https://example.test', GITHUB_STEP_SUMMARY: summary,
      RELEASE_SHA: '', RELEASE_RUN_ID: '', ...env,
    },
  });
  assert.ifError(processResult.error);
  return {
    ...processResult,
    result: JSON.parse(readFileSync(join(dir, 'nightly-checks.json'), 'utf8')),
    summary: readFileSync(summary, 'utf8'),
    calls: readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line)),
  };
}

function assertDispatches(calls, retries = 0) {
  assert.deepEqual(calls.filter(call => call.path.startsWith('actions/') && call.method === 'POST'), [
    { method: 'POST', path: 'actions/workflows/checks.yml/dispatches', body: {
      ref: 'main', inputs: { suite: 'all', nightly_id: '123', pinned_sha: released },
    } },
    ...Array.from({ length: retries }, () => ({ method: 'POST', path: 'actions/runs/7/rerun-failed-jobs' })),
  ]);
}

test('Reproduction nightly-verdict: the parent records a green verdict for the released commit', t => {
  const releases = [{ id: 99, status: 'in_progress', html_url: 'https://example.test/release' }];
  const { status, stderr, result, summary, calls } = nightly(t, {
    candidates: [
      { ...run, id: 8, display_title: `Nightly Checks 123 ${main}` },
      { ...run, id: 9, display_title: `Nightly Checks 1234 ${released}` },
      { ...run, id: 10, head_branch: 'feature' },
      run,
    ],
    releases, issues: [{ number: 22, title: 'Nightly Checks: TYPECHECK failed twice' }],
    env: { RELEASE_SHA: released, RELEASE_RUN_ID: '99' },
  });
  assert.equal(status, 0, stderr);
  assert.equal(result.verdict, 'pass');
  assert.equal(result.sha, released);
  assert.deepEqual(result.attempts.map(a => a.conclusion), ['success']);
  assert.match(summary, /Verdict: pass/);
  assert.match(summary, /https:\/\/example\.test\/runs\/7\/attempts\/1/);
  assertDispatches(calls);
  assert.equal(calls.some(call => call.path === 'commits/main'), false);
  assert.deepEqual(calls.filter(call => call.method === 'PATCH'), [
    { method: 'PATCH', path: 'issues/22', body: { state: 'closed', state_reason: 'completed' } },
  ]);
});

for (const [conclusion, verdict, issueTitle, exit] of [
  ['success', 'pass', 'Nightly Checks: TYPECHECK is flaky', 0],
  ['failure', 'failure', 'Nightly Checks: TYPECHECK failed twice', 1],
]) {
  test(`a failed Checks run gets one retry and records ${verdict} after it`, t => {
    const { status, stderr, result, summary, calls } = nightly(t, { conclusions: ['failure', conclusion] });
    assert.equal(status, exit, stderr);
    assert.equal(result.verdict, verdict);
    assert.deepEqual(result.attempts.map(a => a.conclusion), ['failure', conclusion]);
    assert.match(summary, new RegExp(`Verdict: ${verdict}`));
    assertDispatches(calls, 1);
    const issues = calls.filter(call => call.method === 'POST' && call.path === 'issues');
    assert.deepEqual(issues.map(issue => issue.body.title), [issueTitle]);
  });
}

test('the same deadline bounds the retry and publishes a timeout verdict', t => {
  const { status, result, summary, calls } = nightly(t, {
    // Both responses fit individually. The retry only gets the remaining time.
    conclusions: ['failure', 'success'], responseDelays: [1200, 2500],
    env: { NIGHTLY_CHECKS_TIMEOUT_MS: '3200' },
  });
  assert.equal(status, 1);
  assert.equal(result.verdict, 'timeout');
  assert.deepEqual(result.attempts.map(a => a.conclusion), ['failure']);
  assert.match(summary, /Verdict: timeout/);
  assertDispatches(calls, 1);
  const issues = calls.filter(call => call.method === 'POST' && call.path === 'issues');
  assert.deepEqual(issues.map(issue => issue.body.title), ['Nightly Checks: the nightly run did not finish']);
  assert.match(issues[0].body.body, /https:\/\/example\.test\/runs\/7/);
});

test('ambiguous lookup fails loudly without watching or retrying a candidate', t => {
  const { status, stderr, result, calls } = nightly(t, { candidates: [run, { ...run, id: 8 }] });
  assert.equal(status, 1);
  assert.equal(result.verdict, 'error');
  assert.match(stderr, /matched 2 Checks runs/);
  assertDispatches(calls);
  assert.equal(calls.some(call => call.path.startsWith('actions/runs/')), false);
});

test('Reproduction 20: an active release other than the caller prevents dispatch', t => {
  const { status, result, calls } = nightly(t, {
    releases: [{ id: 99, status: 'in_progress', html_url: 'https://example.test/release' }],
  });
  assert.equal(status, 0);
  assert.equal(result.skipped, true);
  assert.equal(result.reason, 'A unified-release run on main is active');
  assert.equal(calls.some(call => call.method === 'POST'), false);
});
