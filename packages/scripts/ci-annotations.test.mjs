import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  extractWorkspaceCheckAnnotations,
  formatGitHubAnnotation,
  formatStepAnnotations,
  loadWorkspacePackageDirs,
} from './ci-annotations.mjs';
import { shouldEmitWorkspaceCheckAnnotations } from './run-ci-workspace-checks.mjs';
import { workspaceTestArgs } from './run-workspace-tests.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

test('extractWorkspaceCheckAnnotations resolves every workspace from package.json and skips raw log lines', () => {
  const packageDirs = loadWorkspacePackageDirs(REPO_ROOT);
  assert.equal(packageDirs.usebeeline, 'packages/usebeeline');
  assert.equal(packageDirs['@beeline/server'], 'apps/server');
  assert.equal(packageDirs['@beeline/body'], 'apps/body');

  const sample = [
    'Starting workspace check: typecheck',
    'SECRET_TOKEN=super-secret-value-not-a-diagnostic',
    "@beeline/server:typecheck: src/foo.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
    "usebeeline:typecheck: src/index.ts(4,1): error TS2322: Type 'number' is not assignable to type 'string'.",
    "sources/ui/Card.tsx(44,9): error TS2345: Argument of type 'null' is not assignable.",
    'apps/mobile/sources/ui/Button.tsx:18 [legacy-control] Reuse shared Button component',
    '[code.module-simplicity] apps/body/src/place-session.ts: 943 lines exceeds ceiling 932',
    '[code.package-budgets] apps/body: 392898 comment-free AST tokens exceeds ceiling 392887.',
    'apps/server/src/bar.ts:7: live repository references must use lunchboxfortwo/',
    'not a wall: apps/server/src/agent-command.ts queueMessage: refuse without wall throw new Error()',
    'Architecture check failed: 2 problem(s). See docs/architecture/invariants.json and docs/architecture/README.md.',
    '{"typecheck":"failure"}',
  ].join('\n');

  const annotations = extractWorkspaceCheckAnnotations(sample, { root: REPO_ROOT });
  assert.deepEqual(annotations, [
    {
      file: 'apps/server/src/foo.ts',
      line: 12,
      title: 'TS2322',
      message: "Type 'string' is not assignable to type 'number'.",
    },
    {
      file: 'packages/usebeeline/src/index.ts',
      line: 4,
      title: 'TS2322',
      message: "Type 'number' is not assignable to type 'string'.",
    },
    {
      file: 'apps/mobile/sources/ui/Card.tsx',
      line: 44,
      title: 'TS2345',
      message: "Argument of type 'null' is not assignable.",
    },
    {
      file: 'apps/mobile/sources/ui/Button.tsx',
      line: 18,
      title: 'legacy-control',
      message: 'Reuse shared Button component',
    },
    {
      file: 'apps/body/src/place-session.ts',
      line: 1,
      title: 'code.module-simplicity',
      message: '943 lines exceeds ceiling 932',
    },
    {
      file: 'apps/body',
      line: 1,
      title: 'code.package-budgets',
      message: '392898 comment-free AST tokens exceeds ceiling 392887.',
    },
    {
      file: 'apps/server/src/bar.ts',
      line: 7,
      message: 'live repository references must use lunchboxfortwo/',
    },
    {
      file: 'apps/server/src/agent-command.ts',
      line: 1,
      title: 'check-walls',
      message: 'queueMessage: refuse without wall throw new Error()',
    },
  ]);

  const formatted = annotations.map(formatGitHubAnnotation);
  assert.equal(
    formatted[1],
    "::error file=packages/usebeeline/src/index.ts,line=4,title=TS2322::Type 'number' is not assignable to type 'string'.",
  );
  assert.equal(formatted.some(line => line.includes('super-secret-value')), false);
});

