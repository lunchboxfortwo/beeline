import { afterEach, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GrantCommandRunner } from './grant-runner.js';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const approved = 'console.log("first")\n';
const threadRow = (roomId = 'room') => ({
  grantId: 'thread-grant',
  workspaceId: 'workspace',
  roomId,
  kind: 'command',
  target: 'node smoke.js',
  status: 'approved',
  requestedBy: 'owner',
  scope: 'thread',
  script: {
    path: 'smoke.js', contents: approved, bytes: approved.length,
    sha256: createHash('sha256').update(approved).digest('hex'),
  },
});

async function setup(grants: unknown[]) {
  const root = await mkdtemp(join(tmpdir(), 'grant-thread-'));
  roots.push(root);
  const made = new GrantCommandRunner({
    agentId: 'agent',
    env: { PATH: process.env.PATH, HOME: root },
    resolveSecret: async () => 'secret-value',
    api: {
      execute: async (operation: string) => (operation === 'listTurnAgentGrants' || operation === 'listAgentGrantRequests' ? { grants } : {}),
    } as never,
  });
  made.register('room', {
    workspaceId: 'workspace',
    cwd: root,
    turn: () => ({ requestId: 'request' }),
    writePolicy: () => ({ surface: 'corner' }),
  } as never);
  return { root, runner: made };
}

// Reproduction thread-grant-1, run side: retries changed both argv and script bytes.
it('runs changed argv and edited scripts under a "This thread" approval', async () => {
  const { root, runner } = await setup([threadRow()]);
  await writeFile(join(root, 'smoke.js'), 'console.log("edited")\n');
  expect(await runner.run({ roomId: 'room', argv: ['node', 'smoke.js', '--appimage'] }))
    .toMatchObject({ exitCode: 0, output: 'edited\n' });
  await writeFile(join(root, 'smoke2.js'), 'console.log("second script")\n');
  expect(await runner.run({ roomId: 'room', argv: ['node', 'smoke2.js'] }))
    .toMatchObject({ exitCode: 0, output: 'second script\n' });
});

it('prefers the thread approval over an exact approval whose script changed', async () => {
  const exact = { ...threadRow(), grantId: 'exact', scope: undefined };
  const { root, runner } = await setup([exact, threadRow()]);
  await writeFile(join(root, 'smoke.js'), 'console.log("edited")\n');
  expect(await runner.run({ roomId: 'room', argv: ['node', 'smoke.js'] }))
    .toMatchObject({ exitCode: 0, output: 'edited\n' });
});

it('never passes a secret, reads a credential file, or crosses rooms on a thread approval alone', async () => {
  const { runner } = await setup([threadRow()]);
  await expect(runner.run({ roomId: 'room', argv: ['node', '-v'], secrets: ['FLY_TOKEN'] }))
    .rejects.toThrow(/FLY_TOKEN/);
  await expect(runner.run({ roomId: 'room', argv: ['cat', '.env'] }))
    .rejects.toThrow('no approved command grant matches');
  const elsewhere = await setup([threadRow('other-room')]);
  await expect(elsewhere.runner.run({ roomId: 'room', argv: ['node', '-v'] }))
    .rejects.toThrow('no approved command grant matches');
});

// Reproduction chat-card-1, run side: an "Allow on <machine>" row reaches every room of its workspace.
const machineRow = (workspaceId = 'workspace') => ({ ...threadRow('approved-in-chat'), grantId: 'machine-grant', workspaceId, scope: 'machine' });

it('runs edited scripts and new commands in another room under an "Allow on <machine>" approval', async () => {
  const { root, runner } = await setup([machineRow()]);
  await writeFile(join(root, 'smoke.js'), 'console.log("edited")\n');
  expect(await runner.run({ roomId: 'room', argv: ['node', 'smoke.js', '--sweep'] }))
    .toMatchObject({ exitCode: 0, output: 'edited\n' });
  expect(await runner.run({ roomId: 'room', argv: ['node', '-e', 'console.log("new command")'] }))
    .toMatchObject({ exitCode: 0, output: 'new command\n' });
});

it('never passes a secret or reads a credential file on a machine approval alone, but runs in any workspace', async () => {
  const { runner } = await setup([machineRow()]);
  await expect(runner.run({ roomId: 'room', argv: ['node', '-v'], secrets: ['FLY_TOKEN'] }))
    .rejects.toThrow('no approved command grant matches');

  await expect(runner.run({ roomId: 'room', argv: ['cat', '.env'] }))
    .rejects.toThrow('no approved command grant matches');
  // Always covers every chat and thread on that machine, in any workspace (the server lists it only for its requester's turn).
  const elsewhere = await setup([machineRow('other-workspace')]);
  expect(await elsewhere.runner.run({ roomId: 'room', argv: ['node', '-v'] })).toMatchObject({ exitCode: 0 });
});

// The same approved secret: a thread approval still runs the command with it, a machine approval never does.
it('passes an approved named secret under a thread approval but not under a machine approval', async () => {
  const secretGrant = { grantId: 'secret-1', workspaceId: 'workspace', roomId: 'room', kind: 'secret', target: 'FLY_TOKEN',
    status: 'approved', requestedBy: 'owner' };
  const argv = ['node', '-v'];
  const thread = await setup([threadRow(), secretGrant]);
  expect(await thread.runner.run({ roomId: 'room', argv, secrets: ['FLY_TOKEN'] }))
    .toMatchObject({ exitCode: 0 });
  const machine = await setup([machineRow(), secretGrant]);
  await expect(machine.runner.run({ roomId: 'room', argv, secrets: ['FLY_TOKEN'] }))
    .rejects.toThrow('no approved command grant matches');
});
