import type { AgentCommand } from '@beeline/api-contract/daemon';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentRunner } from './agent-runner.js';
import { GrantCommandRunner, GrantRunnerServer, type HostMcpCapability } from './grant-runner.js';
import type { BodyConfig } from './config.js';
import type { DaemonApiClient } from './daemon-api-client.js';
import { identityFromKey, type AgentRuntimeRecord } from './runtime.js';
import { asCallingTurn, sessionToolRequest } from './session-tool-connection.js';
import { activeCommandContext, commandRequest } from './read-only-mcp.js';

const mockPlaceState = vi.hoisted(() => ({
  deliver: vi.fn(),
  sessions: [] as Array<{ alive: boolean; options: { onExit(): void } }>,
}));
/** A harness session that stays up between turns until a test ends it. */
vi.mock('./place-session.js', () => ({
  PlaceSession: class {
    alive = false;
    client?: object;
    current?: AgentCommand;
    currentInvocation?: { id: string; requestId: string };
    resources = { context: { configuration: { isReviewer: false } }, refresh: vi.fn(), refreshConfiguration: vi.fn(), receiveCommand() {} };
    constructor(readonly options: { onExit(): void }) { mockPlaceState.sessions.push(this); }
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
const servers: GrantRunnerServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  mockPlaceState.deliver.mockReset();
  mockPlaceState.sessions.length = 0;
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

type Key = { url: string; token: string; invocationId?: string };

/** One AgentRunner serving room-1 with a harness session that stays up between turns. */
async function harness() {
  const root = await mkdtemp(join(tmpdir(), 'agent-runner-session-key-'));
  tempDirs.push(root);
  const secretKeyHex = '03'.repeat(32);
  const identity = identityFromKey(secretKeyHex, 'Crayon');
  const agent = { publicKey: identity.publicKey, secretKeyHex, name: identity.name };
  type Queue = (commands: readonly AgentCommand[], completed?: readonly string[], stopped?: readonly string[],
    resets?: ReadonlyArray<{ roomId: string; id: string }>) => void;
  let onQueue!: Queue;
  let onCornerComplete!: (roomId: string) => void;
  /** Holds a turn between its start acknowledgement and its key binding. */
  const startGates = new Map<string, Promise<void>>();
  const execute = vi.fn(async (op: string, input?: { requestId?: string }) => {
    if (op === 'startAgentTurn') await startGates.get(input?.requestId ?? '');
    return op === 'getDaemonBootstrap' ? { storageRooms: [] } : { id: 'ok', createdAt: 1 };
  });
  const daemonApi = {
    execute,
    subscribeQueue: vi.fn(),
    setQueueListener: (fn: Queue) => { onQueue = fn; },
    setConfigChangedListener: () => {},
    setRoomsChangedListener: () => {},
    setCornerCompleteListener: (fn: (roomId: string) => void) => { onCornerComplete = fn; },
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
  const running = runner.run({ signal: abort.signal });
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
  const keyFile = (file = 'session-capability.json') => join(root, 'rooms', 'room-1', file);
  const startTurn = async (item: AgentCommand, previous?: string, file?: string) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    mockPlaceState.deliver.mockImplementationOnce(async () => {
      await gate;
      return { text: 'done', steps: [], toolCalls: [], cleanup: async () => {} };
    });
    onQueue([item]);
    let saved!: Required<Key>;
    await vi.waitFor(async () => {
      saved = JSON.parse(await readFile(keyFile(file), 'utf8'));
      expect(saved.invocationId).not.toBe(previous);
    });
    return { saved, release, requestId: item.turnRequestId };
  };
  /** A tool call made with a key, naming the turn it acts for. */
  const post = (key: Key, invocationId = key.invocationId, resetId?: string,
    operation = 'postRoomMessage', input: Record<string, unknown> = { text: 'hi' }) =>
    sessionToolRequest(
      '/session',
      { placeId: 'room-1', ...(invocationId ? { invocationId } : {}), action: 'operation', operation, input },
      undefined,
      { BEELINE_GRANT_RUNNER_URL: key.url, BEELINE_GRANT_RUNNER_TOKEN: key.token, ...(resetId ? { BEELINE_PLACE_RESET_ID: resetId } : {}) },
    );
  /** Ends a turn and waits until it has stored its answer. The key keeps working. */
  const finish = async (turn: { release: () => void; requestId: string }) => {
    turn.release();
    await vi.waitFor(() => expect(execute).toHaveBeenCalledWith(
      'postAgentTurnReceipt', expect.objectContaining({ requestId: turn.requestId })));
  };
  const stop = async () => {
    abort.abort();
    await running;
  };
  return { execute, command, keyFile, startTurn, post, finish, stop, startGates, onQueue: () => onQueue, onCornerComplete: () => onCornerComplete };
}

describe('host MCP session key', () => {
  it('Reproduction stand-in: a harness session kept across two turns keeps its tools, and a restart gets a new key', async () => {
    const h = await harness();
    const turn1 = await h.startTurn(h.command(1));
    // The harness keeps the key it was handed when its session started.
    const sessionKey = { url: turn1.saved.url, token: turn1.saved.token };
    await expect(h.post(sessionKey, turn1.saved.invocationId)).resolves.toEqual({ id: 'ok', createdAt: 1 });
    await h.finish(turn1);
    // Between turns the session key still acts, for the turn it was last bound to.
    await expect(h.post(sessionKey, turn1.saved.invocationId)).resolves.toEqual({ id: 'ok', createdAt: 1 });
    expect(h.execute).toHaveBeenLastCalledWith(
      'postRoomMessage',
      expect.objectContaining({ requestId: 'req-1', invocation: { id: turn1.saved.invocationId, requestId: 'req-1' } }),
      undefined,
    );

    // Turn 2 in the same live session: the key it already holds works for turn 2.
    const turn2 = await h.startTurn(h.command(2), turn1.saved.invocationId);
    await expect(h.post(sessionKey, turn2.saved.invocationId)).resolves.toEqual({ id: 'ok', createdAt: 1 });
    expect(turn2.saved.token).toBe(sessionKey.token);
    expect(h.execute).toHaveBeenLastCalledWith(
      'postRoomMessage',
      expect.objectContaining({ requestId: 'req-2', invocation: { id: turn2.saved.invocationId, requestId: 'req-2' } }),
      'cmd-2',
    );
    // A delayed call from turn 1, or one naming no turn, acts as turn 2.
    for (const named of [turn1.saved.invocationId, '']) {
      await expect(h.post(sessionKey, named)).resolves.toEqual({ id: 'ok', createdAt: 1 });
      expect(h.execute).toHaveBeenLastCalledWith(
        'postRoomMessage',
        expect.objectContaining({ requestId: 'req-2', invocation: { id: turn2.saved.invocationId, requestId: 'req-2' } }),
        'cmd-2',
      );
    }
    // A person stops turn 2: the session key no longer acts.
    h.onQueue()([h.command(2)], [], ['cmd-2']);
    await vi.waitFor(() => expect(h.post(turn2.saved)).rejects.toThrow('capability expired or revoked'));
    await h.finish(turn2);

    // The harness session restarts: the old key stays dead and the new session gets a new key.
    mockPlaceState.sessions[0]!.alive = false;
    const turn3 = await h.startTurn(h.command(3), turn2.saved.invocationId);
    expect(turn3.saved.token).not.toBe(sessionKey.token);
    await expect(h.post(sessionKey, turn3.saved.invocationId)).rejects.toThrow('capability expired or revoked');
    await expect(h.post(turn3.saved)).resolves.toEqual({ id: 'ok', createdAt: 1 });
    await h.finish(turn3);
    await h.stop();
  });

  it('Reproduction stand-in: after a restart the second turn reads an attachment with the first turn\'s id', async () => {
    const h = await harness();
    const turn1 = await h.startTurn(h.command(1));
    const sessionKey = { url: turn1.saved.url, token: turn1.saved.token };
    await h.finish(turn1);
    const turn2 = await h.startTurn(h.command(2), turn1.saved.invocationId);
    // The harness still stamps turn 1's id; the attachment read goes through.
    const read = { messageId: 'msg-1', attachmentId: 'att-1' };
    await expect(h.post(sessionKey, turn1.saved.invocationId, undefined, 'getRoomMessage', read))
      .resolves.toEqual({ id: 'ok', createdAt: 1 });
    expect(h.execute).toHaveBeenLastCalledWith('getRoomMessage', expect.objectContaining(read), undefined);
    await h.finish(turn2);
    await h.stop();
  });

  /** Refused because its harness ended, or because the key was revoked. */
  const ENDED = /this daemon is not serving that chat|capability expired or revoked/;

  it('refuses the old key as soon as its harness exits or idles out, before a replacement starts', async () => {
    const h = await harness();
    const turn1 = await h.startTurn(h.command(1));
    await h.finish(turn1);
    // The harness process exits on its own.
    mockPlaceState.sessions[0]!.alive = false;
    mockPlaceState.sessions[0]!.options.onExit();
    await expect(h.post(turn1.saved)).rejects.toThrow(ENDED);

    // The next session's key is refused once that session idles out.
    const idle = vi.spyOn(globalThis, 'setTimeout');
    try {
      const turn2 = await h.startTurn(h.command(2), turn1.saved.invocationId);
      expect(turn2.saved.token).not.toBe(turn1.saved.token);
      await h.finish(turn2);
      await expect(h.post(turn2.saved)).resolves.toEqual({ id: 'ok', createdAt: 1 });
      let shutdown: (() => void) | undefined;
      await vi.waitFor(() => {
        shutdown = idle.mock.calls.find(([, ms]) => ms === 30 * 60_000)?.[0] as () => void;
        expect(shutdown).toBeDefined();
      });
      shutdown!();
      await expect(h.post(turn2.saved)).rejects.toThrow(ENDED);
    } finally {
      idle.mockRestore();
    }
    await h.stop();
  });

  it('refuses the old key while a replacement harness waits for its turn to be acknowledged', async () => {
    const h = await harness();
    const turn1 = await h.startTurn(h.command(1));
    await h.finish(turn1);
    // The session replaces its harness for turn 2; the server has not acknowledged turn 2 yet.
    mockPlaceState.sessions[0]!.alive = false;
    let acknowledge!: () => void;
    h.startGates.set('req-2', new Promise<void>((resolve) => { acknowledge = resolve; }));
    const turn2 = h.startTurn(h.command(2), turn1.saved.invocationId);
    await vi.waitFor(() => expect(h.execute).toHaveBeenCalledWith('startAgentTurn', expect.objectContaining({ requestId: 'req-2' })));
    await expect(h.post(turn1.saved)).rejects.toThrow(ENDED);
    acknowledge();
    const started = await turn2;
    expect(started.saved.token).not.toBe(turn1.saved.token);
    await expect(h.post(turn1.saved)).rejects.toThrow(ENDED);
    await expect(h.post(started.saved)).resolves.toEqual({ id: 'ok', createdAt: 1 });
    await h.finish(started);
    await h.stop();
  });

  it('publishes no key for a harness that exits while its turn waits to be acknowledged', async () => {
    const h = await harness();
    const turn1 = await h.startTurn(h.command(1));
    await h.finish(turn1);
    let acknowledge!: () => void;
    h.startGates.set('req-2', new Promise<void>((resolve) => { acknowledge = resolve; }));
    h.onQueue()([h.command(2)]);
    await vi.waitFor(() => expect(h.execute).toHaveBeenCalledWith('startAgentTurn', expect.objectContaining({ requestId: 'req-2' })));
    // The harness exits before the server acknowledges turn 2.
    mockPlaceState.sessions[0]!.alive = false;
    mockPlaceState.sessions[0]!.options.onExit();
    acknowledge();
    await vi.waitFor(() => expect(mockPlaceState.deliver).toHaveBeenCalledTimes(2));
    // The key file still names turn 1, and the old key stays refused.
    expect(JSON.parse(await readFile(h.keyFile(), 'utf8')).invocationId).toBe(turn1.saved.invocationId);
    await expect(h.post(turn1.saved)).rejects.toThrow(ENDED);
    await h.stop();
  });

  it('serves a command-dependent tool that names the previous request as the current command', async () => {
    const h = await harness();
    vi.stubEnv('BEELINE_GRANT_RUNNER_FILE', h.keyFile());
    vi.stubEnv('BEELINE_DAEMON_ROOM_ID', 'room-1');
    try {
      const turn1 = await h.startTurn(h.command(1));
      await h.finish(turn1);
      const turn2 = await h.startTurn(h.command(2), turn1.saved.invocationId);
      // The tool call still carries turn 1's request id.
      const context = await commandRequest.run({ requestId: 'req-1' }, () => activeCommandContext());
      expect(context).toMatchObject({ roomId: 'room-1', requestId: 'req-2' });
      await h.finish(turn2);
    } finally {
      vi.unstubAllEnvs();
    }
    await h.stop();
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

  it('keeps a turn stopped during its startup from binding the key or starting', async () => {
    const h = await harness();
    const turn1 = await h.startTurn(h.command(1));
    await h.finish(turn1);
    let acknowledge!: () => void;
    h.startGates.set('req-2', new Promise<void>((resolve) => { acknowledge = resolve; }));
    h.onQueue()([h.command(2)]);
    await vi.waitFor(() => expect(h.execute).toHaveBeenCalledWith('startAgentTurn', expect.objectContaining({ requestId: 'req-2' })));
    const started = h.execute.mock.calls.find(([op, input]) => op === 'startAgentTurn' && input?.requestId === 'req-2');
    const invocationId = (started![1] as { invocationId: string }).invocationId;
    // Stop arrives after the server acknowledged the start but before the key is bound.
    h.onQueue()([h.command(2)], [], ['cmd-2']);
    acknowledge();
    // The next turn proves the stopped one has finished without ever being delivered.
    const turn3 = await h.startTurn(h.command(3), turn1.saved.invocationId);
    expect(mockPlaceState.deliver.mock.calls.map(([item]) => (item as AgentCommand).id)).toEqual(['cmd-1', 'cmd-3']);
    // A late call naming the stopped turn acts as the turn now bound.
    await expect(h.post(turn1.saved, invocationId)).resolves.toEqual({ id: 'ok', createdAt: 1 });
    expect(h.execute).toHaveBeenLastCalledWith(
      'postRoomMessage', expect.objectContaining({ requestId: 'req-3' }), 'cmd-3');
    await h.finish(turn3);
    await h.stop();
  });

  it('revokes the key on chat reset and gives the next generation its own key and file', async () => {
    const h = await harness();
    const turn1 = await h.startTurn(h.command(1));
    h.onQueue()([], [], [], [{ roomId: 'room-1', id: 'reset-2' }]);
    await vi.waitFor(() => expect(h.post(turn1.saved)).rejects.toThrow('capability expired or revoked'));
    turn1.release();
    const turn2 = await h.startTurn(h.command(2), undefined, 'session-capability-reset-2.json');
    expect(turn2.saved.token).not.toBe(turn1.saved.token);
    await expect(h.post(turn1.saved, turn2.saved.invocationId, 'reset-2')).rejects.toThrow('capability expired or revoked');
    await expect(h.post(turn2.saved, turn2.saved.invocationId, 'reset-2')).resolves.toEqual({ id: 'ok', createdAt: 1 });
    await h.finish(turn2);
    await expect(h.post(turn2.saved, turn2.saved.invocationId, 'reset-2')).resolves.toEqual({ id: 'ok', createdAt: 1 });
    await h.stop();
  });

  it('serves a delayed call from an earlier turn through the file-backed client as the new turn', async () => {
    const h = await harness();
    vi.stubEnv('BEELINE_GRANT_RUNNER_FILE', h.keyFile());
    try {
      const message = (text: string, invocationId?: string) =>
        ({ placeId: 'room-1', ...(invocationId ? { invocationId } : {}), action: 'operation', operation: 'postRoomMessage', input: { text } });
      const turn1 = await h.startTurn(h.command(1));
      // A tool call arrives during turn 1 and makes its request only after turn 2 has started.
      let resume!: () => void;
      const paused = new Promise<void>((resolve) => { resume = resolve; });
      const delayed = asCallingTurn(async () => {
        await paused;
        return sessionToolRequest('/session', message('late'));
      });
      await h.finish(turn1);
      const turn2 = await h.startTurn(h.command(2), turn1.saved.invocationId);
      resume();
      const asTurn2 = (text: string) => expect(h.execute).toHaveBeenLastCalledWith(
        'postRoomMessage',
        expect.objectContaining({ text, invocation: { id: turn2.saved.invocationId, requestId: 'req-2' } }),
        'cmd-2',
      );
      await expect(delayed).resolves.toEqual({ id: 'ok', createdAt: 1 });
      asTurn2('late');
      // A request that names turn 1 is served too, as the turn now bound.
      await expect(sessionToolRequest('/session', message('named', turn1.saved.invocationId)))
        .resolves.toEqual({ id: 'ok', createdAt: 1 });
      asTurn2('named');
      // A call that arrives during turn 2 acts as turn 2.
      await expect(asCallingTurn(() => sessionToolRequest('/session', message('fresh'))))
        .resolves.toEqual({ id: 'ok', createdAt: 1 });
      asTurn2('fresh');
      await h.finish(turn2);
    } finally {
      vi.unstubAllEnvs();
    }
    await h.stop();
  });

  it('revokes the key when the thread is archived', async () => {
    const revoke = vi.spyOn(GrantRunnerServer.prototype, 'revokeCapability');
    try {
      const h = await harness();
      const turn = await h.startTurn(h.command(1));
      await expect(h.post(turn.saved)).resolves.toEqual({ id: 'ok', createdAt: 1 });
      await h.finish(turn);
      // Only the archive may revoke from here on; the first binding's own revoke is not counted.
      revoke.mockClear();
      h.onCornerComplete()('room-1');
      await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith('room-1'));
      await expect(h.post(turn.saved)).rejects.toThrow('capability expired or revoked');
      await h.stop();
    } finally {
      revoke.mockRestore();
    }
  });

  it('closes the key when the agent stops serving, and a fresh session gets a different key', async () => {
    const retired = await harness();
    const turn = await retired.startTurn(retired.command(1));
    await expect(retired.post(turn.saved)).resolves.toEqual({ id: 'ok', createdAt: 1 });
    turn.release();
    await retired.stop();
    // The loopback door is closed with its keys: the old key reaches nothing.
    await expect(retired.post(turn.saved)).rejects.toThrow(/ECONNREFUSED/);
    const fresh = await harness();
    const next = await fresh.startTurn(fresh.command(1));
    expect(next.saved.token).not.toBe(turn.saved.token);
    await expect(fresh.post(turn.saved, next.saved.invocationId)).rejects.toThrow(/ECONNREFUSED|capability expired or revoked/);
    await expect(fresh.post(next.saved)).resolves.toEqual({ id: 'ok', createdAt: 1 });
    await fresh.finish(next);
    await fresh.stop();
  });

  it('refuses session requests for a call whose turn could not be read, even after a new turn publishes its key', async () => {
    const server = new GrantRunnerServer(new GrantCommandRunner({ api: { execute: vi.fn() }, agentId: 'agent-1' }),
      undefined, async () => ({ ok: true }), undefined, { requireCapability: true });
    servers.push(server);
    await server.start();
    const root = await mkdtemp(join(tmpdir(), 'session-key-capture-'));
    tempDirs.push(root);
    const keyFile = join(root, 'session-capability.json');
    vi.stubEnv('BEELINE_GRANT_RUNNER_FILE', keyFile);
    try {
      let resume!: () => void;
      const paused = new Promise<void>((resolve) => { resume = resolve; });
      // The call arrives while the key file cannot be read.
      const call = asCallingTurn(async () => {
        await paused;
        return sessionToolRequest('/session', { placeId: 'room-1', action: 'command' });
      });
      const item = { roomId: 'room-1', turnRequestId: 'req-2' } as AgentCommand;
      await server.publishTurn({ capabilityFile: keyFile }, 'agent-1', item, 'inv-2', () => true);
      resume();
      await expect(call).rejects.toThrow(/ENOENT/);
      // An unscoped caller, and a call that arrives now, act as the published turn.
      await expect(sessionToolRequest('/session', { placeId: 'room-1', action: 'command' })).resolves.toEqual({ ok: true });
      await expect(asCallingTurn(() => sessionToolRequest('/session', { placeId: 'room-1', action: 'command' })))
        .resolves.toEqual({ ok: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('lets a retired generation clean up only its own binding and file', async () => {
    const server = new GrantRunnerServer(new GrantCommandRunner({ api: { execute: vi.fn() }, agentId: 'agent-1' }),
      undefined, async () => ({ ok: true }), undefined, { requireCapability: true });
    servers.push(server);
    await server.start();
    const root = await mkdtemp(join(tmpdir(), 'session-key-cleanup-'));
    tempDirs.push(root);
    const item = { roomId: 'room-1', turnRequestId: 'req-1' } as AgentCommand;
    const next = { capabilityFile: join(root, 'session-capability-reset-2.json'), session: { client: {} } };
    // The chat resets while the old generation is writing its key file.
    let checks = 0;
    await server.publishTurn({ capabilityFile: join(root, 'session-capability.json'), session: { client: {} } },
      'agent-1', item, 'old', () => {
        if (++checks === 1) return true;
        server.revokeCapability('room-1');
        void server.publishTurn(next, 'agent-1', item, 'new', () => true);
        return false;
      });
    await vi.waitFor(async () => expect(JSON.parse(await readFile(next.capabilityFile, 'utf8')).invocationId).toBe('new'));
    const key = JSON.parse(await readFile(next.capabilityFile, 'utf8')) as Required<Key>;
    await expect(sessionToolRequest('/session', { placeId: 'room-1', invocationId: 'new', action: 'command' }, undefined,
      { BEELINE_GRANT_RUNNER_URL: key.url, BEELINE_GRANT_RUNNER_TOKEN: key.token })).resolves.toEqual({ ok: true });
  });
});
