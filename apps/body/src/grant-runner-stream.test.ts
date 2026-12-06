import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { parseCommandGrantTarget } from '@beeline/api-contract/agent-grants';
import { GrantCommandRunner, GrantRunnerServer } from './grant-runner.js';
import { runGrantedCommand } from './read-only-mcp-open-poll.js';
import { readGrantScript } from './read-only-mcp-agent-grant-deps.js';
import { roomReplySteps } from './room-turn-steps.js';
import { sessionCommandContext, sessionToolRequest } from './session-tool-connection.js';
import type { GrantOutputLine } from './grant-runner-output.js';
import { boundToolResult, CheckoutPreparationError } from './tool-output-budget.js';

afterEach(() => vi.unstubAllEnvs());

it('lets only the current reset generation read the live command for a place', async () => {
  let resetId: string | undefined;
  const context = { roomId: 'place', requestId: 'owed' };
  const server = new GrantRunnerServer(
    {} as GrantCommandRunner,
    undefined,
    async () => context,
    (placeId, observedReset) => placeId === 'place' && observedReset === resetId,
  );
  const endpoint = await server.start();
  const environment = { BEELINE_GRANT_RUNNER_URL: endpoint.url, BEELINE_GRANT_RUNNER_TOKEN: endpoint.token };
  try {
    await expect(sessionCommandContext(undefined, 'place', environment)).resolves.toEqual(context);
    resetId = 'a'.repeat(64);
    await expect(sessionCommandContext(undefined, 'place', environment)).rejects.toThrow('this daemon is not serving that chat');
    await expect(sessionCommandContext(undefined, 'place', { ...environment, BEELINE_PLACE_RESET_ID: resetId }))
      .resolves.toEqual(context);
  } finally {
    await server.close();
  }
});

