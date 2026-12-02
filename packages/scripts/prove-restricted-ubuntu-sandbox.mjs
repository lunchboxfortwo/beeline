import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseCommandGrantTarget } from '@beeline/api-contract/agent-grants';
import { wrapAgentCommand } from '../../apps/body/dist/bwrap-sandbox.js';
import { GrantCommandRunner } from '../../apps/body/dist/grant-runner.js';
import { readGrantScript } from '../../apps/body/dist/read-only-mcp-agent-grant-deps.js';

const bwrapPath = process.argv[2] ?? '/usr/bin/bwrap';
const help = spawnSync(bwrapPath, ['--help'], { encoding: 'utf8' });
assert.equal(help.status, 0, help.stderr);
const native = /^\s+--tmp-overlay\s/m.test(help.stdout);
const root = await mkdtemp('/var/tmp/beeline-sandbox-proof-');
const scratch = join(root, 'scratch');
const alias = `/var/tmp/beeline-${randomBytes(6).toString('hex')}`;
const ambient = join(root, 'ambient-file');
const missing = join(root, 'missing-dir');
const maskPaths = [
  { path: ambient, kind: 'file' },
  { path: missing, kind: 'dir', create: true },
];
let aliasCreated = false;

try {
  await mkdir(scratch);
  await symlink(scratch, alias);
  aliasCreated = true;
  await writeFile(ambient, 'synthetic credential');
  const script = `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const [ambient, scratch, missing] = process.argv.slice(1);
    assert.equal(fs.lstatSync(ambient).isCharacterDevice(), true);
    if (${native}) {
      assert.equal(fs.lstatSync(scratch).isDirectory(), true);
      assert.deepEqual(fs.readdirSync(missing), []);
    }
    fs.writeFileSync(scratch + '/ran', 'ok');
    console.log('Approved command ran with its scratch writable and the existing mask applied.');
  `;
  const argv = ['node', '-e', script, ambient, alias, missing];
  const wrapped = wrapAgentCommand({
    bwrapPath,
    spec: { mode: 'readonly', cwd: root, tmpDir: alias, maskPaths },
    command: argv[0],
    args: argv.slice(1),
  });
  const restriction = '/proc/sys/kernel/apparmor_restrict_unprivileged_userns';
  console.log(`AppArmor user namespace restriction ${(await readFile(restriction, 'utf8').catch(() => 'unavailable')).trim()}`);
  console.log(JSON.stringify(wrapped));

  const env = { PATH: process.env.PATH, HOME: root };
  const target = JSON.stringify({ argv });
  const grant = {
    grantId: 'proof',
    workspaceId: 'proof',
    kind: 'command',
    target,
    status: 'approved',
    requestedBy: 'proof',
    script: readGrantScript(parseCommandGrantTarget(target), {
      roomId: 'proof',
      scriptRoots: [root],
      scriptEnv: env,
      execute: async () => ({}),
    }),
  };
  const runner = new GrantCommandRunner({
    agentId: 'proof',
    env,
    api: { execute: async (name) => name === 'listTurnAgentGrants' ? { grants: [grant] } : {} },
  });
  runner.register('proof', {
    workspaceId: 'proof',
    cwd: root,
    turn: () => ({ requestId: 'proof' }),
    writePolicy: () => ({ surface: 'room', bwrapPath, scratch: alias, maskPaths }),
  });
  const outcome = await runner.run({ roomId: 'proof', argv });
  console.log(JSON.stringify(outcome));
  assert.equal(outcome.exitCode, 0, outcome.output);
  if (native) {
    assert(wrapped.args.includes('--tmp-overlay'));
    assert(!wrapped.args.includes(bwrapPath));
  }
  assert.equal(await readFile(join(scratch, 'ran'), 'utf8'), 'ok');
  assert.equal(await readFile(ambient, 'utf8'), 'synthetic credential');
} finally {
  if (aliasCreated) await rm(alias, { force: true });
  await rm(root, { recursive: true, force: true });
}
