import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { AgentCommand, DaemonOperationMap } from '@beeline/api-contract/daemon';
import { AcpClient } from './acp.js';
import { resolveAgentCommand } from './agent-command.js';
import { prepareRoomAgentCredentials } from './agent-home.js';
import { startAgentProcess, stopAgentProcess } from './agent-process.js';
import { AgentRunner } from './agent-runner.js';
import { ANTIGRAVITY_WAIT_INSTRUCTION } from './antigravity-acp.js';
import { ffmpegRenderScript, humanTurn, promptPaths } from './antigravity-acp.test-support.js';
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

const mcpTools = [
  ['beeline-agent', 'wake'],
  ['codegraph', 'lookup'],
  ['squire', 'read'],
] as const;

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
    let stalledRender: 'idle' | 'running' | 'finished' = 'idle';
    let retryRender: (typeof calls)[number] | undefined;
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
        const results = JSON.stringify(modelToolResults([input]));
        if (!call && retryRender && results.includes('before draining its piped stderr')) {
          call = retryRender;
          retryRender = undefined;
        }
        if (!call && stalledRender === 'running' && !stalledRenderStatusChecked) {
          const task = results.match(/task id: ([\w-]+\/task-\d+)/i)?.[1];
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
        : { text: stalledRender === 'finished' ? 'The corrected render finished.'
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
    }, 25_000);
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
        mcpServers: mcpTools.map(([name, tool]) => ({
          name,
          command: process.execPath,
          args: ['-e', mcpFixture, tool],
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
      const lazyMcp = exposedTools?.includes('call_mcp_tool');
      expect(exposedTools).toEqual(
        expect.arrayContaining([
          'read_file',
          'run_command',
          'write_file',
          ...(lazyMcp ? ['call_mcp_tool'] : mcpTools.map(([server, tool]) => `mcp_${server}_${tool}`)),
        ]),
      );

      const filePath = join(home, 'input.txt');
      await writeFile(filePath, 'ACP_FILE_OK');
      calls.push(
        { name: 'schedule', args: { DurationSeconds: 60, Prompt: 'Local timer test' } },
        ...mcpTools.map(([server, tool]) => lazyMcp
          ? { name: 'call_mcp_tool', args: { ServerName: server, ToolName: tool, Arguments: {} } }
          : { name: `mcp_${server}_${tool}`, args: { toolSummary: `Call ${tool}` } }),
        { name: 'read_file', args: { Path: filePath } },
        {
          name: 'run_command',
          args: {
            CommandLine: "sleep 4; printf '%s' ACP_SHELL_OK",
            WaitMsBeforeAsync: 10000,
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
        const quietPath = join(home, 'quiet_render.py');
        await writeFile(join(home, 'progress-target.txt'), '');
        await symlink('progress-target.txt', join(home, 'progress.txt'));
        const ffmpegMajor = execFileSync('ffmpeg', ['-version'], { encoding: 'utf8' })
          .match(/^ffmpeg version n?(\d+)/)?.[1];
        for (const options of [
          '"quiet"',
          Number(ffmpegMajor) >= 7 ? '"quiet", "-autorotate"' : '"quiet", "-autorotate", "1"',
          '"quiet", "-stats", "-nostats"',
          '"quiet", "-progress", "progress" + ".txt"',
        ]) {
          await writeFile(quietPath, ffmpegRenderScript
            .replace('"debug"', options)
            .replace('print("RENDER_COMPLETE")', 'time.sleep(1)\nprint("QUIET_RENDER_COMPLETE")'));
          const quietStart = turns.length;
          calls.push({ name: 'run_command', args: {
            CommandLine: `python3 ${JSON.stringify(quietPath)}`,
            WaitMsBeforeAsync: 500,
            toolSummary: 'Render with FFmpeg logging silenced',
          } });
          const quietTurn = await client.sessionPrompt(sessionId, 'Run the quiet background render.');
          expect(quietTurn.stopReason).toBe('end_turn');
          expect(JSON.stringify(modelToolResults(turns.slice(quietStart))), options).toMatch(
            /task id: [\w-]+\/task-\d+/i,
          );
          expect(quietTurn.updates.map(({ update }) => update), options).toContainEqual(expect.objectContaining({
            name: 'run_command',
            rawOutput: expect.objectContaining({ exit_code: 0, output: expect.stringContaining('QUIET_RENDER_COMPLETE') }),
          }));
        }
        expect(await readFile(join(home, 'progress-target.txt'), 'utf8')).toContain('progress=end');

        const renderPath = join(home, 'blocked_render.py');
        await symlink('/dev/stderr', join(home, 'stderr.txt'));
        for (const args of [
          '"-progress", "stderr" + ".txt"',
          '"-stats", "-passlogfile", "-no" + "stats"',
        ]) {
          await writeFile(renderPath, ffmpegRenderScript
            .replace('"debug"', '"quiet", "-stats_period", "0.000001"')
            .replace('"-i", "-",', `"-i", "-", ${args},`));
          const start = turns.length;
          calls.push({ name: 'run_command', args: {
            CommandLine: `python3 ${JSON.stringify(renderPath)}`,
            WaitMsBeforeAsync: 500,
            toolSummary: 'Render with FFmpeg',
          } });
          const blockedTurn = await client.sessionPrompt(sessionId, 'Run the background render.');
          expect(blockedTurn.stopReason).toBe('end_turn');
          expect(JSON.stringify(modelToolResults(turns.slice(start))), args).toContain('before draining its piped stderr');
        }

        const correctedPath = join(home, 'corrected_render.py');
        await writeFile(renderPath, ffmpegRenderScript);
        await writeFile(correctedPath, ffmpegRenderScript
          .replace('child =', 'diagnostics = tempfile.TemporaryFile()\nchild =')
          .replace('stderr=subprocess.PIPE', 'stderr=diagnostics')
          .replace('errors = child.stderr.read()\nif child.wait():', 'exit_code = child.wait()\ndiagnostics.seek(0)\nerrors = diagnostics.read()\nif exit_code:')
          .replace('print(', 'time.sleep(4)\nprint('));
        const commandLine = `python3 ${JSON.stringify(renderPath)}`;
        const correctedCommand = `python3 ${JSON.stringify(correctedPath)}`;
        stalledRender = 'running';
        const renderStart = turns.length;
        calls.push({ name: 'run_command', args: {
          CommandLine: commandLine,
          WaitMsBeforeAsync: 500,
          toolSummary: 'Render test video',
        } });
        retryRender = { name: 'run_command', args: {
          CommandLine: correctedCommand,
          WaitMsBeforeAsync: 500,
          toolSummary: 'Retry with stderr redirected',
        } };
        const originalSessionNew = AcpClient.prototype.sessionNew;
        const authenticate = vi.spyOn(AcpClient.prototype, 'sessionNew').mockImplementation(
          async function (this: AcpClient, options) {
            await this.request('authenticate', {
              methodId: 'gemini-api-key', _meta: { apiKey: 'local-fixture' },
            });
            this.on('session/update', ({ update }) => {
              const output = update.rawOutput as { exit_code?: number; output?: string } | undefined;
              if (update.name === 'run_command' && output?.exit_code === 0 &&
                  output.output?.includes('RENDER_COMPLETE'))
                stalledRender = 'finished';
            });
            return originalSessionNew.call(this, { ...options, mcpServers: [] });
          },
        );
        const allowFixture = vi.spyOn(permissions, 'unsandboxedPermissionDecision')
          .mockImplementation(({ toolCall }) =>
            toolCall?.name === 'run_command' &&
            [commandLine, correctedCommand].includes((toolCall.rawInput as { CommandLine?: string })?.CommandLine ?? '')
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
                  expect.objectContaining({ name: 'run_command', outcome: 'refused', durationMs: expect.any(Number) }),
                  expect.objectContaining({ name: 'run_command', outcome: 'ok', durationMs: expect.any(Number) }),
                  expect.objectContaining({ name: 'manage_task', outcome: 'ok' }),
                ]) })],
              }),
            }),
          ), { timeout: 8_000 });
          expect(stalledRenderStatusChecked).toBe(true);
          const renderResults = JSON.stringify(modelToolResults(turns.slice(renderStart)));
          expect(renderResults).toContain('before draining its piped stderr');
          expect(renderResults).toContain('Status: RUNNING');
          expect(allowFixture).toHaveBeenCalled();
          const receipt = execute.mock.calls.find(([operation]) => operation === 'postAgentTurnReceipt')
            ?.[1] as DaemonOperationMap['postAgentTurnReceipt']['input'];
          expect(receipt.trace?.attempts[0]?.tools.find(
            ({ name, outcome }) => name === 'run_command' && outcome === 'ok',
          )?.durationMs).toBeGreaterThan(3_000);
          expect(execute.mock.calls).toContainEqual([
            'postRoomMessage', expect.objectContaining({
              requestId: humanTurn.turnRequestId,
              text: expect.stringContaining('The corrected render finished.'),
            }),
          ]);
        } finally {
          shutdown.abort();
          await running;
          allowFixture.mockRestore();
          authenticate.mockRestore();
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
  30_000,
);
