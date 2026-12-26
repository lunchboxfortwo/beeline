import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { grantedSquireHostRoute } from './host-mcp-route.js';
import type { McpServerWire } from './acp.js';
import { writeIsolatedHarnessFile } from './atomic-private-file.js';
import { ownedCommandModule } from './wait.js';

/** Pi ACP loads this private bridge without contacting optional servers.
 * Their discovery and execution belong to explicit agent tool calls. */
export const PI_MCP_BRIDGE_FILENAME = 'beeline-mcp-bridge.js';

type PiMcpConfig = { mcpServers?: Record<string, Record<string, unknown>>; [key: string]: unknown };
type PiMountedServer = McpServerWire & { cwd?: string };

async function isolatedPiConfig(piHome: string): Promise<PiMcpConfig> {
  try {
    const parsed = JSON.parse(await readFile(resolve(piHome, 'mcp.json'), 'utf8')) as PiMcpConfig;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      console.warn('[body] isolated Pi MCP config could not be read:', error);
    return {};
  }
}

function importedStdioServers(
  config: PiMcpConfig,
  sessionServers: readonly McpServerWire[],
): PiMountedServer[] {
  const owned = new Set(sessionServers.map((server) => server.name));
  return Object.entries(config.mcpServers ?? {}).flatMap(([name, value]) => {
    if (owned.has(name) || !value || value.enabled === false) return [];
    if (
      typeof value.command !== 'string' ||
      (value.args !== undefined &&
        (!Array.isArray(value.args) || !value.args.every((arg) => typeof arg === 'string'))) ||
      (value.env !== undefined &&
        (typeof value.env !== 'object' ||
          !value.env ||
          Array.isArray(value.env) ||
          Object.values(value.env).some((entry) => typeof entry !== 'string'))) ||
      (value.cwd !== undefined && typeof value.cwd !== 'string')
    ) {
      console.warn(
        `[body] Pi bridge cannot mount imported MCP server ${name}; use Pi native MCP for this transport`,
      );
      return [];
    }
    return [
      {
        name,
        command: value.command,
        args: value.args as string[] | undefined,
        ...(typeof value.cwd === 'string' ? { cwd: value.cwd } : {}),
        env: Object.entries(value.env ?? {}).map(([key, entry]) => ({
          name: key,
          value: entry as string,
        })),
      },
    ];
  });
}

function isPiAcpCommand(agentCommand: string | undefined): boolean {
  return Boolean(agentCommand && /(^|[/\\])pi-acp(\.[a-z]+)?$/i.test(agentCommand));
}

/**
 * The extension source for one session's servers.
 *
 * Pure and exported so tests can run the bridge against real stdio processes.
 */
export function piMcpBridgeSource(servers: readonly PiMountedServer[]): string {
  const manifest = servers.map((server) => ({
    name: server.name,
    // Rewritten aliases carry the broker socket even after their original launch is replaced.
    requiresSquireAuthorization:
      !server.env?.some((entry) => entry.name === 'BEELINE_RESOURCE_AUTH_FILE') &&
      (grantedSquireHostRoute([server.name], {
        [server.name]: { command: server.command, args: server.args },
      }) ||
        Boolean(
          server.env?.some((entry) => entry.name === 'TRUSTY_SQUIRE_BROKER_SOCKET' && entry.value),
        )),
    command: server.command,
    args: server.args ?? [],
    ...(server.cwd ? { cwd: server.cwd } : {}),
    env: Object.fromEntries((server.env ?? []).map((entry) => [entry.name, entry.value])),
  }));
  return `${BRIDGE_PREAMBLE}const SERVERS = ${JSON.stringify(manifest, null, 2)};\n${BRIDGE_BODY}`;
}

/**
 * Write the bridge into a pi session's isolated home, if this harness needs it.
 *
 * Returns the config or extension path written, or undefined for another
 * harness. A write failure is logged and does not stop ordinary read tools.
 */
