import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { AgentCommand } from '@beeline/api-contract/daemon';
import { AcpClient } from './acp.js';
import { resolveAgentCommand } from './agent-command.js';
import { prepareRoomAgentCredentials } from './agent-home.js';
import { startAgentProcess, stopAgentProcess } from './agent-process.js';
import { AgentRunner } from './agent-runner.js';
import * as antigravity from './antigravity-acp.js';
import { ANTIGRAVITY_WAIT_INSTRUCTION } from './antigravity-acp.js';
import { humanTurn, promptPaths } from './antigravity-acp.test-support.js';
import type { DaemonApiClient } from './daemon-api-client.js';
import { itemPrompt, offlineBatchPrompt } from './place-prompt.js';
import { assembleSessionPrompt } from './prompt-assembly.js';
import * as permissions from './room-permissions.js';
import { identityFromKey, type AgentRuntimeRecord } from './runtime.js';

const mcpFixture = `
const name = process.argv[1];
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === 'initialize'
    ? { protocolVersion: params.protocolVersion, serverInfo: { name, version: '1' }, capabilities: { tools: {} } }
    : method === 'tools/list'
      ? { tools: [{ name, description: 'Local test tool', inputSchema: { type: 'object' } }] }
      : { content: [{ type: 'text', text: 'MCP_FIXTURE_OK ' + name }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
});`;

type ModelRequest = {
  contents: { parts: { text?: string; functionResponse?: unknown }[] }[];
  tools?: { functionDeclarations?: { name: string }[] }[];
};

function modelText(requests: readonly ModelRequest[]): string {
  return requests
    .flatMap(({ contents }) => contents.flatMap(({ parts }) => parts.map(({ text }) => text)))
    .join('\n');
}

function modelToolResults(requests: readonly ModelRequest[]): unknown[] {
  return requests.flatMap(({ contents }) => contents.flatMap(({ parts }) =>
    parts.flatMap(({ functionResponse }) => functionResponse ? [functionResponse] : []),
  ));
}

