import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentCommand } from '@beeline/api-contract/daemon';
import { afterEach, expect, it, vi } from 'vitest';
import { readAgentCommands } from '../../server/src/agent-command.js';
import type { TokenAuth } from '../../server/src/auth.js';
import { DaemonService } from '../../server/src/daemon-service.js';
import { LiveHub } from '../../server/src/live.js';
import { PhoneService } from '../../server/src/phone-service.js';
import { PostgresLiveListener } from '../../server/src/postgres-live.js';
import { createBeelineServer } from '../../server/src/server.js';
import { PgliteListenClient } from '../../server/src/test-support-postgres-live.test-support.js';
import { insertCornerFacts, migratedDatabase } from '../../server/src/test-support.js';
import { AcpClient } from './acp.js';
import { agentCornerCheckoutPaths } from './agent-corner-checkout.js';
import { AgentRunner } from './agent-runner.js';
import { DaemonApiClient } from './daemon-api-client.js';
import { installPiSystemPrompt } from './pi-session-instructions.js';
import { itemPrompt, memberThreads } from './place-prompt.js';
import { assembleSessionPrompt } from './prompt-assembly.js';
import { identityFromKey, type AgentRuntimeRecord } from './runtime.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

const count = (text: string, part: string) => text.split(part).length - 1;

it('a Pi person tag omits unrelated thread work and gets its session rules once', async () => {
  const root = mkdtempSync(join(tmpdir(), 'beeline-pi-chat-turn-'));
  roots.push(root);
  const agent = { publicKey: 'grunt' };
  const thread = {
    cornerId: 'd3293b70-78c0-424f-b62d-15a38c3974b0',
    parentRoomId: 'apm',
    name: 'game-3d',
    createdBy: 'grunt',
    archived: false,
    pullRequestNumber: 1,
    objective: 'Move the 3D slice into the repository.',
  };
  const checkout = agentCornerCheckoutPaths(root, thread.cornerId, agent.publicKey).path;
  mkdirSync(checkout, { recursive: true });
  const session = assembleSessionPrompt({
    surface: 'room',
    agentName: 'Grunt',
    agentCommand: '/opt/adapters/pi/node_modules/.bin/pi-acp',
    repositoryPending: true,
    shell: { available: true },
    writableHome: join(root, 'agent-home', 'user'),
  });
  const item: AgentCommand = {
    id: 'request',
    turnRequestId: 'request',
    rootCommandId: 'request',
    rootSourceMessageId: 'message',
    sourceMessageId: 'message',
    roomId: 'apm',
    roomName: '#apm',
    returnRoomId: 'apm',
    agentId: 'grunt',
    action: 'input',
    reason: 'human_tag',
    agentDepth: 0,
    createdAt: 0,
    source: {
      id: 'message',
      authorId: 'dana',
      type: 'message',
      attachments: [],
      createdAt: 0,
      body: '@grunt the start button does not work on phones. Please fix it.',
    },
  };
  const threads = memberThreads(
    'room',
    {
      corners: [thread, { ...thread, cornerId: 'closed-thread', name: 'old-work', archived: true }],
    },
    { placeId: 'apm', runtime: { supervisorRoot: root }, agent },
  );
  const turn = itemPrompt(item, {
    names: new Map([['dana', 'Dana']]),
    turnPrefix: session.turnPrefix,
    threads,
    fresh: true,
  });

  expect(threads).toContain(
    'Current threads you belong to (use the exact address with read or message):\n' +
      `- game-3d (${thread.cornerId}), parent chat apm, created by grunt, PR #1, checkout ${checkout}: Move the 3D slice into the repository.`,
  );
  expect(turn).not.toContain(thread.cornerId);
  expect(turn).not.toContain(checkout);
  expect(turn).not.toContain('old-work');
  expect(turn).toMatch(/Reply to the message below\.[\s\S]*text: @grunt the start button does not work on phones\. Please fix it\.$/);
  expect(session.systemPrompt).toContain('Code work happens only in a thread.');
  expect(session.systemPrompt).not.toContain('write/edit tools');
  expect(session.turnPrefix).toBe('');
  expect(count(turn, 'You are Grunt in Beeline')).toBe(0);
  const env = { PI_CODING_AGENT_DIR: join(root, 'agent-home', 'pi') };
  await installPiSystemPrompt(env, session.systemPrompt);
  const system = readFileSync(join(env.PI_CODING_AGENT_DIR, 'SYSTEM.md'), 'utf8');
  expect(system).toBe(session.systemPrompt);
  expect(count(system, 'You are Grunt in Beeline')).toBe(1);
});

