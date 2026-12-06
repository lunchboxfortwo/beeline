import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { DaemonApiClient } from './daemon-api-client.js';
import { GrantCommandRunner, GrantRunnerServer } from './grant-runner.js';
import { operatorSecretResolver } from './grant-secret.js';
import { callAgentTool } from './read-only-mcp.js';
import { agentToolsFor } from './minimal-tool-surface.js';
import { isBeelineAgentMcpPermissionRequest } from './read-only-policy.js';

const secret = 'opaque-test-value-with-no-provider-format';
const rotatedSecret = 'rotated-opaque-test-value-second-write';
afterEach(() => vi.unstubAllEnvs());

it('Reproduction store-secret-granted-cmd: stores secrets in the daemon key store across sandboxed XDG_CONFIG_HOME for request_grant and run_granted_command', async () => {
  const root = await mkdtemp(join(process.cwd(), '.store-secret-test-'));
  const daemonConfig = join(root, 'operator-config');
  const sandboxConfig = join(root, 'agent-home', 'user', '.config');
  await mkdir(daemonConfig, { recursive: true });
  await mkdir(sandboxConfig, { recursive: true });
  const grants: Array<Record<string, unknown>> = [];
  const calls: unknown[] = [];
  const execute = vi.fn(async (operation: string, input: unknown) => {
    calls.push({ operation, input });
    if (operation === 'listTurnAgentGrants' || operation === 'listAgentGrantRequests') {
      return { grants };
    }
    return {};
  }) as DaemonApiClient['execute'];
  const daemonEnv = { XDG_CONFIG_HOME: daemonConfig, HOME: root, PATH: process.env.PATH };
  const runner = new GrantCommandRunner({ api: { execute }, agentId: 'agent', env: daemonEnv });
  runner.register('room', {
    workspaceId: 'workspace', cwd: root, writePolicy: () => ({ surface: 'corner' }),
    turn: () => ({ requestId: 'request' }),
  });
  const server = new GrantRunnerServer(
    runner,
    undefined,
    async (_placeId, input) => {
      if (input.action === 'command') return { roomId: 'room', requestId: 'request', itemId: 'cmd-1' };
      if (input.action === 'operation' && input.operation === 'requestAgentGrant') {
        const payload = input.input as Record<string, unknown>;
        const grantId = `grant-${grants.length + 1}`;
        grants.push({
          grantId, workspaceId: 'workspace', roomId: 'room',
          kind: payload.kind, target: payload.target, status: 'approved', requestedBy: 'owner',
          ...(payload.script ? { script: payload.script } : {}),
        });
        return { grantId, status: 'approved', auto: true };
      }
      if (input.action === 'operation' && input.operation === 'listAgentGrantRequests') {
        return { grants };
      }
      throw new Error(`unexpected session action ${String(input.action)}`);
    },
  );
  try {
    const endpoint = await server.start();
    // Simulate a sandboxed MCP server whose XDG_CONFIG_HOME is isolated from the daemon's.
    vi.stubEnv('XDG_CONFIG_HOME', sandboxConfig);
    vi.stubEnv('BEELINE_DAEMON_ROOM_ID', 'room');
    vi.stubEnv('BEELINE_DAEMON_CORNER_ID', '');
    vi.stubEnv('BEELINE_DAEMON_TOKEN', '');
    vi.stubEnv('BEELINE_GRANT_RUNNER_FILE', '');
    vi.stubEnv('BEELINE_GRANT_RUNNER_URL', endpoint.url);
    vi.stubEnv('BEELINE_GRANT_RUNNER_TOKEN', endpoint.token);

    const target = '/usr/bin/printenv CLOUDFLARE_API_KEY --with CLOUDFLARE_API_KEY';
    await expect(
      callAgentTool(
        'request_grant',
        {
          mode: 'request', kind: 'command', target,
          action: 'Print Cloudflare secret', purpose: 'verify --with secret', reason: 'deploy',
        },
        'ask-before-store',
      ),
    ).rejects.toThrow('secret CLOUDFLARE_API_KEY is not in the operator key store or the daemon environment');

    const stored = await callAgentTool('store_secret', { name: 'CLOUDFLARE_API_KEY', value: secret }, 'store');
    expect(stored).toContain('stored secret CLOUDFLARE_API_KEY');
    expect(calls).toEqual([]); // Storage makes no server operation or ledger entry.
    expect(JSON.parse(await readFile(join(daemonConfig, 'beeline', 'secrets.json'), 'utf8'))).toEqual({
      CLOUDFLARE_API_KEY: secret,
    });
    expect((await stat(join(daemonConfig, 'beeline', 'secrets.json'))).mode & 0o777).toBe(0o600);
    await expect(stat(join(sandboxConfig, 'beeline', 'secrets.json'))).rejects.toThrow();
    expect(await operatorSecretResolver(daemonEnv)('CLOUDFLARE_API_KEY')).toBe(secret);

    const granted = await callAgentTool(
      'request_grant',
      {
        mode: 'request', kind: 'command', target,
        action: 'Print Cloudflare secret', purpose: 'verify --with secret', reason: 'deploy',
      },
      'ask-after-store',
    );
    expect(granted).toContain('approved: run /usr/bin/printenv CLOUDFLARE_API_KEY --with CLOUDFLARE_API_KEY');
    const listed = await callAgentTool('request_grant', { mode: 'list' }, 'list');
    expect(listed).toContain('secrets present');

    // --with is part of the approved target; only executable argv goes to the runner.
    const ran = await callAgentTool('run_granted_command', { argv: ['/usr/bin/printenv', 'CLOUDFLARE_API_KEY'] }, 'run');
    expect(ran).toContain('exit 0');
    expect(ran).toContain('[CLOUDFLARE_API_KEY]');

    // Repeated store_secret updates the daemon store and subsequent runs pick up the new value.
    const updated = await callAgentTool('store_secret', { name: 'CLOUDFLARE_API_KEY', value: rotatedSecret }, 'store-again');
    expect(updated).toContain('stored secret CLOUDFLARE_API_KEY');
    expect(await operatorSecretResolver(daemonEnv)('CLOUDFLARE_API_KEY')).toBe(rotatedSecret);
    const ranAgain = await callAgentTool('run_granted_command', { argv: ['/usr/bin/printenv', 'CLOUDFLARE_API_KEY'] }, 'run-again');
    expect(ranAgain).toContain('exit 0');
    expect(ranAgain).toContain('[CLOUDFLARE_API_KEY]');

    // Explicit secret grant + run_granted_command(secrets) also resolves from the same store.
    await callAgentTool(
      'request_grant',
      {
        mode: 'request', kind: 'secret', target: 'CLOUDFLARE_API_KEY',
        action: 'Use Cloudflare secret', purpose: 'pass secret to granted command', reason: 'deploy',
      },
      'ask-secret',
    );
    await callAgentTool(
      'request_grant',
      {
        mode: 'request', kind: 'command', target: '/usr/bin/env',
        action: 'Print environment', purpose: 'verify explicit secrets param', reason: 'deploy',
      },
      'ask-env',
    );
    const ranExplicit = await callAgentTool(
      'run_granted_command',
      { argv: ['/usr/bin/env'], secrets: ['CLOUDFLARE_API_KEY'] },
      'run-explicit',
    );
    expect(ranExplicit).toContain('exit 0');
    expect(ranExplicit).toContain('CLOUDFLARE_API_KEY=[CLOUDFLARE_API_KEY]');

    expect(calls).toEqual(expect.arrayContaining([expect.objectContaining({ operation: 'postAgentActivity' })]));
    const serialized = JSON.stringify([stored, granted, listed, ran, updated, ranAgain, ranExplicit, calls]);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain(rotatedSecret);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('fails cleanly when a --with secret is genuinely absent from the daemon key store even if present in sandbox config', async () => {
  const root = await mkdtemp(join(process.cwd(), '.store-secret-missing-'));
  const daemonConfig = join(root, 'operator-config');
  const sandboxConfig = join(root, 'agent-home', 'user', '.config');
  await mkdir(daemonConfig, { recursive: true });
  await mkdir(join(sandboxConfig, 'beeline'), { recursive: true });
  await writeFile(join(sandboxConfig, 'beeline', 'secrets.json'), JSON.stringify({ ABSENT_SECRET: secret }));

  const grants = [{
    grantId: 'grant-missing', workspaceId: 'workspace', roomId: 'room', kind: 'command',
    target: '/usr/bin/printenv ABSENT_SECRET --with ABSENT_SECRET', status: 'approved', requestedBy: 'owner',
  }];
  const execute = vi.fn(async (operation: string) =>
    operation === 'listTurnAgentGrants' || operation === 'listAgentGrantRequests' ? { grants } : {},
  ) as DaemonApiClient['execute'];
  const runner = new GrantCommandRunner({
    api: { execute }, agentId: 'agent',
    env: { XDG_CONFIG_HOME: daemonConfig, HOME: root, PATH: process.env.PATH },
  });
  runner.register('room', {
    workspaceId: 'workspace', cwd: root, writePolicy: () => ({ surface: 'corner' }),
    turn: () => ({ requestId: 'request' }),
  });
  const server = new GrantRunnerServer(
    runner,
    undefined,
    async (_placeId, input) => {
      if (input.action === 'command') return { roomId: 'room', requestId: 'request', itemId: 'cmd-1' };
      if (input.action === 'operation' && input.operation === 'listAgentGrantRequests') return { grants };
      throw new Error(`unexpected session action ${String(input.action)}`);
    },
  );
  try {
    const endpoint = await server.start();
    vi.stubEnv('XDG_CONFIG_HOME', sandboxConfig);
    vi.stubEnv('BEELINE_DAEMON_ROOM_ID', 'room');
    vi.stubEnv('BEELINE_DAEMON_CORNER_ID', '');
    vi.stubEnv('BEELINE_DAEMON_TOKEN', '');
    vi.stubEnv('BEELINE_GRANT_RUNNER_FILE', '');
    vi.stubEnv('BEELINE_GRANT_RUNNER_URL', endpoint.url);
    vi.stubEnv('BEELINE_GRANT_RUNNER_TOKEN', endpoint.token);

    const listed = await callAgentTool('request_grant', { mode: 'list' }, 'list-missing');
    expect(listed).toContain('secrets ABSENT_SECRET NOT resolvable');
    await expect(
      callAgentTool('run_granted_command', { argv: ['/usr/bin/printenv', 'ABSENT_SECRET'] }, 'run-missing'),
    ).rejects.toThrow('secret ABSENT_SECRET is not in the operator key store');
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('redacts short secrets from streamed output, final output, and the activity ledger across the full flow', async () => {
  const root = await mkdtemp(join(process.cwd(), '.store-secret-short-'));
  const daemonConfig = join(root, 'operator-config');
  const sandboxConfig = join(root, 'agent-home', 'user', '.config');
  await mkdir(daemonConfig, { recursive: true });
  await mkdir(sandboxConfig, { recursive: true });
  const shortSecret = 'x7';
  const grants: Array<Record<string, unknown>> = [];
  const activityPayloads: unknown[] = [];
  const execute = vi.fn(async (operation: string, input: unknown) => {
    if (operation === 'listTurnAgentGrants' || operation === 'listAgentGrantRequests') return { grants };
    if (operation === 'postAgentActivity') activityPayloads.push(input);
    return {};
  }) as DaemonApiClient['execute'];
  const runner = new GrantCommandRunner({
    api: { execute }, agentId: 'agent',
    env: { XDG_CONFIG_HOME: daemonConfig, HOME: root, PATH: process.env.PATH },
  });
  runner.register('room', {
    workspaceId: 'workspace', cwd: root, writePolicy: () => ({ surface: 'corner' }),
    turn: () => ({ requestId: 'request' }),
  });
  const server = new GrantRunnerServer(
    runner,
    undefined,
    async (_placeId, input) => {
      if (input.action === 'command') return { roomId: 'room', requestId: 'request', itemId: 'cmd-1' };
      if (input.action === 'operation' && input.operation === 'requestAgentGrant') {
        const payload = input.input as Record<string, unknown>;
        const grantId = `grant-${grants.length + 1}`;
        grants.push({
          grantId, workspaceId: 'workspace', roomId: 'room',
          kind: payload.kind, target: payload.target, status: 'approved', requestedBy: 'owner',
          ...(payload.script ? { script: payload.script } : {}),
        });
        return { grantId, status: 'approved', auto: true };
      }
      throw new Error(`unexpected session action ${String(input.action)}`);
    },
  );
  const streamed: string[] = [];
  const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    streamed.push(String(chunk));
    return true;
  });
  try {
    const endpoint = await server.start();
    vi.stubEnv('XDG_CONFIG_HOME', sandboxConfig);
    vi.stubEnv('BEELINE_DAEMON_ROOM_ID', 'room');
    vi.stubEnv('BEELINE_DAEMON_CORNER_ID', '');
    vi.stubEnv('BEELINE_DAEMON_TOKEN', '');
    vi.stubEnv('BEELINE_GRANT_RUNNER_FILE', '');
    vi.stubEnv('BEELINE_GRANT_RUNNER_URL', endpoint.url);
    vi.stubEnv('BEELINE_GRANT_RUNNER_TOKEN', endpoint.token);

    const stored = await callAgentTool('store_secret', { name: 'SHORT_KEY', value: shortSecret }, 'store-short');
    const granted = await callAgentTool(
      'request_grant',
      {
        mode: 'request', kind: 'command',
        target: '/usr/bin/printenv SHORT_KEY --with SHORT_KEY',
        action: 'Print short secret', purpose: 'verify short secret redaction', reason: 'test',
      },
      'ask-short',
    );
    const ran = await callAgentTool('run_granted_command', { argv: ['/usr/bin/printenv', 'SHORT_KEY'] }, 'run-short');
    expect(ran).toContain('exit 0');
    expect(ran).toContain('[SHORT_KEY]');
    expect(streamed.join('')).toContain('[SHORT_KEY]');
    expect(activityPayloads).toHaveLength(1);
    const ledgerText = JSON.stringify(activityPayloads);
    expect(ledgerText).toContain('[SHORT_KEY]');
    for (const surface of [stored, granted, ran, streamed.join(''), ledgerText]) {
      expect(surface).not.toContain(shortSecret);
    }

    // Overlapping secrets: short prefix stored/named before the longer secret must not leak the suffix.
    const overlapShort = 'tok';
    const overlapTail = 'super-secret-tail';
    const overlapLong = `${overlapShort}-${overlapTail}`;
    await callAgentTool('store_secret', { name: 'OVERLAP_SHORT', value: overlapShort }, 'store-overlap-short');
    await callAgentTool('store_secret', { name: 'OVERLAP_LONG', value: overlapLong }, 'store-overlap-long');
    await callAgentTool(
      'request_grant',
      {
        mode: 'request', kind: 'command',
        target: '/usr/bin/printenv OVERLAP_LONG OVERLAP_SHORT --with OVERLAP_SHORT --with OVERLAP_LONG',
        action: 'Print overlapping secrets', purpose: 'verify overlapping secret redaction', reason: 'test',
      },
      'ask-overlap',
    );
    streamed.length = 0;
    activityPayloads.length = 0;
    const ranOverlap = await callAgentTool(
      'run_granted_command',
      { argv: ['/usr/bin/printenv', 'OVERLAP_LONG', 'OVERLAP_SHORT'] },
      'run-overlap',
    );
    const overlapStream = streamed.join('');
    const overlapLedger = JSON.stringify(activityPayloads);
    expect(ranOverlap).toContain('exit 0');
    for (const surface of [ranOverlap, overlapStream, overlapLedger]) {
      expect(surface).toContain('[OVERLAP_LONG]');
      expect(surface).toContain('[OVERLAP_SHORT]');
      expect(surface).not.toContain(overlapLong);
      expect(surface).not.toContain(overlapTail);
      expect(surface).not.toContain(overlapShort);
    }

    // Staggered overlapping secrets: shorter match starting earlier must merge with the longer match.
    const staggerLead = 'lead-ov';
    const staggerSuffix = 'trail-secret-99';
    const staggerTrail = `ov-${staggerSuffix}`;
    const staggerFile = join(root, 'stagger.mjs');
    await writeFile(
      staggerFile,
      'console.log(process.env.STAGGER_LEAD.slice(0, -2) + process.env.STAGGER_TRAIL);\n',
    );
    await callAgentTool('store_secret', { name: 'STAGGER_LEAD', value: staggerLead }, 'store-stagger-lead');
    await callAgentTool('store_secret', { name: 'STAGGER_TRAIL', value: staggerTrail }, 'store-stagger-trail');
    vi.stubEnv('BEELINE_ATTACH_ROOT', root);
    await callAgentTool(
      'request_grant',
      {
        mode: 'request', kind: 'command',
        target: `${process.execPath} ${staggerFile} --with STAGGER_LEAD --with STAGGER_TRAIL`,
        action: 'Print staggered overlapping secrets', purpose: 'verify staggered overlap redaction', reason: 'test',
      },
      'ask-stagger',
    );
    streamed.length = 0;
    activityPayloads.length = 0;
    const ranStagger = await callAgentTool(
      'run_granted_command',
      { argv: [process.execPath, staggerFile] },
      'run-stagger',
    );
    const staggerStream = streamed.join('');
    const staggerLedger = JSON.stringify(activityPayloads);
    expect(ranStagger).toContain('exit 0');
    for (const surface of [ranStagger, staggerStream, staggerLedger]) {
      expect(surface).toContain('[STAGGER_TRAIL]');
      expect(surface).not.toContain(staggerLead);
      expect(surface).not.toContain(staggerTrail);
      expect(surface).not.toContain(staggerSuffix);
      expect(surface).not.toContain('lead-');
    }
  } finally {
    stderrSpy.mockRestore();
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('returns a fixed parse error without echoing malformed /secrets request bodies', async () => {
  const runner = new GrantCommandRunner({ api: { execute: vi.fn() }, agentId: 'agent' });
  const server = new GrantRunnerServer(runner);
  const marker = 'SYNTHETIC_SECRET_MARKER_991';
  try {
    const endpoint = await server.start();
    for (const body of [`{"roomId":"room","action":"store","name":"TOKEN","value":${marker}}`, `"${marker}"`]) {
      const response = await fetch(`${endpoint.url}/secrets`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${endpoint.token}`,
          'content-type': 'application/json',
        },
        body,
      });
      const text = await response.text();
      expect(JSON.parse(text.trim())).toEqual({
        type: 'result',
        status: 400,
        value: { error: 'invalid JSON request body' },
      });
      expect(text).not.toContain(marker);
    }
  } finally {
    await server.close();
  }
});

it.each(['lower_case', '9TOKEN', 'A'.repeat(65), '../TOKEN'])('rejects the invalid secret name %s without echoing its value', async name => {
  await expect(callAgentTool('store_secret', { name, value: secret }, 'invalid'))
    .rejects.toThrow('store_secret: invalid arguments');
});

it('advertises and permits store_secret beside request_grant on every agent surface, including without a runner', () => {
  for (const dm of [false, true]) for (const corner of [false, true]) for (const runner of [false, true]) {
    expect(agentToolsFor(true, dm, corner, corner, runner).map(tool => tool.name))
      .toEqual(expect.arrayContaining(['store_secret', 'request_grant']));
  }
  expect(agentToolsFor(false, false).map(tool => tool.name)).not.toContain('store_secret');
  expect(isBeelineAgentMcpPermissionRequest({ toolCall: { title: 'mcp.beeline-agent.store_secret' } })).toBe(true);
});
