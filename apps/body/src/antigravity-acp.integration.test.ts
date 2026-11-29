import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { AcpClient } from './acp.js';
import { resolveAgentCommand } from './agent-command.js';
import { prepareRoomAgentCredentials } from './agent-home.js';
import { startAgentProcess, stopAgentProcess } from './agent-process.js';
import { ANTIGRAVITY_WAIT_INSTRUCTION } from './antigravity-acp.js';
import { humanTurn, promptPaths } from './antigravity-acp.test-support.js';
import { itemPrompt, offlineBatchPrompt } from './place-prompt.js';
import { assembleSessionPrompt } from './prompt-assembly.js';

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

// BEELINE_TEST_AGY=1 npm test --workspace @beeline/body -- src/antigravity-acp.integration.test.ts
// Only inference is stubbed. The installed ACP server owns slash parsing, hooks and tools.
it.skipIf(process.env.BEELINE_TEST_AGY !== '1')(
  'honors a human command, escapes context, and rejects a native timer in real Antigravity ACP',
  async () => {
    const home = await mkdtemp(join(tmpdir(), 'beeline-agy-live-'));
    const turns: ModelRequest[] = [];
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    let intentionalGoal = false;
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
      }
      const finishedGoal =
        intentionalGoal &&
        input.tools?.length &&
        modelText([input]).includes('/goal is a [Slash Command]');
      const part = call
        ? { functionCall: call }
        : { text: finishedGoal ? 'ACP_FIXTURE_OK <!-- GOAL_COMPLETE -->' : 'ACP_FIXTURE_OK' };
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
        agentName: 'Bee',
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
      const modelResults = turns.flatMap(({ contents }) =>
        contents
          .flatMap(({ parts }) => parts)
          .map(({ functionResponse }) => functionResponse)
          .filter(Boolean),
      );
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
