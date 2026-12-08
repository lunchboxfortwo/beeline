import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import {
  isAllowedTestBeelineEnv,
  stripInheritedBeelineEnv,
} from '../../../packages/test-helpers/helpers/helper.js';
import { isolatedNativeProof } from './lifecycle-test-guard.js';

const home = process.env.HOME!;
const cleared = new Set(['BEELINE_LIB_DIR', 'BEELINE_INSTALL_DIR', 'BEELINE_INSTALL_LIB_DIR']);
const leaked = (env: NodeJS.ProcessEnv) =>
  Object.entries(env)
    .filter(([k, v]) => k.startsWith('BEELINE_') && !isAllowedTestBeelineEnv(k) && !(cleared.has(k) && v === ''))
    .map(([k]) => k);

// The fixture setup hook runs after the suite's own cleanup hooks.
afterAll(() => {
  if (!isolatedNativeProof(process.env)) expect(existsSync(`${home}/child-output`)).toBe(true);
});

it.skipIf(isolatedNativeProof(process.env))('gives test children a private home through suite teardown', () => {
  const output = execFileSync(process.execPath, ['-e', `
    const { writeFileSync } = require('node:fs');
    writeFileSync(process.env.HOME + '/child-output', 'done');
    process.stdout.write(process.env.XDG_RUNTIME_DIR);
  `], { encoding: 'utf8' });
  expect(output).toBe(`${home}/run`);
  expect(home).toMatch(/\/beeline-test-[^/]+$/);
});

it('hides inherited BEELINE_* session settings from tests and spawned child processes', () => {
  expect(process.env.BEELINE_GRANT_RUNNER_FILE).toBeUndefined();
  expect(process.env.BEELINE_GRANT_RUNNER_URL).toBeUndefined();
  expect(leaked(process.env)).toEqual([]);
  const childEnv = JSON.parse(
    execFileSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.env))'], { encoding: 'utf8' }),
  ) as NodeJS.ProcessEnv;
  expect(leaked(childEnv)).toEqual([]);
  expect(
    execFileSync(process.execPath, ['-e', 'process.stdout.write(process.env.BEELINE_GRANT_RUNNER_URL ?? "")'], {
      encoding: 'utf8',
      env: { ...process.env, BEELINE_GRANT_RUNNER_URL: 'http://127.0.0.1:4321' },
    }),
  ).toBe('http://127.0.0.1:4321');
});

it('strips session BEELINE_* keys while preserving allowlisted test/proof vars across workspace vitest configs', () => {
  const env: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    BEELINE_GRANT_RUNNER_FILE: '/tmp/cap.json',
    BEELINE_GRANT_RUNNER_URL: 'http://127.0.0.1:9999',
    BEELINE_AGENT_PRIVATE_DIR: '/tmp/private',
    BEELINE_PROOF_PHASES: 'install',
    BEELINE_TEST_BUILT: '1',
    BEELINE_COMMAND_TEST_POSTGRES_URL: 'postgres://127.0.0.1:5432/postgres',
    BEELINE_NATIVE_PROOF: '1',
  };
  expect(stripInheritedBeelineEnv(env).sort()).toEqual([
    'BEELINE_AGENT_PRIVATE_DIR',
    'BEELINE_GRANT_RUNNER_FILE',
    'BEELINE_GRANT_RUNNER_URL',
  ]);
  expect(env).toEqual({
    PATH: '/usr/bin',
    BEELINE_PROOF_PHASES: 'install',
    BEELINE_TEST_BUILT: '1',
    BEELINE_COMMAND_TEST_POSTGRES_URL: 'postgres://127.0.0.1:5432/postgres',
    BEELINE_NATIVE_PROOF: '1',
  });
  for (const [file, expected] of [
    ['apps/body/vitest.config.ts', 'test-helpers/helpers/helper-home.ts'],
    ['apps/mobile/vitest.config.ts', 'test-helpers/helpers/phone.ts'],
    ['packages/test-helpers/helpers/helper-home.ts', './strip-session-env.js'],
    ['packages/test-helpers/helpers/phone.ts', './strip-session-env.js'],
    ['apps/server/vitest.config.ts', 'test-helpers/helpers/strip-session-env.ts'],
    ['packages/api-contract/vitest.config.ts', 'test-helpers/helpers/strip-session-env.ts'],
    ['packages/nostr/vitest.config.ts', 'test-helpers/helpers/strip-session-env.ts'],
    ['packages/design-tokens/vitest.config.ts', 'test-helpers/helpers/strip-session-env.ts'],
  ] as const) {
    expect(readFileSync(resolve(import.meta.dirname, '../../..', file), 'utf8')).toContain(expected);
  }
});
