import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { AgentCommand } from '@beeline/api-contract/daemon';
import { afterEach, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { TokenAuth } from '../../server/src/auth.js';
import { PgliteListenClient } from '../../server/src/test-support-postgres-live.test-support.js';
import { insertCornerFacts, migratedDatabase } from '../../server/src/test-support.js';
import { agentCornerCheckoutPaths } from './agent-corner-checkout.js';
import { installPiSystemPrompt } from './pi-session-instructions.js';
import { itemPrompt, memberThreads } from './place-prompt.js';
import { assembleSessionPrompt } from './prompt-assembly.js';
import { identityFromKey, retireStoredPiProfileLabels, type AgentRuntimeRecord } from './runtime.js';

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
  expect(count(system, 'Use your current Beeline identity')).toBe(1);
  expect(system).not.toContain('Grunt');
  const dormant = join(root, 'rooms', 'dormant', 'agent-home', 'pi', 'SYSTEM.md');
  await mkdir(join(root, 'rooms', 'dormant', 'agent-home', 'pi'), { recursive: true });
  await writeFile(dormant, 'You are Minerva in Beeline. Stay Minerva in every reply, including when a tool or permission blocks you.\nSoul (Minerva): Take care.\n');
  await retireStoredPiProfileLabels(root);
  const cleaned = readFileSync(dormant, 'utf8');
  expect(cleaned).not.toContain('Minerva');
  expect(cleaned).toContain('Soul: Take care.');

});