it.each(['person tag', 'commanded batch', 'empty output', 'harness exit'])('settles a failed Pi invocation with %s', async (scenario) => {
  const root = mkdtempSync(join(tmpdir(), 'beeline-pi-quota-turn-'));
  roots.push(root);
  const db = await migratedDatabase();
  const workspaceId = randomUUID(), parentId = randomUUID(), human = 'a'.repeat(64);
  const commander = 'c'.repeat(64), commanded = scenario !== 'person tag';
  const roomId = commanded ? randomUUID() : parentId;
  const secretKeyHex = '01'.repeat(32);
  const { publicKey: agentId, name } = identityFromKey(secretKeyHex, 'Grunt');
  const message = 'No tool-capable adapter is available for a request with function tools; finish setup or retry after quota resets Routes skipped: all tool-capable routes exhausted.';
  const failure = scenario === 'empty output' ? 'Agent harness ended without a public answer'
    : scenario === 'harness exit' ? 'ACP agent exited (signal SIGKILL)' : message;
  const errorMessage = `429: ${JSON.stringify({ type: 'server_error', code: 'quota', message })}`;
  const sessionId = randomUUID();
  const start = vi.spyOn(AcpClient.prototype, 'startProcess').mockImplementation(async function (this: AcpClient) {
    this.alive = true;
  });
  const request = vi.spyOn(AcpClient.prototype, 'request').mockImplementation(async function (this: AcpClient, method, params) {
    if (method === 'session/new') return { sessionId };
    if (method !== 'session/prompt') throw new Error(`Unexpected ACP method ${method}`);
    if (scenario === 'empty output') return { stopReason: 'end_turn' };
    if (scenario === 'harness exit') throw new Error(failure);
    const directory = join(this.agentEnv.PI_CODING_AGENT_DIR!, 'sessions', 'fixture');
    await mkdir(directory, { recursive: true });
    const recorded = [
      { role: 'user', content: (params as { prompt: unknown }).prompt },
      ...Array.from({ length: 4 }, () => ({ role: 'assistant', content: [], stopReason: 'error', errorMessage })),
    ];
    await writeFile(join(directory, `fixture_${sessionId}.jsonl`), recorded.map((entry) =>
      JSON.stringify({ type: 'message', message: { ...entry, timestamp: Date.now() } })).join('\n') + '\n');
    return { stopReason: 'end_turn' };
  });
  const abort = new AbortController();
  let server: ReturnType<typeof createBeelineServer> | undefined;
  let fanout: PostgresLiveListener | undefined;
  let api: DaemonApiClient | undefined;
  let commanderApi: DaemonApiClient | undefined;
  let running: ReturnType<AgentRunner['run']> | undefined;
  try {
    await db.query(`INSERT INTO identities(id,kind,name,handle) VALUES($1,'human','Person','person'),($2,'agent','Grunt','grunt')`, [human, agentId]);
    await db.query('INSERT INTO agents(agent_id,owner_id) VALUES($1,$2)', [agentId, human]);
    await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Workspace')", [workspaceId]);
    await db.query("INSERT INTO rooms(id,workspace_id,name) VALUES($1,$2,'Room')", [parentId, workspaceId]);
    await db.query(`INSERT INTO memberships(workspace_id,room_id,identity_id,role)
      VALUES($1,NULL,$3,'owner'),($1,$2,$3,'owner'),($1,NULL,$4,'member'),($1,$2,$4,'member')`,
    [workspaceId, parentId, human, agentId]);
    const live = new LiveHub();
    const phone = new PhoneService(db, live);
    const daemon = new DaemonService(db, live);
    let tag: { messageId: string } | undefined;
    if (commanded) {
      await db.query("INSERT INTO identities(id,kind,name,handle) VALUES($1,'agent','Commander','commander')", [commander]);
      await db.query('INSERT INTO agents(agent_id,owner_id) VALUES($1,$2)', [commander, human]);
      await db.query("INSERT INTO memberships(workspace_id,room_id,identity_id,role) VALUES($1,NULL,$3,'member'),($1,$2,$3,'member')",
        [workspaceId, parentId, commander]);
      await db.query("INSERT INTO rooms(id,workspace_id,parent_id,name) VALUES($1,$2,$3,'Thread')", [roomId, workspaceId, parentId]);
      await insertCornerFacts(db, { cornerId: roomId, ownerAgentId: agentId });
      const root = await phone.execute('sendRoomMessage', { roomId, text: '@commander Please delegate' }, human);
      const source = (await readAgentCommands(db, commander, roomId)).commands.find(item => item.sourceMessageId === root.messageId)!;
      for (const task of ['First task', 'Second task']) {
        await daemon.execute('message', { roomId, type: 'normal', address: `${agentId}@${roomId}`,
          requestId: source.turnRequestId, text: task }, commander);
      }
    } else {
      tag = await phone.execute('sendRoomMessage', { roomId, text: '@grunt Please answer' }, human);
    }
    const { commands } = await readAgentCommands(db, agentId, roomId);
    expect(commands.map(item => item.reason)).toEqual(commanded ? ['message', 'message'] : ['human_tag']);
    const command = commands[0]!;
    const token = `bdt_${'a'.repeat(43)}`;
    const commanderToken = `bdt_${'c'.repeat(43)}`;
    server = createBeelineServer({
      database: db, phone, daemon, live, mediaMaximumBytes: 1,
      auth: { authenticateDaemon: async (candidate: string) =>
        ({ [token]: agentId, [commanderToken]: commander })[candidate] ?? null } as TokenAuth,
    });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    let commanderQueue: readonly AgentCommand[] | undefined;
    if (commanded) {
      fanout = new PostgresLiveListener(db, live, () => new PgliteListenClient(db));
      void fanout.run();
      await vi.waitFor(() => expect(fanout!.projectionHealth().connected).toBe(true));
      commanderApi = new DaemonApiClient(origin, commanderToken, commander);
      commanderApi.setQueueListener(queue => { commanderQueue = queue; });
      commanderApi.subscribeQueue();
      await vi.waitFor(() => expect(commanderQueue).toBeDefined());
    }
    api = new DaemonApiClient(origin, token, agentId);
    const execute = vi.spyOn(api, 'execute');
    const runner = new AgentRunner({
      agent: { publicKey: agentId, secretKeyHex, name }, communityId: workspaceId, rooms: [], supervisorRoot: root,
    } as AgentRuntimeRecord, join(root, 'runtime.json'), {
      workspaceRoot: root, operatorHome: root, agentKind: 'pi', agentBinary: 'pi-acp', mcpBinary: 'fixture', agentEnv: {},
    }, { daemonApi: api });
    running = runner.run({ signal: abort.signal });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({
      requestId: command.id, text: expect.any(String), harnessEnded: true,
    })), { timeout: 5_000 });
    const posts = execute.mock.results.filter((_, index) => execute.mock.calls[index]![0] === 'postRoomMessage');
    expect(posts).toHaveLength(1);
    await posts[0]!.value;
    expect(request.mock.calls.filter(([method]) => method === 'session/prompt')).toHaveLength(1);
    await db.backgroundWork.drain();
    if (commanded) {
      const closing = execute.mock.calls.find(call => call[0] === 'postRoomMessage')![1];
      expect(await api.execute('postRoomMessage', closing as never)).toMatchObject({ completed: true });
      const notices = (await phone.readRoom(roomId, human))!.messages.filter(row => row.text.includes(failure));
      expect(notices.map(row => row.text)).toEqual([`@grunt failed · ${failure}`]);
      await vi.waitFor(() => expect(commanderQueue?.filter(item => item.reason === 'reply')).toMatchObject([
        { parentCommandId: command.id, source: { body: expect.stringContaining(failure) } },
      ]));
      expect((await db.query('SELECT report_outcome FROM agent_commands WHERE id=ANY($1::text[])',
        [commands.map(item => item.id)])).rows).toEqual(commands.map(() => ({ report_outcome: 'failed' })));
      expect((await db.query('SELECT failure_reason FROM agent_turns WHERE request_id=$1', [command.turnRequestId])).rows)
        .toEqual([{ failure_reason: failure }]);
    } else {
      expect((await db.query('SELECT text,reply_to_message_id FROM messages WHERE room_id=$1 AND author_id=$2', [roomId, agentId])).rows)
        .toEqual([{ text: message, reply_to_message_id: tag!.messageId }]);
    }
    expect((await readAgentCommands(db, agentId, roomId)).commands).toEqual([]);
    expect((await db.query('SELECT status FROM agent_turns WHERE request_id=$1', [command.turnRequestId])).rows)
      .toEqual([{ status: 'failed' }]);
  } finally {
    abort.abort();
    await running;
    api?.closeLive();
    commanderApi?.closeLive();
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    await fanout?.stop();
    await db.close();
    start.mockRestore();
    request.mockRestore();
  }
}, 30_000);
