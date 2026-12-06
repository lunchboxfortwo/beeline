import type { AgentCommand } from '@beeline/api-contract/daemon';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentRunner } from './agent-runner.js';
import type { BodyConfig } from './config.js';
import type { DaemonApiClient } from './daemon-api-client.js';
import { identityFromKey, type AgentRuntimeRecord } from './runtime.js';
import { sessionToolRequest } from './session-tool-connection.js';

const mockPlaceState = vi.hoisted(() => ({
  deliver: vi.fn(),
  sessions: [] as Array<{ alive: boolean }>,
}));
/** A harness session that stays up between turns until a test ends it. */
vi.mock('./place-session.js', () => ({
  PlaceSession: class {
    alive = false;
    client?: object;
    current?: AgentCommand;
    currentInvocation?: { id: string; requestId: string };
    resources = { context: { configuration: { isReviewer: false } }, refresh: vi.fn(), refreshConfiguration: vi.fn(), receiveCommand() {} };
    constructor() { mockPlaceState.sessions.push(this); }
    async start() {
      if (!this.alive) this.client = {};
      this.alive = true;
    }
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

const tempDirs: string[] = [];
afterEach(async () => {
  mockPlaceState.deliver.mockReset();
  mockPlaceState.sessions.length = 0;
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe('host MCP session key', () => {
  it('Reproduction stand-in: a harness session kept across two turns keeps its tools, and a restart gets a new key', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agent-runner-session-key-'));
    tempDirs.push(root);
    const secretKeyHex = '03'.repeat(32);
    const identity = identityFromKey(secretKeyHex, 'Crayon');
    const agent = { publicKey: identity.publicKey, secretKeyHex, name: identity.name };
    let onQueue!: (commands: readonly AgentCommand[], completed?: readonly string[], stopped?: readonly string[]) => void;
    const execute = vi.fn(async (op: string) => (op === 'getDaemonBootstrap' ? { storageRooms: [] } : { id: 'ok', createdAt: 1 }));
    const daemonApi = {
      execute,
      subscribeQueue: vi.fn(),
      setQueueListener: (fn: typeof onQueue) => { onQueue = fn; },
      setConfigChangedListener: () => {},
      setRoomsChangedListener: () => {},
      setCornerCompleteListener: () => {},
      onLiveOpen: () => () => {},
      connection: () => ({ baseUrl: 'https://beeline.test', daemonToken: 'secret', agentId: agent.publicKey, helperVersion: 'v1.0.0' }),
    } as unknown as DaemonApiClient;
    const runtime = { agent, communityId: 'ws-1', supervisorRoot: root, rooms: [] } as unknown as AgentRuntimeRecord;
    const runner = new AgentRunner(
      runtime,
      join(root, 'runtime.json'),
      { workspaceRoot: root, agentBinary: 'fixture', mcpBinary: 'fixture' } as BodyConfig,
      { daemonApi },
    );
    const abort = new AbortController();
    const runPromise = runner.run({ signal: abort.signal });
    const command = (n: number): AgentCommand => ({
      id: `cmd-${n}`,
      agentId: agent.publicKey,
      roomId: 'room-1',
      returnRoomId: 'room-1',
      createdAt: n,
      action: 'input',
      reason: 'human_tag',
      sourceMessageId: `msg-${n}`,
      turnRequestId: `req-${n}`,
      rootCommandId: `cmd-${n}`,
      rootSourceMessageId: `msg-${n}`,
      agentDepth: 0,
      source: { id: `msg-${n}`, authorId: 'h'.repeat(64), body: 'hi', attachments: [], createdAt: n, type: 'message' },
    });
    const capFile = join(root, 'rooms', 'room-1', 'session-capability.json');
    const startTurn = async (item: AgentCommand, previous?: string) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      mockPlaceState.deliver.mockImplementationOnce(async () => {
        await gate;
        return { text: 'done', steps: [], toolCalls: [], cleanup: async () => {} };
      });
      onQueue([item]);
      let saved!: { url: string; token: string; invocationId: string };
      await vi.waitFor(async () => {
        saved = JSON.parse(await readFile(capFile, 'utf8'));
        expect(saved.invocationId).not.toBe(previous);
      });
      return { saved, release };
    };
    // The harness keeps the key it was handed when its session started.
    const post = (key: { url: string; token: string }) =>
      sessionToolRequest(
        '/session',
        { placeId: 'room-1', action: 'operation', operation: 'postRoomMessage', input: { text: 'hi' } },
        undefined,
        { BEELINE_GRANT_RUNNER_URL: key.url, BEELINE_GRANT_RUNNER_TOKEN: key.token },
      );

    const turn1 = await startTurn(command(1));
    const sessionKey = { url: turn1.saved.url, token: turn1.saved.token };
    await expect(post(sessionKey)).resolves.toEqual({ id: 'ok', createdAt: 1 });
    turn1.release();
    // Between turns the key acts for no turn.
    await vi.waitFor(() => expect(post(sessionKey)).rejects.toThrow('capability expired or revoked'));

    // Turn 2 in the same live session: the key it already holds still works, for turn 2.
    const turn2 = await startTurn(command(2), turn1.saved.invocationId);
    await expect(post(sessionKey)).resolves.toEqual({ id: 'ok', createdAt: 1 });
    expect(turn2.saved.token).toBe(sessionKey.token);
    expect(execute).toHaveBeenLastCalledWith(
      'postRoomMessage',
      expect.objectContaining({ requestId: 'req-2', invocation: { id: turn2.saved.invocationId, requestId: 'req-2' } }),
      'cmd-2',
    );
    // A person stops turn 2: the session key no longer acts.
    onQueue([command(2)], [], ['cmd-2']);
    await vi.waitFor(() => expect(post(sessionKey)).rejects.toThrow('capability expired or revoked'));
    turn2.release();

    // The harness session restarts: the old key stays dead and the new session gets a new key.
    await vi.waitFor(() => expect(mockPlaceState.deliver).toHaveBeenCalledTimes(2));
    mockPlaceState.sessions[0]!.alive = false;
    const turn3 = await startTurn(command(3), turn2.saved.invocationId);
    expect(turn3.saved.token).not.toBe(sessionKey.token);
    await expect(post(sessionKey)).rejects.toThrow('capability expired or revoked');
    await expect(post(turn3.saved)).resolves.toEqual({ id: 'ok', createdAt: 1 });
    turn3.release();
    // The answer is stored before the turn lets go of the key.
    await vi.waitFor(() => expect(post(turn3.saved)).rejects.toThrow('capability expired or revoked'));

    abort.abort();
    await runPromise;
  });
});
