import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

const { jobs } = parse(readFileSync('.github/workflows/checks.yml', 'utf8'));
const body = 'body-suite';
const shards = 'server-suite-shard';
const postgres = 'server-claim-latency';
const corpus = 'production-corpus-replay';
const mobile = 'mobile-suite';
const server = [shards, postgres, corpus];
const all = [body, ...server, mobile];

// PR 419, Actions run 47231733760: base d1557a6 to tested head db58ec6.
const composerDiff = [
  'design/ui-component-registry.json',
  'sources/app/(app)/beeline/chat/ChatSurfaceComposer.test.tsx',
  'sources/app/(app)/beeline/chat/ChatSurfaceComposer.tsx',
  'sources/buzz/composer-keyboard.ts',
  'sources/buzz/phone-transcript-scroll.test.tsx',
  'sources/buzz/room-send-list.test.tsx',
  'sources/buzz/room-send-list.tsx',
  'sources/buzz/use-native-composer-input.ts',
  'sources/components/buzz/ConversationComposer.gaps.test.tsx',
  'sources/components/buzz/ConversationComposer.test.tsx',
  'sources/components/buzz/ConversationComposer.tsx',
  'sources/ui/grammar-chat-keyboard.test.tsx',
  'sources/ui/grammar-chat-keyboard.tsx',
  'sources/ui/grammar-overlay.tsx',
  'sources/ui/grammar-root.test.tsx',
  'sources/ui/grammar-root.tsx',
  'sources/ui/lower-keyboard.native.ts',
  'sources/ui/lower-keyboard.ts',
].map(file => 'apps/mobile/' + file);

test('Decide in this checkout selects the affected suites', async t => {
  const temp = mkdtempSync(join(tmpdir(), 'ci-paths-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const cwd = join(temp, 'checkout');
  mkdirSync(cwd);
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  git('config', 'user.name', 'CI fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'diff.renames', 'true');
  const serverSource = 'apps/server/src/phone-service.ts';
  const mobileSource = 'apps/mobile/sources/buzz/composer-keyboard.ts';
  for (const file of [serverSource, mobileSource]) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), file);
  }
  git('add', '.');
  git('commit', '--quiet', '-m', 'Base');
  const base = git('rev-parse', 'HEAD');
  git('remote', 'add', 'origin', cwd);
  const output = join(temp, 'output');

  const cases = [
    ['composer PR', composerDiff, [mobile]],
    ['server test', ['apps/server/src/company-logos.test.ts'], server],
    ['Body test', ['apps/body/src/room-turn-steps.test.ts'], [body]],
    ['server selector', ['apps/server/scripts/test-selection.mjs'], all],
    ['source text readers', ['apps/server/scripts/source-text-readers.mjs'], all],
    ['server to mobile rename', [{ from: serverSource, to: 'apps/mobile/sources/phone-service.ts' }], all],
    ['mobile to Body rename', [{ from: mobileSource, to: 'apps/body/src/composer-keyboard.ts' }], [body, shards, postgres, mobile]],
    ['Body unit file', ['apps/body/systemd/beeline-helper.service'], [body]],
    ['Body runner', ['apps/body/src/agent-runner.ts'], [body, shards, postgres]],
    ['mobile and server tests', [composerDiff[0], 'apps/server/src/company-logos.test.ts'], [...server, mobile]],
    ['shared slash commands', ['apps/mobile/sources/buzz/slash-verbs.ts'], [body, mobile]],
    ['phone notification actions', ['apps/mobile/sources/push/notification-actions.ts'], [shards, mobile]],
    ['server integration dependency', ['apps/server/src/server.ts'], all],
    ['Body connector implementation', ['apps/body/src/connector-squire.ts'], [body, shards, postgres, mobile]],
    ...['apps/auth/package.json', 'apps/infra/ci/setup.sh', 'apps/site/index.html',
      'packages/api-contract/src/phone.ts', 'package.json', '.github/workflows/checks.yml']
      .map(file => [file, [file], all]),
    ['docs only', ['docs/ci.md', 'README.md'], []],
    ...['merge_group', 'workflow_call', 'workflow_dispatch'].map(event => [event, ['README.md'], all, event]),
  ];
  for (const [name, files, expected, event = 'pull_request'] of cases) {
    await t.test(name, () => {
      git('reset', '--quiet', '--hard', base);
      for (const change of files) {
        const file = typeof change === 'string' ? change : change.to;
        mkdirSync(dirname(join(cwd, file)), { recursive: true });
        if (typeof change === 'string') writeFileSync(join(cwd, file), 'changed');
        else git('mv', change.from, file);
      }
      git('add', '.');
      git('commit', '--quiet', '-m', 'Change inputs');
      const selected = all.filter(job => {
        const step = jobs[job].steps.find(step => step.name === 'Decide in this checkout');
        writeFileSync(output, '');
        execFileSync('bash', ['-eo', 'pipefail', '-c', step.run], { cwd, stdio: 'pipe', env: {
          ...process.env, ...step.env, CI_BASE_SHA: base, RUNNER_TEMP: temp,
          GITHUB_OUTPUT: output, GITHUB_EVENT_NAME: event,
        } });
        const decision = readFileSync(output, 'utf8').trim();
        assert.match(decision, /^run=(true|false)$/);
        return decision === 'run=true';
      });
      assert.deepEqual(selected, expected);
      if (name === 'server test') {
        const suite = jobs[mobile];
        assert.doesNotMatch(suite.if, /steps\.changes/);
        const decision = suite.steps.findIndex(step => step.id === 'changes');
        for (const step of suite.steps.slice(decision + 1)) assert.equal(step.if, "steps.changes.outputs.run == 'true'");
        for (const verdict of ['frame-budget', 'state-upgrade']) {
          assert.deepEqual(jobs[verdict].needs, [mobile]);
          const [step] = jobs[verdict].steps;
          assert.equal(step.env.SUITE_RESULT, '${{ needs.mobile-suite.result }}');
          execFileSync('bash', ['-c', step.run], { env: { ...process.env, SUITE_RESULT: 'success' } });
        }
      }
    });
  }
});