it.each(['single-line-secret', 'ABCD\nxy', 'x7', 'trailing-blank-secret\n\n'])(
  'streams redacted command output before exit and preserves the result (%s)',
  async (secret) => {
    const root = await mkdtemp(join(tmpdir(), 'beeline-command-stream-'));
    const script = `const fs=require('node:fs');const bytes=Buffer.from('🐝 '+process.env.TOKEN+'\\n');
let finished=false;const watcher=fs.watch(${JSON.stringify(root)},(_event,name)=>{if(name==='release'&&!finished){
  finished=true;watcher.close();process.stdout.write(bytes.subarray(2));process.stderr.write('done\\n');process.exitCode=7;
}});process.stdout.write(bytes.subarray(0,2));process.stderr.write('waiting\\n');`;
    const argv = ['node', '-e', script];
    // A JSON command target carries no secrets; the run requests TOKEN under its own live secret grant.
    const target = JSON.stringify({ argv });
    const grant = {
      grantId: 'approved',
      workspaceId: 'workspace',
      kind: 'command',
      target,
      status: 'approved',
      requestedBy: 'owner',
      script: readGrantScript(parseCommandGrantTarget(target), {
        roomId: 'room',
        scriptRoots: [root],
        scriptEnv: { PATH: process.env.PATH },
        execute: async () => ({}),
      }),
    };
    const secretGrant = {
      grantId: 'secret',
      workspaceId: 'workspace',
      roomId: 'room',
      kind: 'secret',
      target: 'TOKEN',
      status: 'approved',
      requestedBy: 'owner',
    };
    const execute = vi.fn(async (name: string, _input: unknown) =>
      name === 'listTurnAgentGrants' ? { grants: [grant, secretGrant] } : {},
    );
    const runner = new GrantCommandRunner({
      agentId: 'agent',
      env: { PATH: process.env.PATH, HOME: root },
      resolveSecret: async () => secret,
      api: { execute } as never,
    });
    runner.register('room', {
      workspaceId: 'workspace',
      cwd: root,
      turn: () => ({ requestId: 'request' }),
      writePolicy: () => ({ surface: 'corner' }),
    });
    const server = new GrantRunnerServer(runner);
    const endpoint = await server.start();
    vi.stubEnv('BEELINE_GRANT_RUNNER_FILE', '');
    vi.stubEnv('BEELINE_GRANT_RUNNER_URL', endpoint.url);
    vi.stubEnv('BEELINE_GRANT_RUNNER_TOKEN', endpoint.token);
    const lines: GrantOutputLine[] = [];
    let progress!: () => void;
    const progressing = new Promise<void>((done) => {
      progress = done;
    });
    let settled = false;
    const work = sessionToolRequest(
      '/run',
      { roomId: 'room', argv, secrets: ['TOKEN'] },
      (line) => {
        lines.push(line);
        if (line.text === 'waiting\n') progress();
      },
    ).then((value) => {
      settled = true;
      return value;
    });
    try {
      await progressing;
      expect(settled).toBe(false);
      expect(lines).toEqual([{ stream: 'stderr', text: 'waiting\n' }]);
      await writeFile(join(root, 'release'), '');
      expect(await work).toMatchObject({
        grantId: 'approved',
        exitCode: 7,
        timedOut: false,
        output: '🐝 [TOKEN]\n\nwaiting\ndone\n',
      });
      expect(execute).toHaveBeenCalledWith('postAgentActivity', expect.objectContaining({
        activity: [expect.objectContaining({ status: 'exit 7', exitCode: 7 })],
      }));
      expect(lines.map((line) => line.text).join('')).toContain('🐝 [TOKEN]');
      expect(lines.map((line) => line.text).join('')).not.toContain('�');
      for (const part of secret.split('\n').filter(Boolean))
        expect(lines.map((line) => line.text).join('')).not.toContain(part);
    } finally {
      await writeFile(join(root, 'release'), '');
      await work.catch(() => undefined);
      await server.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('records signal termination when a granted command is cancelled after producing output', async () => {
  const root = await mkdtemp(join(tmpdir(), 'beeline-grant-cancel-'));
  const argv = ['node', '-e', "console.log('started'); setInterval(() => {}, 1000);"];
  const target = JSON.stringify({ argv });
  const env = { PATH: process.env.PATH, HOME: root };
  const grant = {
    grantId: 'approved',
    workspaceId: 'workspace',
    kind: 'command',
    target,
    status: 'approved',
    requestedBy: 'owner',
    script: readGrantScript(parseCommandGrantTarget(target), {
      roomId: 'room',
      scriptRoots: [root],
      scriptEnv: env,
      execute: async () => ({}),
    }),
  };
  const execute = vi.fn(async (name: string, _input: unknown) =>
    name === 'listTurnAgentGrants' ? { grants: [grant] } : {},
  );
  const runner = new GrantCommandRunner({ agentId: 'agent', env, api: { execute } as never, timeoutMs: 2000 });
  runner.register('room', {
    workspaceId: 'workspace',
    cwd: root,
    turn: () => ({ requestId: 'request' }),
    writePolicy: () => ({ surface: 'corner' }),
  });
  try {
    const text = await runGrantedCommand({ argv }, {
      roomId: 'room',
      run: async (input) => ({ ...await runner.run(input, ({ text: line }) => {
        if (line === 'started\n') runner.cancel('room');
      }) }),
    });
    const rows = roomReplySteps([{ kind: 'tool', call: {
      title: 'mcp.beeline-agent.run_granted_command', status: 'completed', content: [{ type: 'text', text }],
    } }]);
    expect.soft(text).toBe('ran under grant approved: signalled (SIGKILL)\nstarted\n');
    expect.soft(rows[0]).toMatchObject({ status: 'signalled (SIGKILL)', output: text.trimEnd() });
    expect(execute).toHaveBeenCalledWith('postAgentActivity', expect.objectContaining({
      activity: [expect.objectContaining({ status: 'signalled (SIGKILL)', output: 'started\n' })],
    }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('runs an approved Room command when the legacy mount is denied', async () => {
  const root = await mkdtemp(join(tmpdir(), 'beeline-grant-mounts-'));
  const bwrapPath = join(root, 'legacy-bwrap');
  const ambientFile = join(root, 'ambient-file');
  const createdAfterPlan = join(root, 'new-file');
  const missing = join(root, 'missing-dir');
  const script = `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    assert.equal(fs.lstatSync(${JSON.stringify(ambientFile)}).isCharacterDevice(), true);
    assert.equal(fs.lstatSync(${JSON.stringify(createdAfterPlan)}).isCharacterDevice(), true);
    assert.equal(fs.existsSync(${JSON.stringify(missing)}), false);
    console.log('approved command ran');
  `;
  const argv = ['node', '-e', script];
  const target = JSON.stringify({ argv });
  const env = { PATH: process.env.PATH, HOME: root };
  const grant = {
    grantId: 'approved',
    workspaceId: 'workspace',
    kind: 'command',
    target,
    status: 'approved',
    requestedBy: 'owner',
    script: readGrantScript(parseCommandGrantTarget(target), {
      roomId: 'room',
      scriptRoots: [root],
      scriptEnv: env,
      execute: async () => ({}),
    }),
  };
  const runner = new GrantCommandRunner({
    agentId: 'agent',
    env,
    api: {
      execute: async (name: string) => name === 'listTurnAgentGrants' ? { grants: [grant] } : {},
    } as never,
  });
  runner.register('room', {
    workspaceId: 'workspace',
    cwd: root,
    turn: () => ({ requestId: 'request' }),
    writePolicy: () => ({
      surface: 'room',
      bwrapPath,
      maskPaths: [
        { path: ambientFile, kind: 'file' },
        { path: createdAfterPlan, kind: 'dir', create: true },
        { path: missing, kind: 'dir', create: true },
      ],
    }),
  });
  const server = new GrantRunnerServer(runner);
  try {
    await writeFile(bwrapPath, [
      '#!/bin/sh',
      'if [ "$1" = "--help" ]; then echo "legacy bubblewrap"; exit 0; fi',
      'for arg do',
      '  if [ "$arg" = "beeline-mountpoints" ]; then',
      '    echo "mount: /dev/shm/beeline-masks/0/lower: permission denied" >&2',
      '    exit 32',
      '  fi',
      'done',
      'exec bwrap "$@"',
    ].join('\n'), { mode: 0o755 });
    await writeFile(ambientFile, 'synthetic credential');
    await writeFile(createdAfterPlan, 'synthetic credential');
    const endpoint = await server.start();
    const outcome = await sessionToolRequest('/run', { roomId: 'room', argv }, undefined, {
      BEELINE_GRANT_RUNNER_URL: endpoint.url,
      BEELINE_GRANT_RUNNER_TOKEN: endpoint.token,
    });
    expect(outcome).toMatchObject({
      grantId: 'approved',
      exitCode: 0,
      output: expect.stringMatching(/^approved command ran\s*$/),
    });
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['/session', '/workspace'])(
  'sends response headers while %s work is still pending',
  async (route) => {
    let release!: () => void;
    const pending = new Promise<void>((done) => {
      release = done;
    });
    const server = new GrantRunnerServer(
      {} as GrantCommandRunner,
      async () => {
        await pending;
        return 'ready';
      },
      async () => {
        await pending;
        return { ready: true };
      },
    );
    const endpoint = await server.start();
    try {
      const response = await fetch(`${endpoint.url}${route}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${endpoint.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ placeId: 'place' }),
      });
      expect(response.headers.get('content-type')).toBe('application/x-ndjson');
      release();
      expect(JSON.parse((await response.text()).trim())).toEqual({
        type: 'result',
        status: 200,
        value: route === '/workspace' ? { text: 'ready' } : { ready: true },
      });
    } finally {
      release();
      await server.close();
    }
  },
);

it.each(['setup', 'lookup'])('keeps workspace %s failures readable', async (failure) => {
  const path = join('/work', ...Array(17).fill('x'.repeat(194)), 'example');
  const checkout = `Checkout at ${path} on branch feature/example (target main) is not ready. HEAD is ${'a'.repeat(40)}.`;
  const diagnostic = 'Dependency setup failed. 🐝\n'.repeat(2_000);
  const server = new GrantRunnerServer({} as GrantCommandRunner, async () => {
    if (failure === 'setup') throw new CheckoutPreparationError(`${checkout}\nDependency setup failed.`);
    throw new Error(diagnostic);
  });
  const endpoint = await server.start();
  try {
    const { text } = await sessionToolRequest('/workspace', { placeId: 'place' }, undefined, {
      BEELINE_GRANT_RUNNER_URL: endpoint.url, BEELINE_GRANT_RUNNER_TOKEN: endpoint.token,
    }) as { text: string };
    const result = { content: [{ type: 'text', text }] };
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(32_768);
    expect(await boundToolResult(result)).toBe(result);
    expect(text).toContain('Dependency setup failed.');
    expect(text).toContain(failure === 'setup' ? checkout : '[truncated]');
  } finally {
    await server.close();
  }
});
