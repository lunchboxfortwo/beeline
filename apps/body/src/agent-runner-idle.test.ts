import type { AgentCommand } from '@beeline/api-contract/daemon';
import { mkdtemp, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { roomSessionTmpDir } from './agent-home.js';
import { DEFAULT_SESSION_IDLE_MS } from './agent-process.js';
import { AgentRunner } from './agent-runner.js';
import type { DaemonApiClient } from './daemon-api-client.js';
import { identityFromKey, type AgentRuntimeRecord } from './runtime.js';

const acpFixture = `
const { writeFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
  if (method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: {} });
  if (method === 'session/new') reply({ sessionId: 'fixture' });
  if (method === 'session/prompt') {
    writeFileSync(process.argv[2], String(process.pid));
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', method: 'session/update',
      params: { sessionId: 'fixture', update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Answered' }
      } }
    }) + '\\n');
    reply({ stopReason: 'end_turn' });
  }
});
`;

it('reaps an idle Antigravity process on time while queue snapshots continue arriving', async () => {
  const root = await mkdtemp(join(tmpdir(), 'beeline-runner-idle-'));
  const shutdown = new AbortController();
  let running: ReturnType<AgentRunner['run']> | undefined;
  try {
    const adapter = join(root, 'agy');
    const pidFile = join(root, 'adapter.pid');
    await writeFile(adapter, `#!${process.execPath}\n${acpFixture}`, { mode: 0o700 });
    const secretKeyHex = '01'.repeat(32);
    const { publicKey, name } = identityFromKey(secretKeyHex, 'Agent');
    const runtime = {
      agent: { publicKey, secretKeyHex, name },
      communityId: 'workspace',
      rooms: [],
      supervisorRoot: root,
    } as unknown as AgentRuntimeRecord;
    let queue!: (commands: AgentCommand[], completed?: string[]) => void;
    let completedAt: number | undefined;
    async function execute(operation: string, input: { outcome?: string }) {
      if (operation === 'getDaemonBootstrap') return { workspaceIds: ['workspace'], storageRooms: [] };
      if (operation === 'listRoomCorners') return { corners: [] };
      if (operation === 'postRoomMessage') return { id: 'reply', createdAt: 1 };
      if (operation === 'postAgentTurnReceipt' && input.outcome === 'answered') completedAt = Date.now();
      return {};
    }
    const api = {
      execute,
      subscribeQueue() {},
      setQueueListener: (listener: typeof queue) => { queue = listener; },
      setConfigChangedListener() {},
      setRoomsChangedListener() {},
      setCornerCompleteListener() {},
      onLiveOpen: () => () => {},
    } as unknown as DaemonApiClient;
    const runner = new AgentRunner(runtime, join(root, 'runtime.json'), {
      workspaceRoot: root,
      operatorHome: root,
      agentKind: 'antigravity',
      agentBinary: adapter,
      agentArgs: [pidFile],
      agentEnv: {},
      mcpBinary: process.execPath,
    }, { daemonApi: api });
    running = runner.run({ signal: shutdown.signal });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    queue([{
      id: 'turn', turnRequestId: 'turn', agentId: publicKey, roomId: 'room', returnRoomId: 'room',
      createdAt: 1, action: 'input', reason: 'human_tag', rootCommandId: 'turn',
      rootSourceMessageId: 'message', sourceMessageId: 'message', agentDepth: 0,
      source: { id: 'message', authorId: 'human', body: 'Answer this', attachments: [], createdAt: 1, type: 'message' },
    }]);
    await vi.waitFor(() => expect(completedAt).toBeDefined());
    queue([], ['turn']);
    await vi.advanceTimersByTimeAsync(0);

    const pid = Number(await readFile(pidFile, 'utf8'));
    const alive = () => process.kill(pid, 0);
    expect(alive()).toBe(true);

    await vi.advanceTimersByTimeAsync(completedAt! + DEFAULT_SESSION_IDLE_MS - 1 - Date.now());
    queue([], ['other-room-turn']);
    await vi.advanceTimersByTimeAsync(0);
    expect(alive()).toBe(true);

    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(alive).toThrow(expect.objectContaining({ code: 'ESRCH' })));
  } finally {
    vi.useRealTimers();
    shutdown.abort();
    await running;
    const scratchLink = roomSessionTmpDir(join(root, 'rooms', 'room', 'agent-home'));
    if (await readlink(scratchLink).catch(() => undefined)) await rm(scratchLink, { force: true });
    await rm(root, { recursive: true, force: true });
  }
});