// BEELINE_TEST_AGY=1 npm test --workspace @beeline/body -- src/antigravity-acp.integration.test.ts
// Only inference is stubbed. The installed ACP server owns slash parsing, hooks and tools.
it.skipIf(process.env.BEELINE_TEST_AGY !== '1')(
  'honors a human command and settles native waits in real Antigravity ACP',
  async () => {
    const home = await mkdtemp(join(tmpdir(), 'beeline-agy-live-'));
    const turns: ModelRequest[] = [];
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    let intentionalGoal = false;
    let stalledRenderStatusChecked = false;
    let stalledRender: 'idle' | 'running' | 'failed' = 'idle';
    const model = createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) body += chunk;
      if (
        !request.url?.startsWith('/v1beta/models/') ||
        !request.url.includes(':streamGenerateContent')
      ) {
        response.writeHead(404).end();
        return;
      }
      const input = JSON.parse(body) as ModelRequest;
      let call: (typeof calls)[number] | undefined;
      if (input.tools?.length) {
        turns.push(input);
        call = calls.shift();
        if (!call && stalledRender === 'running' && !stalledRenderStatusChecked) {
          const task = JSON.stringify(modelToolResults([input])).match(/task id: ([\w-]+\/task-\d+)/i)?.[1];
          if (task) {
            stalledRenderStatusChecked = true;
            call = { name: 'manage_task', args: { Action: 'status', TaskId: task } };
          }
        }
      }
      const finishedGoal =
        intentionalGoal &&
        input.tools?.length &&
        modelText([input]).includes('/goal is a [Slash Command]');
      const part = call
        ? { functionCall: call }
        : { text: stalledRender === 'failed' ? 'The render command timed out.'
          : stalledRender === 'running' ? 'Waiting for the render.'
          : finishedGoal ? 'ACP_FIXTURE_OK <!-- GOAL_COMPLETE -->' : 'ACP_FIXTURE_OK' };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(
        `data: ${JSON.stringify({
          candidates: [
            {
              content: { role: 'model', parts: [part] },
              finishReason: 'STOP',
              index: 0,
            },
          ],
          usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 },
        })}\n\n`,
      );
    });
    let client: AcpClient | undefined;
    let temporaryAlias: string | undefined;
    const deadline = setTimeout(() => {
      if (client) void stopAgentProcess(client).catch(() => undefined);
    }, 15_000);
    try {
      await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
      const address = model.address();
      if (!address || typeof address === 'string') throw new Error('Missing local model port');
      const agent = resolveAgentCommand({ kind: 'antigravity', env: { PATH: process.env.PATH } });
      const privateRoot = join(home, 'agent-home');
      const prepared = await prepareRoomAgentCredentials({
        root: privateRoot,
        operatorHome: home,
        agentKind: 'antigravity',
        skillReleaseId: 'fixture',
      });
      if (prepared.TMPDIR !== join(privateRoot, 'tmp')) temporaryAlias = prepared.TMPDIR;
      client = new AcpClient({
        agentCommand: agent.command,
        agentArgs: [...agent.args, '--disable-telemetry', '--log-file', join(home, 'agy.log')],
        agentCwd: home,
        agentEnv: {
          ...prepared,
          PATH: process.env.PATH ?? '',
          GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${address.port}`,
        },
        resourceScope: 'none',
      });
      const permission = vi.spyOn(client, 'handlePermission');
      await startAgentProcess(client);
      await client.request('authenticate', {
        methodId: 'gemini-api-key',
        _meta: { apiKey: 'local-fixture' },
      });
      const { sessionId } = await client.sessionNew({
        cwd: home,
        mcpServers: [
          ['beeline-agent', 'wake'],
          ['codegraph', 'lookup'],
          ['squire', 'read'],
        ].map(([name, tool]) => ({
          name: name!,
          command: process.execPath,
          args: ['-e', mcpFixture, tool!],
        })),
      });
      const { turnPrefix } = assembleSessionPrompt({
        surface: 'room',
                agentCommand: agent.command,
      });
      const options = { agentCommand: agent.command, names: new Map<string, string>(), turnPrefix };
      const answer = await client.sessionPrompt(
        sessionId,
        offlineBatchPrompt(
          [
            { ...humanTurn, source: { ...humanTurn.source, body: `Keep ${promptPaths} intact.` } },
            {
              ...humanTurn,
              id: 'agent-message',
              reason: 'agent_tag',
              source: {
                ...humanTurn.source,
                agentAuthor: true,
                body: 'Agent context mentions /goal mode and /plan today.',
              },
            },
          ],
          options,
        ),
      );
      expect(answer).toMatchObject({ stopReason: 'end_turn', agentText: 'ACP_FIXTURE_OK' });
      const contextualInput = modelText(turns);
      expect(contextualInput).toContain(promptPaths);
      expect(contextualInput).toContain('In reply to Crayon: The earlier \\/goal discussion.');
      expect(contextualInput).toContain(ANTIGRAVITY_WAIT_INSTRUCTION);
      expect(contextualInput).not.toMatch(
        /is a \[Slash Command\]|GOAL_COMPLETE|Stop hook blocked termination/,
      );
      expect(client.sessionCommandsFor(sessionId).map(({ name }) => name)).toContain(
        'antigravity-guide',
      );
      const exposedTools = turns[0]?.tools?.flatMap(
        ({ functionDeclarations }) => functionDeclarations?.map(({ name }) => name) ?? [],
      );
      expect(exposedTools).toEqual(
        expect.arrayContaining([
          'read_file',
          'run_command',
          'write_file',
          'mcp_beeline-agent_wake',
          'mcp_codegraph_lookup',
          'mcp_squire_read',
        ]),
      );

      const filePath = join(home, 'input.txt');
      await writeFile(filePath, 'ACP_FILE_OK');
      calls.push(
        { name: 'schedule', args: { DurationSeconds: 60, Prompt: 'Local timer test' } },
        { name: 'mcp_beeline-agent_wake', args: { toolSummary: 'Set a Beeline wake' } },
        { name: 'mcp_codegraph_lookup', args: { toolSummary: 'Check CodeGraph' } },
        { name: 'mcp_squire_read', args: { toolSummary: 'Read with Squire' } },
        { name: 'read_file', args: { Path: filePath } },
        {
          name: 'run_command',
          args: {
            CommandLine: "printf '%s' ACP_SHELL_OK",
            WaitMsBeforeAsync: 1000,
            toolSummary: 'Check native shell',
          },
        },
      );
      const waitingTurn = await client.sessionPrompt(
        sessionId,
        'Arrange an asynchronous wake and finish.',
      );
      const modelResults = modelToolResults(turns);
      expect(JSON.stringify(modelResults)).toContain(
        `tool call denied by pre-tool hook: ${ANTIGRAVITY_WAIT_INSTRUCTION}`,
      );
      for (const expected of [
        'MCP_FIXTURE_OK wake',
        'MCP_FIXTURE_OK lookup',
        'MCP_FIXTURE_OK read',
        'ACP_FILE_OK',
        'ACP_SHELL_OK',
      ]) {
        expect(JSON.stringify(modelResults)).toContain(expected);
      }
      expect(waitingTurn).toMatchObject({ stopReason: 'end_turn', agentText: 'ACP_FIXTURE_OK' });
      expect(permission.mock.calls.map(([, params]) => params)).not.toContainEqual(
        expect.objectContaining({ toolCall: expect.objectContaining({ name: 'schedule' }) }),
      );

      if (process.platform === 'linux') {
        const installAntigravityHooksOriginal = antigravity.installAntigravityHooks;
        const renderPath = join(home, 'blocked_render.py');
        await writeFile(renderPath, [
          'import subprocess, sys',
          'producer = "import sys; sys.stderr.buffer.write(b\'x\' * 1048576); sys.stdin.buffer.read()"',
          'child = subprocess.Popen([sys.executable, "-c", producer], stdin=subprocess.PIPE, stderr=subprocess.PIPE)',
          'child.stdin.write(b"x" * 1048576)',
          'child.stdin.close()',
          'child.stderr.read()',
          'child.wait()',
        ].join('\n'));
        const commandLine = `python3 ${JSON.stringify(renderPath)}`;
        stalledRender = 'running';
        const renderStart = turns.length;
        calls.push({ name: 'run_command', args: {
          CommandLine: commandLine,
          WaitMsBeforeAsync: 500,
          toolSummary: 'Render test video',
        } });
        const originalSessionNew = AcpClient.prototype.sessionNew;
        const authenticate = vi.spyOn(AcpClient.prototype, 'sessionNew').mockImplementation(
          async function (this: AcpClient, options) {
            await this.request('authenticate', {
              methodId: 'gemini-api-key', _meta: { apiKey: 'local-fixture' },
            });
            this.on('session/update', ({ update }) => {
              const output = update.rawOutput as { exit_code?: number } | undefined;
              if (update.name === 'run_command' && output?.exit_code === 124)
                stalledRender = 'failed';
            });
            return originalSessionNew.call(this, { ...options, mcpServers: [] });
          },
        );
        const hooks = vi.spyOn(antigravity, 'installAntigravityHooks')
          .mockImplementation((privateHome) => installAntigravityHooksOriginal(privateHome, 3));
        const allowFixture = vi.spyOn(permissions, 'unsandboxedPermissionDecision')
          .mockImplementation(({ toolCall }) =>
            toolCall?.name === 'run_command' &&
            (toolCall.rawInput as { CommandLine?: string })?.CommandLine === commandLine
              ? 'allow' : 'reject');
        const shutdown = new AbortController();
        let queue!: (commands: AgentCommand[]) => void;
        const execute = vi.fn(async (operation: string, _input: unknown) => {
          if (operation === 'getDaemonBootstrap') return { workspaceIds: ['fixture'], storageRooms: [] };
          if (operation === 'listRoomCorners') return { corners: [] };
          if (operation === 'postRoomMessage') return { id: 'posted-reply', createdAt: 1 };
          return {};
        });
        const daemonApi = {
          execute,
          subscribeQueue() {},
          setQueueListener: (listener: typeof queue) => { queue = listener; },
          setConfigChangedListener() {},
          setRoomsChangedListener() {},
          setCornerCompleteListener() {},
          onLiveOpen: () => () => {},
        } as unknown as DaemonApiClient;
        const identity = identityFromKey('01'.repeat(32), 'Fixture');
        const runtime = {
          agent: identity, communityId: 'fixture', rooms: [], supervisorRoot: home,
        } as unknown as AgentRuntimeRecord;
        const runner = new AgentRunner(runtime, join(home, 'runtime.json'), {
          workspaceRoot: home,
          operatorHome: home,
          agentKind: 'antigravity',
          agentBinary: agent.command,
          agentArgs: [...agent.args, '--disable-telemetry'],
          agentEnv: {
            PATH: process.env.PATH ?? '',
            GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${address.port}`,
          },
          mcpBinary: process.execPath,
          readonlyMcpCommand: process.execPath,
        }, { daemonApi });
        const running = runner.run({ signal: shutdown.signal });
        try {
          queue([{
            ...humanTurn, agentId: identity.publicKey,
            source: { ...humanTurn.source, body: 'Render the video and report the result.' },
          }]);
          await vi.waitFor(() => expect(execute).toHaveBeenCalledWith(
            'postAgentTurnReceipt', expect.objectContaining({
              requestId: humanTurn.turnRequestId,
              outcome: 'answered',
              trace: expect.objectContaining({
                attempts: [expect.objectContaining({ tools: expect.arrayContaining([
                  expect.objectContaining({ name: 'run_command', outcome: 'error', durationMs: expect.any(Number) }),
                  expect.objectContaining({ name: 'manage_task', outcome: 'ok' }),
                ]) })],
              }),
            }),
          ), { timeout: 8_000 });
          expect(stalledRenderStatusChecked).toBe(true);
          expect(JSON.stringify(modelToolResults(turns.slice(renderStart)))).toContain('Status: RUNNING');
          expect(allowFixture).toHaveBeenCalled();
          expect(execute.mock.calls).toContainEqual([
            'postRoomMessage', expect.objectContaining({
              requestId: humanTurn.turnRequestId,
              text: expect.stringContaining('The render command timed out.'),
            }),
          ]);
        } finally {
          shutdown.abort();
          await running;
          allowFixture.mockRestore();
          authenticate.mockRestore();
          hooks.mockRestore();
        }
        stalledRender = 'idle';
      }

      intentionalGoal = true;
      const goalStart = turns.length;
      const goalTurn = await client.sessionPrompt(
        sessionId,
        itemPrompt(
          {
            ...humanTurn,
            source: { ...humanTurn.source, body: '/goal Finish this direct human request.' },
          },
          options,
        ),
      );
      expect(goalTurn.stopReason).toBe('end_turn');
      const goalInput = modelText(turns.slice(goalStart));
      expect(goalInput).toContain('text: /goal Finish this direct human request.');
      expect(goalInput).toContain('/goal is a [Slash Command]');
    } finally {
      clearTimeout(deadline);
      if (client) await stopAgentProcess(client);
      model.closeAllConnections();
      await new Promise<void>((resolve) => model.close(() => resolve()));
      if (temporaryAlias) await rm(temporaryAlias, { force: true });
      await rm(home, { recursive: true, force: true });
    }
  },
  20_000,
);
