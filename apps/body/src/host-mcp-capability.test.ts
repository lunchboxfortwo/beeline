import type { AgentCommand } from '@beeline/api-contract/daemon';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentRunner } from './agent-runner.js';
import type { BodyConfig } from './config.js';
import type { DaemonApiClient } from './daemon-api-client.js';
import { GrantCommandRunner, GrantRunnerServer, type HostMcpCapability } from './grant-runner.js';
import { authorizeHostBrowserShare, authorizeHostMcpOperation } from './host-mcp-authority.js';
import { beelineAgentMcpServer } from './room-session.js';
import { identityFromKey, type AgentRuntimeRecord } from './runtime.js';
import { sessionToolRequest } from './session-tool-connection.js';

const mockPlaceState = vi.hoisted(() => ({
  deliver: vi.fn(),
  configuration: { isReviewer: false } as { isReviewer: boolean } | undefined,
}));
vi.mock('./place-session.js', () => ({
  PlaceSession: class {
    alive = false;
    current?: AgentCommand;
    currentInvocation?: { id: string; requestId: string };
    resources = {
      context: {
        get configuration() {
          return mockPlaceState.configuration;
        },
      },
      refresh: vi.fn(),
      refreshConfiguration: vi.fn(),
      receiveCommand() {},
    };
    async start() { this.alive = true; }
    command(requestId?: string) {
      return !requestId || this.current?.turnRequestId === requestId ? this.current : undefined;
    }
    async deliver(item: AgentCommand, _batch: readonly AgentCommand[], invocation: { id: string; requestId: string }) {
      this.current = item;
      this.currentInvocation = invocation;
      try { return await mockPlaceState.deliver(item, invocation); }
      finally { this.current = undefined; this.currentInvocation = undefined; }
    }
    async stop() { this.alive = false; }
    async dispose() { await this.stop(); }
    retire() { void this.stop(); }
    cancel() {}
    configurationChanged() {}
    grantPlace() { return {}; }
  },
}));