export async function installPiMcpBridge(input: {
  agentCommand?: string;
  /** `PI_CODING_AGENT_DIR` for this session, from the prepared home overlay. */
  piHome?: string;
  servers: readonly McpServerWire[];
}): Promise<string | undefined> {
  if (!isPiAcpCommand(input.agentCommand)) return undefined;
  if (!input.piHome) return undefined;
  const directory = resolve(input.piHome, 'extensions');
  const path = resolve(directory, PI_MCP_BRIDGE_FILENAME);
  try {
    const config = await isolatedPiConfig(input.piHome);
    const servers = [...input.servers, ...importedStdioServers(config, input.servers)];
    if (!servers.length) return undefined;
    // Keep native Pi auto-discovery disabled for these bridge-owned routes.
    const mcpServers = { ...config.mcpServers };
    for (const server of servers)
      mcpServers[server.name] = {
        command: server.command,
        args: server.args ?? [],
        env: Object.fromEntries((server.env ?? []).map((entry) => [entry.name, entry.value])),
        enabled: false,
      };
    await writeIsolatedHarnessFile(
      resolve(input.piHome, 'mcp.json'),
      `${JSON.stringify({ ...config, mcpServers }, null, 2)}\n`,
    );
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeIsolatedHarnessFile(path, piMcpBridgeSource(servers));
    return path;
  } catch (error) {
    console.error('[body] pi MCP bridge could not be written', path, error);
    return undefined;
  }
}

const BRIDGE_PREAMBLE = `// Generated by Beeline for one chat session. Do not edit: it is rewritten on
// every activation. Discovery happens only inside an explicit tool call.
import { readFile } from 'node:fs/promises';
import { answer, ask, runOwned } from ${JSON.stringify(ownedCommandModule())};

`;

