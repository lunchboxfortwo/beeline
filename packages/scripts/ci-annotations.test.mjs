import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  extractCompilerAnnotations,
  extractPolicyAnnotations,
  formatGitHubAnnotation,
  formatStepAnnotations,
  loadWorkspacePackageDirs,
} from './ci-annotations.mjs';
import { shouldEmitWorkspaceCheckAnnotations } from './run-ci-workspace-checks.mjs';
import { workspaceTestArgs } from './run-workspace-tests.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

test('extractCompilerAnnotations resolves every workspace from package.json and rejects unknown workspaces or non-compiler lines', () => {
  const packageDirs = loadWorkspacePackageDirs(REPO_ROOT);
  assert.equal(packageDirs.usebeeline, 'packages/usebeeline');
  assert.equal(packageDirs['@beeline/server'], 'apps/server');
  assert.equal(packageDirs['@beeline/body'], 'apps/body');

  const sample = [
    'Starting workspace check: typecheck',
    'SECRET_TOKEN=super-secret-value-not-a-diagnostic',
    '[debug] unrelated bracket output',
    "unknown:typecheck: src/index.ts(4,1): error TS2322: Type 'number' is not assignable to type 'string'.",
    "@beeline/server:typecheck: src/foo.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
    "usebeeline:typecheck: src/index.ts(4,1): error TS2322: Type 'number' is not assignable to type 'string'.",
    "sources/ui/Card.tsx(44,9): error TS2345: Argument of type 'null' is not assignable.",
    'apps/mobile/sources/ui/Button.tsx:18 [legacy-control] Reuse shared Button component',
    '[code.module-simplicity] apps/body/src/place-session.ts: 943 lines exceeds ceiling 932',
    'apps/server/src/bar.ts:7: live repository references must use lunchboxfortwo/',
    'not a wall: apps/server/src/agent-command.ts queueMessage: refuse without wall throw new Error()',
    '{"typecheck":"failure"}',
  ].join('\n');

  const annotations = extractCompilerAnnotations(sample, { root: REPO_ROOT });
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
  ]);

  const formatted = annotations.map(formatGitHubAnnotation);
  assert.equal(
    formatted[1],
    "::error file=packages/usebeeline/src/index.ts,line=4,title=TS2322::Type 'number' is not assignable to type 'string'.",
  );
  assert.equal(formatted.some(line => line.includes('super-secret-value')), false);
});