test('formatStepAnnotations reserves the 10th GitHub step slot for the omitted failure count', () => {
  const fifteen = Array.from({ length: 15 }, (_, index) => ({
    file: `packages/usebeeline/src/file-${index + 1}.ts`,
    line: index + 1,
    title: 'TS2322',
    message: `Error ${index + 1}`,
  }));
  const lines = formatStepAnnotations(fifteen);
  assert.equal(lines.length, 10);
  assert.equal(lines[0], '::error file=packages/usebeeline/src/file-1.ts,line=1,title=TS2322::Error 1');
  assert.equal(lines[8], '::error file=packages/usebeeline/src/file-9.ts,line=9,title=TS2322::Error 9');
  assert.equal(lines[9], '::error::and 6 more');
});

test('vitest-github-annotations emits ::error file=,line=,title=:: and reserves slot 10 for overflow on BODY SUITE fixtures', () => {
  const dir = mkdtempSync(join(REPO_ROOT, 'apps/body/src/.tmp-annotation-proof-'));
  try {
    const file = join(dir, 'red-fixture.test.ts');
    writeFileSync(
      file,
      [
        "import { describe, expect, it } from 'vitest';",
        "describe('annotation fixture', () => {",
        "  it('reports file, line, test name and error', () => {",
        "    expect('actual').toBe('expected');",
        '  });',
        '  for (let i = 1; i <= 11; i++) {',
        '    it(`overflow case ${i}`, () => { expect(i).toBe(0); });',
        '  }',
        '});',
        '',
      ].join('\n'),
    );
    const vitest = join(REPO_ROOT, 'node_modules/vitest/vitest.mjs');
    const reporter = join(REPO_ROOT, 'packages/scripts/vitest-github-annotations.mjs');
    const result = spawnSync(
      process.execPath,
      [vitest, 'run', file, '--maxWorkers=1', '--minWorkers=1', '--reporter=default', `--reporter=${reporter}`],
      { cwd: join(REPO_ROOT, 'apps/body'), encoding: 'utf8' },
    );
    assert.notEqual(result.status, 0);
    const output = `${result.stdout}\n${result.stderr}`;
    const errorLines = output.split(/\r?\n/).filter(line => line.startsWith('::error'));
    assert.equal(errorLines.length, 10, `Expected 10 GitHub step annotations, got:\n${errorLines.join('\n')}`);
    const match = /^::error file=(apps\/body\/src\/\.tmp-annotation-proof-[^,]+),line=(\d+),title=annotation fixture > reports file%2C line%2C test name and error::(.+)$/.exec(errorLines[0]);
    assert.ok(match, `Expected GitHub ::error annotation in vitest output, got:\n${errorLines[0]}`);
    assert.equal(Number(match[2]), 4);
    assert.match(match[3], /AssertionError: expected 'actual' to be 'expected'/);
    assert.equal(errorLines[9], '::error::and 3 more');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Reproduction F1: real red tsc run emits three file:line ::error annotations', () => {
  const dir = mkdtempSync(join(REPO_ROOT, 'packages/scripts/tmp-tsc-proof-'));
  try {
    const file = join(dir, 'three-errors.ts');
    writeFileSync(
      file,
      [
        "const a: number = 'one';",
        "const b: string = 2;",
        'function c(x) { return x; }',
        'export { a, b, c };',
        '',
      ].join('\n'),
    );
    const tsconfig = join(dir, 'tsconfig.json');
    writeFileSync(
      tsconfig,
      JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, files: ['three-errors.ts'] }),
    );
    const tsc = join(REPO_ROOT, 'node_modules/typescript/bin/tsc');
    const result = spawnSync(process.execPath, [tsc, '-p', tsconfig], { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    const annotations = extractWorkspaceCheckAnnotations(`${result.stdout}\n${result.stderr}`, { root: REPO_ROOT });
    assert.equal(annotations.length, 3);
    assert.deepEqual(
      annotations.map(item => `${item.file}:${item.line} ${item.title}`),
      [
        `${file.slice(REPO_ROOT.length)}:1 TS2322`,
        `${file.slice(REPO_ROOT.length)}:2 TS2322`,
        `${file.slice(REPO_ROOT.length)}:3 TS7006`,
      ],
    );
    for (const item of annotations) {
      assert.match(formatGitHubAnnotation(item), /^::error file=packages\/scripts\/tmp-tsc-proof-[^,]+,line=[123],title=TS\d+::.+$/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('node-test-github-annotations emits structured failures, reserves slot 10 for overflow, and ignores unrelated stdout', () => {
  const dir = mkdtempSync(join(REPO_ROOT, 'packages/scripts/tmp-node-test-proof-'));
  try {
    const file = join(dir, 'red.test.mjs');
    writeFileSync(
      file,
      [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        "test('red node fixture', () => {",
        "  console.log('RAW_OUTPUT_CANARY');",
        '  assert.equal(1, 2);',
        '});',
        'for (let i = 1; i <= 11; i++) {',
        '  test(`node overflow ${i}`, () => { assert.equal(i, 0); });',
        '}',
        '',
      ].join('\n'),
    );
    const reporter = join(REPO_ROOT, 'packages/scripts/node-test-github-annotations.mjs');
    const env = { ...process.env, CI_EMIT_ANNOTATIONS: 'true' };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(
      process.execPath,
      ['--test', '--test-reporter=spec', '--test-reporter-destination=stdout', `--test-reporter=${reporter}`, '--test-reporter-destination=stdout', file],
      { cwd: REPO_ROOT, encoding: 'utf8', env },
    );
    assert.notEqual(result.status, 0);
    const output = `${result.stdout}\n${result.stderr}`;
    const errorLines = output.split(/\r?\n/).filter(line => line.startsWith('::error'));
    assert.equal(errorLines.length, 10, `Expected 10 GitHub step annotations, got:\n${errorLines.join('\n')}`);
    const match = /^::error file=(packages\/scripts\/tmp-node-test-proof-[^,]+),line=(\d+),title=red node fixture::(.+)$/.exec(errorLines[0]);
    assert.ok(match, `Expected GitHub ::error annotation in node:test output, got:\n${errorLines[0]}`);
    assert.equal(Number(match[2]), 3);
    assert.match(match[3], /Expected values to be strictly equal|1 === 2/);
    assert.equal(errorLines[9], '::error::and 3 more');
    assert.equal(errorLines.some(line => line.includes('RAW_OUTPUT_CANARY')), false);
    // The TYPECHECK parser must not scrape ✖ text or promote unrelated stdout beside a failed test.
    const scraped = extractWorkspaceCheckAnnotations(output, { root: REPO_ROOT });
    assert.equal(scraped.some(item => item.message.includes('RAW_OUTPUT_CANARY') || item.title?.includes('RAW_OUTPUT_CANARY')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CI annotation emitters apply only to TYPECHECK and BODY SUITE', () => {
  const ciEnv = { GITHUB_ACTIONS: 'true' };
  assert.equal(shouldEmitWorkspaceCheckAnnotations('typecheck', ciEnv), true);
  for (const other of ['dead-code', 'native-fingerprint', 'mobile-export-reachability']) {
    assert.equal(shouldEmitWorkspaceCheckAnnotations(other, ciEnv), false);
  }

  const bodyArgs = workspaceTestArgs({
    vitest: 'vitest.mjs',
    files: null,
    directory: join(REPO_ROOT, 'apps/body'),
    root: REPO_ROOT,
    group: 'body',
    workers: 1,
    env: ciEnv,
  });
  assert.ok(bodyArgs.some(arg => arg.includes('vitest-github-annotations.mjs')));

  const mobileArgs = workspaceTestArgs({
    vitest: 'vitest.mjs',
    files: null,
    directory: join(REPO_ROOT, 'apps/mobile'),
    root: REPO_ROOT,
    group: 'mobile',
    workers: 1,
    env: ciEnv,
  });
  assert.equal(mobileArgs.some(arg => arg.includes('vitest-github-annotations.mjs')), false);

  const tasksScript = readFileSync(join(REPO_ROOT, 'packages/scripts/ci-workspace-tasks.sh'), 'utf8');
  const typecheckBody = tasksScript.slice(tasksScript.indexOf('typecheck() {'), tasksScript.indexOf('\n}\n', tasksScript.indexOf('typecheck() {')));
  assert.equal(/^\s*node --test\b/m.test(typecheckBody), false, 'TYPECHECK node --test calls must go through run_node_tests');
});
