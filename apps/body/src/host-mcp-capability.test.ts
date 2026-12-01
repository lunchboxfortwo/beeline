import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BodyConfig } from './config.js';
import type { DaemonApiClient } from './daemon-api-client.js';
import { GrantCommandRunner, GrantRunnerServer, type HostMcpCapability } from './grant-runner.js';
import { beelineAgentMcpServer } from './room-session.js';
import { sessionToolRequest } from './session-tool-connection.js';

const servers: GrantRunnerServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

describe('capability-bound host MCP endpoint', () => {
  it('strips BEELINE_DAEMON_TOKEN from beelineAgentMcpServer child environments', () => {
    const api = {
      connection: () => ({
        baseUrl: 'https://beeline.test',
        daemonToken: 'bdt_secret_token_must_never_leak',
        agentId: 'agent-1',
        helperVersion: 'v1.0.0',
      }),
    } as unknown as DaemonApiClient;
    const config = {
      readonlyMcpCommand: 'node',
      readonlyMcpArgs: ['mcp.js'],
    } as BodyConfig;

    const wire = beelineAgentMcpServer(config, api, {
      roomId: 'room-1',
      workspaceId: 'ws-1',
      cornerId: 'corner-1',
      repositoryBacked: true,
      grantRunnerFile: '/tmp/place/session-capability.json',
    });

    const envMap = Object.fromEntries((wire.env ?? []).map((entry) => [entry.name, entry.value]));
    expect(envMap.BEELINE_DAEMON_TOKEN).toBeUndefined();
    expect(JSON.stringify(wire)).not.toContain('bdt_secret_token_must_never_leak');
    expect(envMap.BEELINE_GRANT_RUNNER_FILE).toBe('/tmp/place/session-capability.json');
    expect(envMap.BEELINE_DAEMON_AGENT_ID).toBe('agent-1');
  });

  it('binds capabilities to (agentId, placeId, role, invocationId) and rejects spoofed, cross-place, or revoked calls', async () => {
    const runner = new GrantCommandRunner({
      api: { execute: vi.fn() },
      agentId: 'agent-1',
    });
    const observed: Array<{ placeId: string; capability?: HostMcpCapability }> = [];
    const server = new GrantRunnerServer(
      runner,
      async (placeId) => `/checkout/${placeId}`,
      async (placeId, _input, capability) => {
        observed.push({ placeId, capability });
        return { ok: true, placeId, invocationId: capability?.invocationId };
      },
      undefined,
      { requireCapability: true },
    );
    servers.push(server);
    const root = await server.start();

    // Daemon-wide server token is rejected in capability mode.
    await expect(
      sessionToolRequest(
        '/session',
        { placeId: 'place-a', action: 'operation', operation: 'listRooms', input: {} },
        undefined,
        { BEELINE_GRANT_RUNNER_URL: root.url, BEELINE_GRANT_RUNNER_TOKEN: root.token },
      ),
    ).rejects.toThrow('capability expired or revoked');

    const cap1 = server.mintCapability({
      agentId: 'agent-1',
      placeId: 'place-a',
      role: 'corner',
      invocationId: 'inv-1',
      requestId: 'req-1',
      resetId: 'reset-1',
    });
    const env1 = {
      BEELINE_GRANT_RUNNER_URL: cap1.url,
      BEELINE_GRANT_RUNNER_TOKEN: cap1.token,
      BEELINE_PLACE_RESET_ID: 'reset-1',
    };

    // Valid call succeeds with host-derived capability metadata.
    await expect(
      sessionToolRequest(
        '/session',
        {
          placeId: 'place-a',
          invocationId: 'inv-1',
          action: 'operation',
          operation: 'listRooms',
          input: { agentId: 'agent-1' },
        },
        undefined,
        env1,
      ),
    ).resolves.toEqual({ ok: true, placeId: 'place-a', invocationId: 'inv-1' });
    expect(observed[0]?.capability).toMatchObject({
      agentId: 'agent-1',
      placeId: 'place-a',
      role: 'corner',
      invocationId: 'inv-1',
      requestId: 'req-1',
      resetId: 'reset-1',
    });

    // Cross-place spoof is rejected.
    await expect(
      sessionToolRequest(
        '/session',
        { placeId: 'place-b', action: 'operation', operation: 'listRooms', input: {} },
        undefined,
        env1,
      ),
    ).rejects.toThrow('capability is bound to another place');

    // Spoofed invocationId is rejected.
    await expect(
      sessionToolRequest(
        '/session',
        { placeId: 'place-a', invocationId: 'inv-spoofed', action: 'operation', operation: 'listRooms', input: {} },
        undefined,
        env1,
      ),
    ).rejects.toThrow('capability invocation mismatch');

    // Spoofed agentId is rejected.
    await expect(
      sessionToolRequest(
        '/session',
        { placeId: 'place-a', action: 'operation', operation: 'listRooms', input: { agentId: 'agent-other' } },
        undefined,
        env1,
      ),
    ).rejects.toThrow('capability agent mismatch');

    // Reset mismatch is rejected.
    await expect(
      sessionToolRequest(
        '/session',
        { placeId: 'place-a', action: 'operation', operation: 'listRooms', input: {} },
        undefined,
        { ...env1, BEELINE_PLACE_RESET_ID: 'reset-2' },
      ),
    ).rejects.toThrow('session reset revoked capability');

    // Minting a replacement invocation immediately revokes the prior one.
    const cap2 = server.mintCapability({
      agentId: 'agent-1',
      placeId: 'place-a',
      role: 'reviewer',
      invocationId: 'inv-2',
      requestId: 'req-2',
      resetId: 'reset-1',
    });
    await expect(
      sessionToolRequest(
        '/session',
        { placeId: 'place-a', action: 'operation', operation: 'listRooms', input: {} },
        undefined,
        env1,
      ),
    ).rejects.toThrow('capability expired or revoked');

    // Replacement succeeds until explicitly revoked.
    await expect(
      sessionToolRequest(
        '/session',
        { placeId: 'place-a', invocationId: 'inv-2', action: 'operation', operation: 'listRooms', input: {} },
        undefined,
        { BEELINE_GRANT_RUNNER_URL: cap2.url, BEELINE_GRANT_RUNNER_TOKEN: cap2.token, BEELINE_PLACE_RESET_ID: 'reset-1' },
      ),
    ).resolves.toEqual({ ok: true, placeId: 'place-a', invocationId: 'inv-2' });

    server.revokeCapability('place-a', 'inv-2');
    await expect(
      sessionToolRequest(
        '/session',
        { placeId: 'place-a', invocationId: 'inv-2', action: 'operation', operation: 'listRooms', input: {} },
        undefined,
        { BEELINE_GRANT_RUNNER_URL: cap2.url, BEELINE_GRANT_RUNNER_TOKEN: cap2.token, BEELINE_PLACE_RESET_ID: 'reset-1' },
      ),
    ).rejects.toThrow('capability expired or revoked');
  });
});