const servers: GrantRunnerServer[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  mockPlaceState.configuration = { isReviewer: false };
  mockPlaceState.deliver.mockReset();
  for (const server of servers.splice(0)) await server.close();
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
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

    const cap1 = server.bindCapability({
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

    // A stale or unknown turn id is served as the bound turn.
    await expect(
      sessionToolRequest(
        '/session',
        { placeId: 'place-a', invocationId: 'inv-stale', action: 'operation', operation: 'listRooms', input: {} },
        undefined,
        env1,
      ),
    ).resolves.toEqual({ ok: true, placeId: 'place-a', invocationId: 'inv-1' });

    // Spoofed agentId is rejected.
    await expect(
      sessionToolRequest(
        '/session',
        { placeId: 'place-a', invocationId: 'inv-1', action: 'operation', operation: 'listRooms', input: { agentId: 'agent-other' } },
        undefined,
        env1,
      ),
    ).rejects.toThrow('capability agent mismatch');

    // Reset mismatch is rejected.
    await expect(
      sessionToolRequest(
        '/session',
        { placeId: 'place-a', invocationId: 'inv-1', action: 'operation', operation: 'listRooms', input: {} },
        undefined,
        { ...env1, BEELINE_PLACE_RESET_ID: 'reset-2' },
      ),
    ).rejects.toThrow('session reset revoked capability');

    const call = (env: NodeJS.ProcessEnv, extra: Record<string, unknown> = {}) =>
      sessionToolRequest(
        '/session',
        { placeId: 'place-a', ...extra, action: 'operation', operation: 'listRooms', input: {} },
        undefined,
        env,
      );

    // A call naming no turn is served as the bound turn.
    await expect(call(env1)).resolves.toMatchObject({ invocationId: 'inv-1' });

    // A person stops the turn: the place keeps its key, but the key acts for no turn.
    server.unbindCapability('place-a', 'inv-1');
    await expect(call(env1, { invocationId: 'inv-1' })).rejects.toThrow('capability expired or revoked');

    // The next turn rebinds the same key to its own invocation.
    const cap2 = server.bindCapability({
      agentId: 'agent-1',
      placeId: 'place-a',
      role: 'reviewer',
      invocationId: 'inv-2',
      requestId: 'req-2',
      resetId: 'reset-1',
    });
    expect(cap2.token).toBe(cap1.token);
    await expect(call(env1, { invocationId: 'inv-2' })).resolves.toEqual({ ok: true, placeId: 'place-a', invocationId: 'inv-2' });
    // A delayed call from the replaced turn, or one naming no turn, acts as the bound turn.
    await expect(call(env1, { invocationId: 'inv-1' })).resolves.toMatchObject({ invocationId: 'inv-2' });
    await expect(call(env1)).resolves.toMatchObject({ invocationId: 'inv-2' });
    // Unbinding a turn that is no longer current leaves the current turn bound.
    server.unbindCapability('place-a', 'inv-1');
    await expect(call(env1, { invocationId: 'inv-2' })).resolves.toMatchObject({ invocationId: 'inv-2' });

    // Another place on the same body gets its own key, which cannot reach place-a.
    const other = server.bindCapability({
      agentId: 'agent-1',
      placeId: 'place-b',
      role: 'room',
      invocationId: 'inv-b',
      requestId: 'req-b',
      resetId: 'reset-1',
    });
    expect(other.token).not.toBe(cap1.token);
    await expect(
      call({ ...env1, BEELINE_GRANT_RUNNER_TOKEN: other.token }, { invocationId: 'inv-b' }),
    ).rejects.toThrow('capability is bound to another place');

    // A session restart revokes the key; the next turn gets a new one.
    server.revokeCapability('place-a');
    await expect(call(env1, { invocationId: 'inv-2' })).rejects.toThrow('capability expired or revoked');
    const cap3 = server.bindCapability({
      agentId: 'agent-1',
      placeId: 'place-a',
      role: 'corner',
      invocationId: 'inv-3',
      requestId: 'req-3',
      resetId: 'reset-1',
    });
    expect(cap3.token).not.toBe(cap1.token);
    await expect(call(env1, { invocationId: 'inv-3' })).rejects.toThrow('capability expired or revoked');
    await expect(
      call({ ...env1, BEELINE_GRANT_RUNNER_TOKEN: cap3.token }, { invocationId: 'inv-3' }),
    ).resolves.toMatchObject({ invocationId: 'inv-3' });
  });

  it('enforces per-tool allowlist, capability role surface, and place/identity payload binding on the host', async () => {
    const executed: Array<{ operation: string; payload: Record<string, unknown>; commandId?: string }> = [];
    const runner = new GrantCommandRunner({ api: { execute: vi.fn() }, agentId: 'agent-1' });
    const server = new GrantRunnerServer(
      runner,
      async (placeId, parentRoomId) => `/checkout/${parentRoomId ?? 'root'}/${placeId}`,
      async (_placeId, input, capability) => {
        if (!capability) throw new Error('missing capability');
        if (input.action === 'startBrowserShare') {
          return authorizeHostBrowserShare(input as Record<string, unknown>, capability);
        }
        const operation = String(input.operation ?? '');
        const authorized = authorizeHostMcpOperation(
          operation,
          input.input,
          capability,
          {
            resetId: capability.resetId,
            resolveCommand: (reqId) =>
              !reqId || reqId === capability.requestId
                ? { id: `cmd-${capability.requestId}`, roomId: capability.placeId, turnRequestId: capability.requestId }
                : undefined,
          },
          typeof input.commandId === 'string' ? input.commandId : undefined,
        );
        executed.push({ operation, payload: authorized.payload, commandId: authorized.commandId });
        return { ok: true, payload: authorized.payload };
      },
      undefined,
      { requireCapability: true },
    );
    servers.push(server);
    await server.start();

    const cornerCap = server.bindCapability({
      agentId: 'agent-1',
      placeId: 'corner-a',
      parentRoomId: 'parent-room',
      role: 'corner',
      invocationId: 'inv-corner',
      requestId: 'req-corner',
      resetId: 'reset-corner',
    });
    const cornerEnv = {
      BEELINE_GRANT_RUNNER_URL: cornerCap.url,
      BEELINE_GRANT_RUNNER_TOKEN: cornerCap.token,
      BEELINE_PLACE_RESET_ID: 'reset-corner',
    };

    // Daemon-control operations are never reachable from a sandboxed child.
    for (const forbidden of ['startAgentTurn', 'getDaemonBootstrap', 'getAgentCommands', 'issueCornerGitHubToken', 'postAgentTurnReceipt']) {
      await expect(
        sessionToolRequest(
          '/session',
          { placeId: 'corner-a', invocationId: 'inv-corner', action: 'operation', operation: forbidden, input: {} },
          undefined,
          cornerEnv,
        ),
      ).rejects.toThrow(`operation ${forbidden} is not permitted on host capability endpoint`);
    }

    // Role surface: corner implementer cannot call reviewer-only approveCornerMerge or operator-only DM tools.
    await expect(
      sessionToolRequest(
        '/session',
        {
          placeId: 'corner-a',
          invocationId: 'inv-corner',
          action: 'operation',
          operation: 'approveCornerMerge',
          input: { cornerId: 'corner-a', headSha: 'a'.repeat(40), text: 'PASS' },
        },
        undefined,
        cornerEnv,
      ),
    ).rejects.toThrow('operation approveCornerMerge is not permitted for capability role corner');

    await expect(
      sessionToolRequest(
        '/session',
        {
          placeId: 'corner-a',
          invocationId: 'inv-corner',
          action: 'operation',
          operation: 'sendOperatorSystemDm',
          input: { recipients: 'all', text: 'spam' },
        },
        undefined,
        cornerEnv,
      ),
    ).rejects.toThrow('operation sendOperatorSystemDm requires operator agent capability');

    // Place, thread and identity binding: foreign roomId/cornerId/parentRoomId are denied.
    await expect(
      sessionToolRequest(
        '/session',
        {
          placeId: 'corner-a',
          invocationId: 'inv-corner',
          action: 'operation',
          operation: 'postRoomMessage',
          input: { roomId: 'other-room', text: 'hijack' },
        },
        undefined,
        cornerEnv,
      ),
    ).rejects.toThrow('operation postRoomMessage is bound to place corner-a');

    await expect(
      sessionToolRequest(
        '/session',
        {
          placeId: 'corner-a',
          invocationId: 'inv-corner',
          action: 'operation',
          operation: 'becomeImplementer',
          input: { cornerId: 'corner-other' },
        },
        undefined,
        cornerEnv,
      ),
    ).rejects.toThrow('operation becomeImplementer is bound to thread corner-a');

    await expect(
      sessionToolRequest(
        '/session',
        {
          placeId: 'corner-a',
          invocationId: 'inv-corner',
          action: 'operation',
          operation: 'postRoomMessage',
          input: { roomId: 'corner-a', requestId: 'req-other', text: 'stale' },
        },
        undefined,
        cornerEnv,
      ),
    ).resolves.toMatchObject({ payload: { requestId: 'req-corner' } });
    // A stale or unknown request or command id is served as the current turn.
    expect(executed.at(-1)?.commandId).toBe('cmd-req-corner');

    await expect(
      sessionToolRequest(
        '/session',
        {
          placeId: 'corner-a',
          invocationId: 'inv-corner',
          action: 'operation',
          operation: 'postRoomMessage',
          commandId: 'cmd-other',
          input: { roomId: 'corner-a', text: 'stale' },
        },
        undefined,
        cornerEnv,
      ),
    ).resolves.toMatchObject({ payload: { requestId: 'req-corner' } });
    expect(executed.at(-1)?.commandId).toBe('cmd-req-corner');

    await expect(
      sessionToolRequest(
        '/workspace',
        { placeId: 'corner-a', invocationId: 'inv-corner', parentRoomId: 'other-parent' },
        undefined,
        cornerEnv,
      ),
    ).rejects.toThrow('capability parent room mismatch');

    await expect(
      sessionToolRequest(
        '/session',
        { placeId: 'corner-a', invocationId: 'inv-corner', action: 'startBrowserShare', roomId: 'other-room', shareId: 's1' },
        undefined,
        cornerEnv,
      ),
    ).rejects.toThrow('browser share is bound to place corner-a');

    // Only the two stale-id calls above reached the daemon.
    expect(executed.map(({ payload }) => payload.text)).toEqual(['stale', 'stale']);

    // Valid corner call stamps host-owned roomId, requestId, and invocation (stripping forged values).
    await expect(
      sessionToolRequest(
        '/session',
        {
          placeId: 'corner-a',
          invocationId: 'inv-corner',
          action: 'operation',
          operation: 'postRoomMessage',
          input: { text: 'legit', invocation: { id: 'forged', requestId: 'forged' } },
        },
        undefined,
        cornerEnv,
      ),
    ).resolves.toMatchObject({
      ok: true,
      payload: {
        roomId: 'corner-a',
        requestId: 'req-corner',
        text: 'legit',
        invocation: { id: 'inv-corner', requestId: 'req-corner' },
      },
    });

    // Switch to reviewer capability: allowed to approve its own thread, denied implementer/mutating ops and cross-thread approval.
    const reviewerCap = server.bindCapability({
      agentId: 'agent-1',
      placeId: 'corner-a',
      parentRoomId: 'parent-room',
      role: 'reviewer',
      invocationId: 'inv-review',
      requestId: 'req-review',
    });
    const reviewerEnv = {
      BEELINE_GRANT_RUNNER_URL: reviewerCap.url,
      BEELINE_GRANT_RUNNER_TOKEN: reviewerCap.token,
    };

    for (const mutatingOp of ['becomeImplementer', 'createCorner', 'reviseCornerBrief', 'archiveCorner', 'walletPay', 'createAgentSchedule']) {
      await expect(
        sessionToolRequest(
          '/session',
          { placeId: 'corner-a', invocationId: 'inv-review', action: 'operation', operation: mutatingOp, input: {} },
          undefined,
          reviewerEnv,
        ),
      ).rejects.toThrow(`operation ${mutatingOp} is not permitted for capability role reviewer`);
    }

    await expect(
      sessionToolRequest(
        '/session',
        { placeId: 'corner-a', invocationId: 'inv-review', action: 'startBrowserShare', shareId: 's1' },
        undefined,
        reviewerEnv,
      ),
    ).rejects.toThrow('browser share is not permitted for capability role reviewer');

    await expect(
      sessionToolRequest(
        '/session',
        {
          placeId: 'corner-a',
          invocationId: 'inv-review',
          action: 'operation',
          operation: 'approveCornerMerge',
          input: { cornerId: 'corner-other', headSha: 'a'.repeat(40), text: 'PASS' },
        },
        undefined,
        reviewerEnv,
      ),
    ).rejects.toThrow('operation approveCornerMerge is bound to thread corner-a');

    await expect(
      sessionToolRequest(
        '/session',
        {
          placeId: 'corner-a',
          invocationId: 'inv-review',
          action: 'operation',
          operation: 'requestAgentGrant',
          input: { roomId: 'other-room', kind: 'host', target: '127.0.0.1:5037', reason: 'Verify on emulator' },
        },
        undefined,
        reviewerEnv,
      ),
    ).rejects.toThrow('operation requestAgentGrant is bound to place corner-a');

    await expect(
      sessionToolRequest(
        '/session',
        {
          placeId: 'corner-a',
          invocationId: 'inv-review',
          action: 'operation',
          operation: 'requestAgentGrant',
          input: { kind: 'host', target: '127.0.0.1:5037', reason: 'Verify on emulator' },
        },
        undefined,
        reviewerEnv,
      ),
    ).resolves.toMatchObject({
      ok: true,
      payload: {
        roomId: 'corner-a',
        requestId: 'req-review',
        kind: 'host',
        target: '127.0.0.1:5037',
      },
    });

    await expect(
      sessionToolRequest(
        '/session',
        {
          placeId: 'corner-a',
          invocationId: 'inv-review',
          action: 'operation',
          operation: 'approveCornerMerge',
          input: { cornerId: 'corner-a', headSha: 'a'.repeat(40), text: 'PASS' },
        },
        undefined,
        reviewerEnv,
      ),
    ).resolves.toMatchObject({
      ok: true,
      payload: {
        roomId: 'corner-a',
        cornerId: 'corner-a',
        requestId: 'req-review',
        invocation: { id: 'inv-review', requestId: 'req-review' },
      },
    });
  });

  it('acts for the turn bound when a request body finishes after a same-key rebind', async () => {
    const sessionSpy = vi.fn(async (_placeId: string, _input: unknown, capability?: HostMcpCapability) => ({
      invocationId: capability?.invocationId, requestId: capability?.requestId,
    }));
    const server = new GrantRunnerServer(
      new GrantCommandRunner({ api: { execute: vi.fn() }, agentId: 'agent-1' }), undefined, sessionSpy, undefined,
      { requireCapability: true });
    servers.push(server);
    await server.start();
    const bind = (n: number) => server.bindCapability(
      { agentId: 'agent-1', placeId: 'place-a', role: 'corner', invocationId: `inv-${n}`, requestId: `req-${n}` });
    const cap = bind(1);
    const serialized = JSON.stringify({ placeId: 'place-a', invocationId: 'inv-1', action: 'operation', operation: 'listRooms', input: {} });
    const frame = await new Promise<{ status: number; value: unknown }>((resolve, reject) => {
      const req = httpRequest(new URL('/session', `${cap.url}/`), {
        method: 'POST', headers: { authorization: `Bearer ${cap.token}`, 'content-type': 'application/json' },
      }, (res) => {
        let chunks = '';
        res.on('data', (chunk) => { chunks += chunk.toString('utf8'); });
        res.on('end', () => { try { resolve(JSON.parse(chunks.trim())); } catch (error) { reject(error); } });
      });
      req.on('error', reject);
      req.write(serialized.slice(0, 8));
      setTimeout(() => {
        expect(bind(2).token).toBe(cap.token);
        req.end(serialized.slice(8));
      }, 25);
    });
    // The call is served once, entirely as turn 2: never turn 1's invocation with turn 2's request.
    expect(frame).toMatchObject({ status: 200, value: { invocationId: 'inv-2', requestId: 'req-2' } });
    expect(sessionSpy).toHaveBeenCalledTimes(1);
  });

  it('revalidates capability immediately before dispatch across /session, /workspace, /secrets, and /run when revoked mid-request', async () => {
    const runner = new GrantCommandRunner({ api: { execute: vi.fn() }, agentId: 'agent-1' });
    const runSpy = vi.spyOn(runner, 'run').mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' } as never);
    const storeSecretSpy = vi.spyOn(runner, 'storeSecret').mockResolvedValue(undefined);
    const hasSecretSpy = vi.spyOn(runner, 'hasSecret').mockResolvedValue(false);
    const workspaceSpy = vi.fn(async () => '/checkout/place-a');
    const sessionSpy = vi.fn(async () => ({ ok: true }));

    const server = new GrantRunnerServer(runner, workspaceSpy, sessionSpy, undefined, { requireCapability: true });
    servers.push(server);
    await server.start();

    const routes: Array<{ path: string; body: Record<string, unknown>; mode: 'revoke' | 'reset' }> = [
      { path: '/session', body: { placeId: 'place-a', invocationId: 'inv-1', action: 'operation', operation: 'listRooms', input: {} }, mode: 'revoke' },
      { path: '/workspace', body: { placeId: 'place-a', invocationId: 'inv-2' }, mode: 'revoke' },
      { path: '/run', body: { roomId: 'place-a', invocationId: 'inv-3', argv: ['echo', 'hi'] }, mode: 'reset' },
      { path: '/secrets', body: { roomId: 'place-a', invocationId: 'inv-4', action: 'store', name: 'FLY_TOKEN', value: 'v' }, mode: 'revoke' },
      { path: '/secrets', body: { roomId: 'place-a', invocationId: 'inv-5', action: 'has', name: 'FLY_TOKEN' }, mode: 'reset' },
    ];

    for (const { path, body, mode } of routes) {
      const invocationId = String(body.invocationId);
      const cap = server.bindCapability({
        agentId: 'agent-1',
        placeId: 'place-a',
        role: 'corner',
        invocationId,
        requestId: `req-${invocationId}`,
      });
      const url = new URL(path, `${cap.url}/`);
      const serialized = JSON.stringify(body);
      const resultFrame = await new Promise<{ type: string; status: number; value: { error?: string } }>((resolve, reject) => {
        const req = httpRequest(
          url,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${cap.token}`,
              'content-type': 'application/json',
            },
          },
          (res) => {
            let chunks = '';
            res.on('data', (chunk) => {
              chunks += chunk.toString('utf8');
            });
            res.on('end', () => {
              try {
                resolve(JSON.parse(chunks.trim()));
              } catch (error) {
                reject(error);
              }
            });
          },
        );
        req.on('error', reject);
        // Send partial body so server passes initial header check and awaits body streaming.
        req.write(serialized.slice(0, 8));
        // Wait for headers/chunk delivery, then revoke or replace the capability while request is pending.
        setTimeout(() => {
          if (mode === 'revoke') {
            server.unbindCapability('place-a', invocationId);
          } else {
            server.revokeCapability('place-a');
          }
          req.end(serialized.slice(8));
        }, 25);
      });

      expect(resultFrame).toEqual({
        type: 'result',
        status: 401,
        value: { error: 'capability expired or revoked' },
      });
    }

    expect(sessionSpy).not.toHaveBeenCalled();
    expect(workspaceSpy).not.toHaveBeenCalled();
    expect(runSpy).not.toHaveBeenCalled();
    expect(storeSecretSpy).not.toHaveBeenCalled();
    expect(hasSecretSpy).not.toHaveBeenCalled();
  });

  it('enforces capability role and place authority directly through AgentRunner host /session bridge', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agent-runner-cap-'));
    tempDirs.push(root);
    const secretKeyHex = '01'.repeat(32);
    const identity = identityFromKey(secretKeyHex, 'Crayon');
    const agent = { publicKey: identity.publicKey, secretKeyHex, name: identity.name };
    let onQueue!: (commands: readonly AgentCommand[]) => void;
    const execute = vi.fn(async (op: string) => (op === 'getDaemonBootstrap' ? { storageRooms: [] } : { id: 'ok', createdAt: 1 }));
    const daemonApi = {
      execute,
      subscribeQueue: vi.fn(),
      setQueueListener: (fn: (commands: readonly AgentCommand[]) => void) => { onQueue = fn; },
      setConfigChangedListener: () => {},
      setRoomsChangedListener: () => {},
      setCornerCompleteListener: () => {},
      onLiveOpen: () => () => {},
      connection: () => ({ baseUrl: 'https://beeline.test', daemonToken: 'secret', agentId: agent.publicKey, helperVersion: 'v1.0.0' }),
    } as unknown as DaemonApiClient;
    const runtime = {
      agent,
      communityId: 'ws-1',
      supervisorRoot: root,
      rooms: [],
    } as unknown as AgentRuntimeRecord;

    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((resolve) => { releaseTurn = resolve; });
    mockPlaceState.deliver.mockImplementationOnce(async () => {
      await turnGate;
      return { text: 'done', steps: [], toolCalls: [], cleanup: async () => {} };
    });

    const runner = new AgentRunner(
      runtime,
      join(root, 'runtime.json'),
      { workspaceRoot: root, agentBinary: 'fixture', mcpBinary: 'fixture' } as BodyConfig,
      { daemonApi },
    );
    const abort = new AbortController();
    const runPromise = runner.run({ signal: abort.signal });
    const item: AgentCommand = {
      id: 'cmd-1',
      agentId: agent.publicKey,
      roomId: 'corner-1',
      parentRoomId: 'parent-1',
      returnRoomId: 'corner-1',
      createdAt: 1,
      action: 'input',
      reason: 'human_tag',
      sourceMessageId: 'msg-1',
      turnRequestId: 'req-1',
      rootCommandId: 'cmd-1',
      rootSourceMessageId: 'msg-1',
      agentDepth: 0,
      source: { id: 'msg-1', authorId: 'h'.repeat(64), body: 'hi', attachments: [], createdAt: 1, type: 'message' },
    };
    onQueue([item]);

    const capFile = join(root, 'rooms', 'corner-1', 'session-capability.json');
    let savedCap!: { url: string; token: string; invocationId: string };
    await vi.waitFor(async () => {
      savedCap = JSON.parse(await readFile(capFile, 'utf8'));
      expect(savedCap.invocationId).toBeTruthy();
    });

    const capEnv = { BEELINE_GRANT_RUNNER_FILE: capFile };
    const callsBefore = execute.mock.calls.length;

    // Disallowed daemon-control op is denied on AgentRunner's host bridge.
    await expect(
      sessionToolRequest('/session', { placeId: 'corner-1', action: 'operation', operation: 'getDaemonBootstrap', input: {} }, undefined, capEnv),
    ).rejects.toThrow('operation getDaemonBootstrap is not permitted on host capability endpoint');

    // Wrong-role op (approveCornerMerge on a non-reviewer corner) is denied.
    await expect(
      sessionToolRequest('/session', {
        placeId: 'corner-1',
        action: 'operation',
        operation: 'approveCornerMerge',
        input: { cornerId: 'corner-1', headSha: 'f'.repeat(40), text: 'PASS' },
      }, undefined, capEnv),
    ).rejects.toThrow('operation approveCornerMerge is not permitted for capability role corner');

    // Cross-place payload is denied.
    await expect(
      sessionToolRequest('/session', {
        placeId: 'corner-1',
        action: 'operation',
        operation: 'postRoomMessage',
        input: { roomId: 'other-room', text: 'hijack' },
      }, undefined, capEnv),
    ).rejects.toThrow('operation postRoomMessage is bound to place corner-1');

    // None of the denied calls reached daemonApi.execute.
    expect(execute.mock.calls.length).toBe(callsBefore);

    // Legitimate bound operation succeeds with host-stamped place, request, and invocation.
    await expect(
      sessionToolRequest('/session', {
        placeId: 'corner-1',
        action: 'operation',
        operation: 'postRoomMessage',
        input: { text: 'legit reply' },
      }, undefined, capEnv),
    ).resolves.toEqual({ id: 'ok', createdAt: 1 });
    expect(execute).toHaveBeenLastCalledWith(
      'postRoomMessage',
      expect.objectContaining({
        roomId: 'corner-1',
        requestId: 'req-1',
        text: 'legit reply',
        invocation: { id: savedCap.invocationId, requestId: 'req-1' },
      }),
      'cmd-1',
    );

    // Completing the turn leaves the session key working for the next call.
    releaseTurn();
    await vi.waitFor(() => expect(execute).toHaveBeenCalledWith(
      'postAgentTurnReceipt', expect.objectContaining({ requestId: 'req-1' })));
    await expect(
      sessionToolRequest(
        '/session',
        { placeId: 'corner-1', invocationId: savedCap.invocationId, action: 'operation', operation: 'listRooms', input: {} },
        undefined,
        { BEELINE_GRANT_RUNNER_URL: savedCap.url, BEELINE_GRANT_RUNNER_TOKEN: savedCap.token },
      ),
    ).resolves.toEqual({ id: 'ok', createdAt: 1 });

    abort.abort();
    await runPromise;
  });

  it('mints reviewer capability from item.threadRole on cold corner Turn 1 and warm reviewer override', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agent-runner-reviewer-role-'));
    tempDirs.push(root);
    const secretKeyHex = '02'.repeat(32);
    const identity = identityFromKey(secretKeyHex, 'Crayon');
    const agent = { publicKey: identity.publicKey, secretKeyHex, name: identity.name };
    let onQueue!: (commands: readonly AgentCommand[]) => void;
    const execute = vi.fn(async (op: string) =>
      op === 'getDaemonBootstrap' ? { storageRooms: [] } : { status: 'approved', id: 'ok', createdAt: 1 },
    );
    const daemonApi = {
      execute,
      subscribeQueue: vi.fn(),
      setQueueListener: (fn: (commands: readonly AgentCommand[]) => void) => { onQueue = fn; },
      setConfigChangedListener: () => {},
      setRoomsChangedListener: () => {},
      setCornerCompleteListener: () => {},
      onLiveOpen: () => () => {},
      connection: () => ({ baseUrl: 'https://beeline.test', daemonToken: 'secret', agentId: agent.publicKey, helperVersion: 'v1.0.0' }),
    } as unknown as DaemonApiClient;
    const runtime = {
      agent,
      communityId: 'ws-1',
      supervisorRoot: root,
      rooms: [],
    } as unknown as AgentRuntimeRecord;

    const runner = new AgentRunner(
      runtime,
      join(root, 'runtime.json'),
      { workspaceRoot: root, agentBinary: 'fixture', mcpBinary: 'fixture' } as BodyConfig,
      { daemonApi },
    );
    const abort = new AbortController();
    const runPromise = runner.run({ signal: abort.signal });
    const makeCommand = (
      id: string,
      roomId: string,
      threadRole: AgentCommand['threadRole'],
    ): AgentCommand => ({
      id,
      agentId: agent.publicKey,
      roomId,
      parentRoomId: 'parent-1',
      returnRoomId: roomId,
      createdAt: 1,
      action: 'input',
      reason: 'corner_review_dispatch',
      sourceMessageId: `msg-${id}`,
      turnRequestId: `req-${id}`,
      rootCommandId: id,
      rootSourceMessageId: `msg-${id}`,
      agentDepth: 0,
      threadRole,
      source: { id: `msg-${id}`, authorId: 'h'.repeat(64), body: 'review', attachments: [], createdAt: 1, type: 'message' },
    });

    const lastInvocationByRoom = new Map<string, string>();
    const deliverTurn = async (
      item: AgentCommand,
      configuration: { isReviewer: boolean } | undefined,
      check: (capEnv: { BEELINE_GRANT_RUNNER_FILE: string }, invocationId: string) => Promise<void>,
    ) => {
      mockPlaceState.configuration = configuration;
      let releaseTurn!: () => void;
      const turnGate = new Promise<void>((resolve) => { releaseTurn = resolve; });
      mockPlaceState.deliver.mockImplementationOnce(async () => {
        await turnGate;
        return { text: 'PASS', steps: [], toolCalls: [], cleanup: async () => {} };
      });
      const capFile = join(root, 'rooms', item.roomId, 'session-capability.json');
      const priorInvocationId = lastInvocationByRoom.get(item.roomId);
      onQueue([item]);
      let savedCap!: { url: string; token: string; invocationId: string };
      await vi.waitFor(async () => {
        savedCap = JSON.parse(await readFile(capFile, 'utf8'));
        expect(savedCap.invocationId).toBeTruthy();
        expect(savedCap.invocationId).not.toBe(priorInvocationId);
      });
      lastInvocationByRoom.set(item.roomId, savedCap.invocationId);
      try {
        await check({ BEELINE_GRANT_RUNNER_FILE: capFile }, savedCap.invocationId);
      } finally {
        releaseTurn();
        await vi.waitFor(() => expect(execute).toHaveBeenCalledWith(
          'postAgentTurnReceipt', expect.objectContaining({ requestId: item.turnRequestId })));
      }
    };

    const headSha = 'a'.repeat(40);
    // 1. Cold corner Turn 1: configuration is undefined; item.threadRole grants reviewer capability.
    await deliverTurn(
      makeCommand('cmd-cold', 'corner-cold', { role: 'reviewer', reviewerHandle: 'crayon' }),
      undefined,
      async (capEnv, invocationId) => {
        await expect(
          sessionToolRequest('/session', {
            placeId: 'corner-cold',
            action: 'operation',
            operation: 'approveCornerMerge',
            input: { cornerId: 'corner-cold', headSha, text: 'PASS: cold review' },
          }, undefined, capEnv),
        ).resolves.toMatchObject({ status: 'approved' });
        expect(execute).toHaveBeenLastCalledWith(
          'approveCornerMerge',
          expect.objectContaining({
            cornerId: 'corner-cold',
            headSha,
            text: 'PASS: cold review',
            requestId: 'req-cmd-cold',
            invocation: { id: invocationId, requestId: 'req-cmd-cold' },
          }),
          'cmd-cold',
        );
        await expect(
          sessionToolRequest('/session', {
            placeId: 'corner-cold',
            action: 'operation',
            operation: 'becomeImplementer',
            input: { cornerId: 'corner-cold' },
          }, undefined, capEnv),
        ).rejects.toThrow('operation becomeImplementer is not permitted for capability role reviewer');
      },
    );

    // 2. Warm corner Turn 1 as implementer (configuration.isReviewer=false), then Turn 2 after revise_thread override.
    await deliverTurn(
      makeCommand('cmd-warm-1', 'corner-warm', { role: 'implementer', reviewerHandle: 'speedy' }),
      { isReviewer: false },
      async (capEnv) => {
        await expect(
          sessionToolRequest('/session', {
            placeId: 'corner-warm',
            action: 'operation',
            operation: 'approveCornerMerge',
            input: { cornerId: 'corner-warm', headSha, text: 'PASS' },
          }, undefined, capEnv),
        ).rejects.toThrow('operation approveCornerMerge is not permitted for capability role corner');
      },
    );
    await deliverTurn(
      makeCommand('cmd-warm-2', 'corner-warm', { role: 'reviewer', reviewerHandle: 'crayon' }),
      { isReviewer: false },
      async (capEnv, invocationId) => {
        await expect(
          sessionToolRequest('/session', {
            placeId: 'corner-warm',
            action: 'operation',
            operation: 'approveCornerMerge',
            input: { cornerId: 'corner-warm', headSha, text: 'PASS: override review' },
          }, undefined, capEnv),
        ).resolves.toMatchObject({ status: 'approved' });
        expect(execute).toHaveBeenLastCalledWith(
          'approveCornerMerge',
          expect.objectContaining({
            cornerId: 'corner-warm',
            headSha,
            text: 'PASS: override review',
            requestId: 'req-cmd-warm-2',
            invocation: { id: invocationId, requestId: 'req-cmd-warm-2' },
          }),
          'cmd-warm-2',
        );
      },
    );

    // 3. Chat primary reviewer acting as corner implementer (configuration.isReviewer=true, threadRole=implementer) gets role corner.
    await deliverTurn(
      makeCommand('cmd-impl', 'corner-warm', { role: 'implementer', reviewerHandle: 'other' }),
      { isReviewer: true },
      async (capEnv) => {
        await expect(
          sessionToolRequest('/session', {
            placeId: 'corner-warm',
            action: 'operation',
            operation: 'approveCornerMerge',
            input: { cornerId: 'corner-warm', headSha, text: 'PASS' },
          }, undefined, capEnv),
        ).rejects.toThrow('operation approveCornerMerge is not permitted for capability role corner');
      },
    );

    abort.abort();
    await runPromise;
  });
});