test('extractPolicyAnnotations parses policy diagnostics only and rejects [debug] tags and compiler output', () => {
  const sample = [
    'SECRET_TOKEN=super-secret-value-not-a-diagnostic',
    '[debug] unrelated bracket output',
    "@beeline/server:typecheck: src/foo.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
    "unknown:typecheck: src/index.ts(4,1): error TS2322: Type 'number' is not assignable to type 'string'.",
    'apps/mobile/sources/ui/Button.tsx:18 [legacy-control] Reuse shared Button component',
    '[code.module-simplicity] apps/body/src/place-session.ts: 943 lines exceeds ceiling 932',
    '[code.package-budgets] apps/body: 392898 comment-free AST tokens exceeds ceiling 392887.',
    'apps/server/src/bar.ts:7: live repository references must use lunchboxfortwo/',
    'not a wall: apps/server/src/agent-command.ts queueMessage: refuse without wall throw new Error()',
    'Architecture check failed: 2 problem(s). See docs/architecture/invariants.json and docs/architecture/README.md.',
  ].join('\n');

  const annotations = extractPolicyAnnotations(sample, { root: REPO_ROOT });
  assert.deepEqual(annotations, [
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

test('Reproduction F1: real red tsc run through compiler wrapper emits three file:line ::error annotations', () => {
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
    const wrapper = join(REPO_ROOT, 'packages/scripts/ci-annotations.mjs');
    const result = spawnSync(
      process.execPath,
      [wrapper, 'compiler', '--', process.execPath, tsc, '-p', tsconfig],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.notEqual(result.status, 0);
    const errorLines = `${result.stdout}\n${result.stderr}`.split(/\r?\n/).filter(line => line.startsWith('::error'));
    assert.equal(errorLines.length, 3, `Expected 3 GitHub ::error lines, got:\n${errorLines.join('\n')}`);
    const rel = file.slice(REPO_ROOT.length);
    assert.match(errorLines[0], new RegExp(`^::error file=${rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')},line=1,title=TS2322::`));
    assert.match(errorLines[1], new RegExp(`^::error file=${rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')},line=2,title=TS2322::`));
    assert.match(errorLines[2], new RegExp(`^::error file=${rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')},line=3,title=TS7006::`));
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('TYPECHECK wrapper keeps Node test stdout in the job log and emits only the structured test failure', () => {
  const dir = mkdtempSync(join(REPO_ROOT, 'packages/scripts/tmp-wrapper-node-proof-'));
  try {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const redFixture = join(dir, 'red-wrapper.test.mjs');
    writeFileSync(
      redFixture,
      [
        "import assert from 'node:assert/strict';",
        "import test from 'node:test';",
        "test('wrapper red node fixture', () => {",
        "  console.log('[debug] unrelated bracket output');",
        "  console.log(\"unknown:typecheck: src/fake.ts(4,1): error TS2322: Type 'number' is not assignable to type 'string'.\");",
        "  console.log(\"@beeline/server:typecheck: src/fake.ts(9,2): error TS2322: fake compiler diagnostic in test stdout\");",
        "  console.log('[code.module-simplicity] apps/body/src/fake.ts: 999 lines exceeds ceiling 900');",
        "  console.log('apps/server/src/fake.ts:7: fake policy diagnostic in test stdout');",
        "  console.log('RAW_OUTPUT_CANARY');",
        '  assert.equal(1, 2);',
        '});',
        '',
      ].join('\n'),
    );
    const nodeShim = join(bin, 'node');
    writeFileSync(
      nodeShim,
      [
        '#!/usr/bin/env bash',
        'args=()',
        'for arg in "$@"; do',
        '  if [[ "$arg" == "packages/scripts/check-repository-targets.test.mjs" ]]; then',
        `    args+=(${JSON.stringify(redFixture)})`,
        '  else',
        '    args+=("$arg")',
        '  fi',
        'done',
        `exec ${JSON.stringify(process.execPath)} "\${args[@]}"`,
        '',
      ].join('\n'),
    );
    chmodSync(nodeShim, 0o700);
    const githubOutput = join(dir, 'github-output');
    writeFileSync(githubOutput, '');

    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      RUN_TYPECHECK: 'true',
      RUN_DEAD_CODE: 'false',
      RUN_NATIVE_FINGERPRINT: 'false',
      RUN_MOBILE_EXPORT: 'false',
      GITHUB_ACTIONS: 'true',
      GITHUB_OUTPUT: githubOutput,
    };
    delete env.NODE_TEST_CONTEXT;
    delete env.CI_EMIT_WORKSPACE_ANNOTATIONS;
    delete env.RUNNER_TEMP;
    delete env.GITHUB_STEP_SUMMARY;

    const result = spawnSync(
      process.execPath,
      [join(REPO_ROOT, 'packages/scripts/run-ci-workspace-checks.mjs')],
      { cwd: REPO_ROOT, encoding: 'utf8', env },
    );
    assert.equal(result.status, 1);
    assert.match(readFileSync(githubOutput, 'utf8'), /^typecheck=failure$/m);

    const output = `${result.stdout}\n${result.stderr}`;
    // Unrelated Node test stdout stays in the job log.
    assert.ok(output.includes('[debug] unrelated bracket output'), 'Expected [debug] stdout to remain in job log');
    assert.ok(output.includes('unknown:typecheck: src/fake.ts(4,1): error TS2322'), 'Expected compiler-like stdout to remain in job log');
    assert.ok(output.includes('RAW_OUTPUT_CANARY'), 'Expected canary stdout to remain in job log');

    // Only the structured reporter failure becomes an annotation.
    const errorLines = output.split(/\r?\n/).filter(line => /^::error[ :]/.test(line));
    assert.equal(errorLines.length, 1, `Expected exactly 1 annotation, got:\n${errorLines.join('\n')}`);
    const rel = redFixture.slice(REPO_ROOT.length);
    const match = new RegExp(`^::error file=${rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')},line=3,title=wrapper red node fixture::(.+)$`).exec(errorLines[0]);
    assert.ok(match, `Unexpected annotation line:\n${errorLines[0]}`);
    assert.match(match[1], /Expected values to be strictly equal|1 === 2/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('TYPECHECK wrapper limits policy parsing to policy command output and ignores compiler or [debug] lines', () => {
  const dir = mkdtempSync(join(REPO_ROOT, 'packages/scripts/tmp-wrapper-policy-proof-'));
  try {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const fakePolicy = join(dir, 'fake-policy.mjs');
    writeFileSync(
      fakePolicy,
      [
        "console.log('[debug] unrelated policy debug line');",
        "console.error(\"@beeline/server:typecheck: src/foo.ts(12,5): error TS2322: fake compiler line\");",
        "console.error('apps/server/src/bar.ts:7: live repository references must use lunchboxfortwo/');",
        'process.exit(1);',
        '',
      ].join('\n'),
    );
    const nodeShim = join(bin, 'node');
    writeFileSync(
      nodeShim,
      [
        '#!/usr/bin/env bash',
        'args=()',
        'for arg in "$@"; do',
        '  if [[ "$arg" == "packages/scripts/check-repository-targets.mjs" ]]; then',
        `    args+=(${JSON.stringify(fakePolicy)})`,
        '  else',
        '    args+=("$arg")',
        '  fi',
        'done',
        `exec ${JSON.stringify(process.execPath)} "\${args[@]}"`,
        '',
      ].join('\n'),
    );
    chmodSync(nodeShim, 0o700);
    const githubOutput = join(dir, 'github-output');
    writeFileSync(githubOutput, '');

    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      RUN_TYPECHECK: 'true',
      RUN_DEAD_CODE: 'false',
      RUN_NATIVE_FINGERPRINT: 'false',
      RUN_MOBILE_EXPORT: 'false',
      GITHUB_ACTIONS: 'true',
      GITHUB_OUTPUT: githubOutput,
    };
    delete env.NODE_TEST_CONTEXT;
    delete env.CI_EMIT_WORKSPACE_ANNOTATIONS;
    delete env.RUNNER_TEMP;
    delete env.GITHUB_STEP_SUMMARY;

    const result = spawnSync(
      process.execPath,
      [join(REPO_ROOT, 'packages/scripts/run-ci-workspace-checks.mjs')],
      { cwd: REPO_ROOT, encoding: 'utf8', env },
    );
    assert.equal(result.status, 1);
    const output = `${result.stdout}\n${result.stderr}`;
    const errorLines = output.split(/\r?\n/).filter(line => /^::error[ :]/.test(line));
    assert.deepEqual(errorLines, [
      '::error file=apps/server/src/bar.ts,line=7::live repository references must use lunchboxfortwo/',
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CI annotation emitters apply only to TYPECHECK and BODY SUITE with command-scoped TYPECHECK runners', () => {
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
  assert.equal(/^\s*(?:npx\s+(?:turbo|tsc)|npm\s+run\s+typecheck)\b/m.test(typecheckBody), false, 'TYPECHECK compiler commands must go through run_compiler_check');
  assert.equal(/^\s*node\s+packages\/scripts\//m.test(typecheckBody), false, 'TYPECHECK policy commands must go through run_policy_check');
});