// BEELINE_TEST_BUILT=1 runs the same fixture against the compiled helper and server.
it.each(['person tag', 'thread tag', 'Cursor tag', 'commanded batch', 'empty output', 'harness exit', 'helper disconnect', 'retry and prompt echo tag'])('settles an invocation with %s', async (scenario) => {
  const built = process.env.BEELINE_TEST_BUILT === '1';
  const [
    { readAgentCommands }, { ConnectionPresence }, { DaemonService }, { LiveHub }, { PhoneService },
    { PostgresLiveListener }, { createBeelineServer }, { AcpClient }, { AgentRunner }, { DaemonApiClient },
  ] = [
    await (built ? import('../../server/dist/agent-command.js') : import('../../server/src/agent-command.js')),
    await (built ? import('../../server/dist/connection-presence.js') : import('../../server/src/connection-presence.js')),
    await (built ? import('../../server/dist/daemon-service.js') : import('../../server/src/daemon-service.js')),
    await (built ? import('../../server/dist/live.js') : import('../../server/src/live.js')),
    await (built ? import('../../server/dist/phone-service.js') : import('../../server/src/phone-service.js')),
    await (built ? import('../../server/dist/postgres-live.js') : import('../../server/src/postgres-live.js')),
    await (built ? import('../../server/dist/server.js') : import('../../server/src/server.js')),
    await (built ? import('../dist/acp.js') : import('./acp.js')),
    await (built ? import('../dist/agent-runner.js') : import('./agent-runner.js')),
    await (built ? import('../dist/daemon-api-client.js') : import('./daemon-api-client.js')),
  ] as [
    typeof import('../../server/src/agent-command.js'), typeof import('../../server/src/connection-presence.js'),
    typeof import('../../server/src/daemon-service.js'), typeof import('../../server/src/live.js'),
    typeof import('../../server/src/phone-service.js'), typeof import('../../server/src/postgres-live.js'),
    typeof import('../../server/src/server.js'), typeof import('./acp.js'), typeof import('./agent-runner.js'),
    typeof import('./daemon-api-client.js'),
  ];
  const root = mkdtempSync(join(tmpdir(), 'beeline-pi-quota-turn-'));
  roots.push(root);
  const db = await migratedDatabase();
  const workspaceId = randomUUID(), parentId = randomUUID(), human = 'a'.repeat(64);
  const commander = 'c'.repeat(64), commanded = !scenario.endsWith('tag');
  const recovered = scenario === 'retry and prompt echo tag';
  const roomId = scenario === 'person tag' || recovered ? parentId : randomUUID();
  const livePi = scenario === 'thread tag' && process.env.BEELINE_TEST_PI_ACP;
  const cursor = scenario === 'Cursor tag';
  const cursorLaunch = cursor ? (await (built ? import('../dist/agent-command.js') : import('./agent-command.js'))).cursorAcpBridgeLaunch() : undefined;
  const secretKeyHex = '01'.repeat(32);
  const { publicKey: agentId, name } = identityFromKey(secretKeyHex, 'Grunt');
  const message = 'Grunt router: all model routes are cooling down.';
  const privateDetail = 'private provider detail from Cursor';
  const status = scenario === 'thread tag' ? 504 : 429;
  const providerFailure = !recovered && !['empty output', 'harness exit'].includes(scenario);
  const quiet = scenario === 'empty output';
  const failure = quiet ? ''
    : scenario === 'harness exit' ? 'ACP agent exited (signal SIGKILL)'
    : cursor ? `Stopped: my model provider returned an error (${status}).`
    : `Stopped: HTTP ${status} · ${message}`;
  const providerBody = { error: { type: 'server_error', code: 'routes_cooling_down', message } };
  const errorMessage = `${status}: ${JSON.stringify(providerBody)}`;
  const answer = 'I can take a look at that.';
  const sessionId = randomUUID();
  const interrupted = Promise.withResolvers<void>();
  let prompts = 0;
  let modelRequests = 0;
  const modelServer = livePi ? createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/chat/completions') modelRequests++;
    req.resume();
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(providerBody));
  }) : undefined;
  const startProcess = AcpClient.prototype.startProcess;
  const sendRequest = AcpClient.prototype.request;
  const start = vi.spyOn(AcpClient.prototype, 'startProcess').mockImplementation(async function (signal) {
    if (livePi || cursor) return startProcess.call(this, signal);
    this.alive = true;
  });
  const request = vi.spyOn(AcpClient.prototype, 'request').mockImplementation(async function (method, params) {
    if (cursor) {
      if (method === 'session/prompt') prompts++;
      return sendRequest.call(this, method, params);
    }
    if (livePi) {
      if (method === 'session/new') {
        const piDir = this.agentEnv.PI_CODING_AGENT_DIR!;
        await writeFile(join(piDir, 'models.json'), JSON.stringify({ providers: { fixture: {
          baseUrl: `http://127.0.0.1:${(modelServer!.address() as AddressInfo).port}`,
          api: 'openai-completions', apiKey: 'local-stub', models: [{ id: 'test-model', name: 'Test model' }],
        } } }));
        await writeFile(join(piDir, 'settings.json'), JSON.stringify({
          defaultProvider: 'fixture', defaultModel: 'test-model',
          retry: { enabled: false, provider: { maxRetries: 0 } },
        }));
      }
      if (method === 'session/prompt') prompts++;
      return sendRequest.call(this, method, params);
    }
    if (method === 'session/new') return { sessionId };
    if (method !== 'session/prompt') throw new Error(`Unexpected ACP method ${method}`);
    if (++prompts === 1 && scenario === 'helper disconnect') {
      await interrupted.promise;
      throw new Error('Harness ended with the disconnected helper');
    }
    if (scenario === 'empty output') return { stopReason: 'end_turn' };
    if (scenario === 'harness exit') throw new Error(failure);
    const directory = join(this.agentEnv.PI_CODING_AGENT_DIR!, 'sessions', 'fixture');
    await mkdir(directory, { recursive: true });
    const { prompt } = params as { prompt: Array<{ text: string }> };
    if (recovered) {
      for (const text of ['Retrying (attempt 1/2, waiting 2s)...', 'I', 'Retry finished, resuming.\n', prompt[0]!.text, answer]) {
        this.emit('session/update', { sessionId, update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text },
        } });
      }
    }
    const recorded = [
      { role: 'user', content: prompt },
      { role: 'assistant', content: [], stopReason: 'error', errorMessage },
      ...(recovered ? [{ role: 'assistant', content: [{ type: 'text', text: `${prompt[0]!.text}\n${answer}` }], stopReason: 'stop' }] : []),
    ];
    await writeFile(join(directory, `fixture_${sessionId}.jsonl`), recorded.map((entry) =>
      JSON.stringify({ type: 'message', message: { ...entry, timestamp: Date.now() } })).join('\n') + '\n');
    return { stopReason: 'end_turn' };
  });
  let abort = new AbortController();
  let server: ReturnType<typeof createBeelineServer> | undefined;
  let connectionPresence: InstanceType<typeof ConnectionPresence> | undefined;
  let fanout: InstanceType<typeof PostgresLiveListener> | undefined;
  let api: InstanceType<typeof DaemonApiClient> | undefined;
  let commanderApi: InstanceType<typeof DaemonApiClient> | undefined;
  let running: ReturnType<InstanceType<typeof AgentRunner>['run']> | undefined;
  try {
    if (modelServer) await new Promise<void>(resolve => modelServer.listen(0, '127.0.0.1', resolve));
    if (cursor) {
      const terminalResult = { type: 'result', subtype: 'error', result: `429 Too Many Requests. ${privateDetail}` };
      await writeFile(join(root, 'cursor-agent'), `#!${process.execPath}\nif (process.argv.includes('--print')) console.log(${JSON.stringify(JSON.stringify(terminalResult))});\n`, { mode: 0o700 });
    }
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
    if (roomId !== parentId) {
      await db.query("INSERT INTO rooms(id,workspace_id,parent_id,name) VALUES($1,$2,$3,'Thread')", [roomId, workspaceId, parentId]);
      await insertCornerFacts(db, { cornerId: roomId, ownerAgentId: agentId });
    }
    if (commanded) {
      await db.query("INSERT INTO identities(id,kind,name,handle) VALUES($1,'agent','Commander','commander')", [commander]);
      await db.query('INSERT INTO agents(agent_id,owner_id) VALUES($1,$2)', [commander, human]);
      await db.query("INSERT INTO memberships(workspace_id,room_id,identity_id,role) VALUES($1,NULL,$3,'member'),($1,$2,$3,'member')",
        [workspaceId, parentId, commander]);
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
    connectionPresence = new ConnectionPresence(db, live);
    server = createBeelineServer({
      database: db, phone, daemon, live, connectionPresence, mediaMaximumBytes: 1,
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
    const runtime = {
      agent: { publicKey: agentId, secretKeyHex, name }, communityId: workspaceId, rooms: [], supervisorRoot: root,
    } as AgentRuntimeRecord;
    let workerSocket: WebSocket | undefined;
    const startWorker = () => {
      const client = api = new DaemonApiClient(origin, token, agentId, fetch,
        (url, protocols, options) => workerSocket = new WebSocket(url, protocols, options));
      const execute = vi.spyOn(client, 'execute');
      const runner = new AgentRunner(runtime, join(root, 'runtime.json'), {
        workspaceRoot: root, operatorHome: root, agentKind: cursor ? 'cursor' : 'pi',
        agentBinary: cursorLaunch?.command ?? (livePi || 'pi-acp'), agentArgs: cursorLaunch?.args, mcpBinary: 'fixture',
        agentEnv: cursor ? { PATH: [root, process.env.PATH].join(delimiter) } : livePi ? { PATH: process.env.PATH! } : {},
      }, { daemonApi: client });
      running = runner.run({ signal: abort.signal });
      return execute;
    };
    let execute = startWorker();
    if (scenario === 'helper disconnect') {
      const disconnectedWorker = execute;
      await vi.waitFor(() => expect(prompts).toBe(1), { timeout: 5_000 });
      const readTurn = async () => (await db.query<{ status: string; invocation_id: string }>(
        'SELECT status,invocation_id FROM agent_turns WHERE request_id=$1', [command.turnRequestId])).rows[0];
      const originalTurn = await readTurn();
      expect(originalTurn).toMatchObject({ status: 'working', invocation_id: expect.any(String) });
      expect(execute).not.toHaveBeenCalledWith('postRoomMessage', expect.anything());
      workerSocket!.terminate();
      api!.closeLive();
      abort.abort();
      await running;
      interrupted.resolve();
      await vi.waitFor(async () => expect(await readTurn()).toMatchObject({ ...originalTurn, status: 'cancelled' }), { timeout: 5_000 });
      expect(disconnectedWorker).not.toHaveBeenCalledWith('postRoomMessage', expect.anything());
      expect((await readAgentCommands(db, agentId, roomId)).commands.map(item => item.id)).toEqual(commands.map(item => item.id));
      expect(commanderQueue?.filter(item => item.reason === 'reply')).toEqual([]);
      abort = new AbortController();
      execute = startWorker();
      await vi.waitFor(async () => {
        const restartedTurn = await readTurn();
        expect(restartedTurn).toMatchObject({ invocation_id: expect.any(String) });
        expect(restartedTurn?.invocation_id).not.toBe(originalTurn!.invocation_id);
      }, { timeout: 5_000 });
    }
    await vi.waitFor(() => expect(execute).toHaveBeenCalledWith('postRoomMessage', expect.objectContaining({
      requestId: command.id, text: expect.any(String), harnessEnded: true,
    })), { timeout: 5_000 });
    const posts = execute.mock.results.filter((_, index) => execute.mock.calls[index]![0] === 'postRoomMessage');
    expect(posts).toHaveLength(1);
    await posts[0]!.value;
    expect(prompts).toBe(scenario === 'helper disconnect' ? 2 : 1);
    if (livePi) expect(modelRequests).toBeGreaterThan(0);
    await db.backgroundWork.drain();
    const closing = execute.mock.calls.find(call => call[0] === 'postRoomMessage')![1];
    expect(await api!.execute('postRoomMessage', closing as never)).toMatchObject({ completed: true });
    const transcript = (await phone.readRoom(roomId, human))!.messages;
    const notices = transcript.filter(row =>
      recovered || providerFailure ? row.author.pubkey === agentId : quiet ? row.author.pubkey === agentId || /failed/.test(row.text) : row.text.includes(failure));
    expect(notices.map(row => row.text)).toEqual(quiet ? [] : [recovered ? answer : providerFailure ? failure : `@grunt failed · ${failure}`]);
    if (cursor) expect(transcript.map(row => row.text).join('\n')).not.toContain(privateDetail);
    if (commanded && quiet) {
      expect((await db.query('SELECT report_outcome FROM agent_commands WHERE id=ANY($1::text[])',
        [commands.map(item => item.id)])).rows).toEqual(commands.map(() => ({ report_outcome: 'complete' })));
      expect((await db.query('SELECT failure_reason FROM agent_turns WHERE request_id=$1', [command.turnRequestId])).rows)
        .toEqual([{ failure_reason: null }]);
    } else if (commanded) {
      await vi.waitFor(() => expect(commanderQueue?.filter(item => item.reason === 'reply')).toMatchObject([
        { parentCommandId: command.id, source: { body: expect.stringContaining(failure) } },
      ]));
      expect((await db.query('SELECT report_outcome FROM agent_commands WHERE id=ANY($1::text[])',
        [commands.map(item => item.id)])).rows).toEqual(commands.map(() => ({ report_outcome: 'failed' })));
      expect((await db.query('SELECT failure_reason FROM agent_turns WHERE request_id=$1', [command.turnRequestId])).rows)
        .toEqual([{ failure_reason: failure }]);
    }
    if (providerFailure) {
      expect((await db.query('SELECT text,reply_to_message_id FROM messages WHERE room_id=$1 AND author_id=$2', [roomId, agentId])).rows)
        .toEqual([{ text: failure, reply_to_message_id: tag?.messageId ?? command.sourceMessageId ?? command.id }]);
    }
    expect((await readAgentCommands(db, agentId, roomId)).commands).toEqual([]);
    expect((await db.query('SELECT status FROM agent_turns WHERE request_id=$1', [command.turnRequestId])).rows)
      .toEqual([{ status: recovered || quiet ? 'complete' : 'failed' }]);
    if (quiet) {
      // A reconnecting helper finds nothing owed: the quiet close is not redelivered.
      workerSocket!.terminate();
      api!.closeLive();
      abort.abort();
      await running;
      abort = new AbortController();
      const reconnected = startWorker();
      await vi.waitFor(() => expect(reconnected.mock.calls.map(call => call[0])).toContain('getDaemonBootstrap'), { timeout: 5_000 });
      await db.backgroundWork.drain();
      expect(prompts).toBe(1);
      expect((await readAgentCommands(db, agentId, roomId)).commands).toEqual([]);
    }
  } finally {
    abort.abort();
    await running;
    interrupted.resolve();
    api?.closeLive();
    commanderApi?.closeLive();
    if (modelServer?.listening) await new Promise<void>(resolve => modelServer.close(() => resolve()));
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    await connectionPresence?.stop();
    await fanout?.stop();
    await db.close();
    start.mockRestore();
    request.mockRestore();
  }
}, 30_000);