const BRIDGE_BODY = `/**
 * One request/response against a short-lived stdio route. Squire's route is
 * only a proxy: its real MCP connection is held by SquireTaskRelay in the
 * helper across these processes and across Pi ACP replacements.
 */
async function callServer(server, request, signal) {
  if (signal?.aborted) throw new Error(server.name + ' call cancelled');
  let child, startError;
  let stderr = '';
  // The route stays in the harness's group and is killed when this call leaves.
  const done = new AbortController();
  const run = runOwned({
    step: server.name, file: server.command, args: server.args,
    env: { ...process.env, ...server.env }, ...(server.cwd ? { cwd: server.cwd } : {}),
    stdin: 'pipe', group: 'caller', captureOutput: false, signal: done.signal,
    onSpawn: (spawned) => {
      child = spawned;
      spawned.once('error', (error) => { startError = error; });
      spawned.stdin.on('error', () => {});
      spawned.stderr.setEncoding('utf8');
      spawned.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2048); });
    },
  });
  const exited = (code, exitSignal) => new Error(
    server.name + ' exited before answering (code ' + code + ', signal ' + exitSignal + ')' +
    (stderr.trim() ? ': ' + stderr.trim() : ': no stderr'),
  );
  try {
    return await answer(server.name, [
      ...(signal ? [signal] : []),
      [child.stdout, 'end', () => exited(null, null)],
    ], (settle) => {
      run.then(({ code, signal: exitSignal }) => settle.reject(exited(code, exitSignal)),
        () => settle.reject(new Error(server.name + ' failed to start: ' + (startError?.message ?? 'spawn failed'))));
      let buffer = '';
      let initialized = false;
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buffer += chunk;
        let newline = buffer.indexOf('\\n');
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line) {
            let message;
            try { message = JSON.parse(line); } catch { message = undefined; }
            if (!initialized && message?.id === 0) {
              if (message.error || !message.result) {
                settle.reject(new Error(server.name + ' initialization failed: ' +
                  boundedText(message.error?.message || 'no initialize result')));
                return;
              }
              initialized = true;
              child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\\n');
              child.stdin.write(JSON.stringify(request) + '\\n');
            } else if (initialized && message?.id === request.id) {
              if (message.error) settle.reject(new Error(boundedText(message.error.message || 'MCP error')));
              else settle.resolve(message.result ?? {});
              return;
            }
          }
          newline = buffer.indexOf('\\n');
        }
      });
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 0,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'beeline-pi-bridge', version: '1.0.0' },
          },
        }) + '\\n',
      );
    });
  } catch (error) {
    if (signal?.aborted) throw new Error(server.name + ' call cancelled');
    throw error;
  } finally {
    done.abort();
    run.catch(() => {});
  }
}

// This generated harness child uses the live helper capability endpoint to find its command.
async function authorizeSquire(signal) {
  const env = SERVERS.find((server) => server.name === 'beeline-agent')?.env;
  if (!env) throw new Error('Squire authorization is unavailable.');
  const endpoint = env.BEELINE_GRANT_RUNNER_FILE
    ? JSON.parse(await readFile(env.BEELINE_GRANT_RUNNER_FILE, 'utf8'))
    : { url: env.BEELINE_GRANT_RUNNER_URL, token: env.BEELINE_GRANT_RUNNER_TOKEN };
  if (!endpoint.url || !endpoint.token) throw new Error('Squire authorization is unavailable.');
  const placeId = env.BEELINE_DAEMON_CORNER_ID || env.BEELINE_DAEMON_ROOM_ID;
  const headers = {
    authorization: 'Bearer ' + endpoint.token,
    'content-type': 'application/json',
    ...(env.BEELINE_PLACE_RESET_ID ? { 'x-beeline-place-reset': env.BEELINE_PLACE_RESET_ID } : {}),
  };
  const invocation = endpoint.invocationId ? { invocationId: endpoint.invocationId } : {};
  const sessionCall = async (payload) => {
    const response = await ask({ url: new URL('/session', endpoint.url) }, {
      method: 'POST', headers, body: JSON.stringify({ placeId, ...invocation, ...payload }), signal,
    });
    const text = (await response.text()).trim();
    const last = text ? JSON.parse(text.split('\\n').at(-1)) : undefined;
    if (last && typeof last === 'object' && 'status' in last && 'value' in last) return last;
    return { status: response.status, value: last };
  };
  const commandFrame = await sessionCall({ action: 'command' });
  const context = commandFrame?.status === 200 ? commandFrame.value : undefined;
  if (!context) throw new Error('Squire requires an active server command.');
  // Pi reads this extension's process output: the wait stays silent.
  const authFrame = await sessionCall({
    action: 'operation',
    operation: 'authorizeSquireCall',
    ...(typeof context.itemId === 'string' && context.itemId ? { commandId: context.itemId } : {}),
    input: { roomId: context.roomId, requestId: context.requestId },
  });
  if (authFrame?.status !== 200) throw new Error('Squire authorization is unavailable.');
  if (authFrame.value?.allowed !== true) throw new Error('Squire requires approval from its owner for this requester.');
}

function catalog(tools, params) {
  const names = params?.describe?.split(',').map(name => name.trim());
  const query = params?.query?.trim().toLowerCase();
  if (names || params?.query !== undefined) {
    const matches = tools.filter(({ name, description }) =>
      names?.includes(name) || (query && (name + ' ' + (description ?? '')).toLowerCase().includes(query)));
    return JSON.stringify(matches.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })));
  }
  const lines = tools.map(({ name, description }) => {
    const summary = (description ?? '').trim().split(/[.!?](?:\\s|$)/, 1)[0].replace(/\\s+/g, ' ');
    const short = summary.length > 72 ? summary.slice(0, 69).replace(/\\s+\\S*$/, '') + '…' : summary;
    return short ? name + ' — ' + short : name;
  });
  lines.push('Pass describe:"name[,name]" or query:"keyword" for full inputSchema, or name + arguments to call.');
  return lines.join('\\n');
}

function boundedText(text) {
  if (Buffer.byteLength(text) <= 32768) return text;
  const bytes = Buffer.from(text);
  return bytes.subarray(0, 6144).toString('utf8') +
    '\\n[Output truncated from ' + bytes.length + ' bytes. Narrow the request for more detail.]\\n' +
    bytes.subarray(-6144).toString('utf8');
}

function textOf(result) {
  const content = Array.isArray(result?.content) ? result.content : [];
  const text = content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\\n');
  return text || 'The tool returned no text.';
}

function labelOf(name) {
  return name.replace(/_/g, ' ').replace(/^./, (first) => first.toUpperCase());
}

export default function (pi) {
  for (const server of SERVERS) pi.registerTool({
    name: server.name + '__mcp',
    label: labelOf(server.name),
    description: 'List tools with {}, inspect schemas with describe (names) or query (keyword), or call with name and arguments.',
    parameters: { type: 'object', properties: { describe: { type: 'string' }, query: { type: 'string' }, name: { type: 'string' }, arguments: { type: 'object', additionalProperties: true } } },
    async execute(toolCallId, params, signal) {
      if (params?.name && server.requiresSquireAuthorization) await authorizeSquire(signal);
      const result = await callServer(server, params?.name ? {
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: params.name, arguments: params.arguments ?? {}, _meta: { beelineToolCallId: toolCallId } },
      } : { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, signal);
      if (result?.isError) throw new Error(boundedText(textOf(result)));
      return { content: [{ type: 'text', text: !params?.name && Array.isArray(result?.tools) ? catalog(result.tools, params) : boundedText(textOf(result)) }], details: {} };
    },
  });
}
`;
