import { constants } from 'node:fs';
import { access, lstat, mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { writePrivateFileAtomically } from './atomic-private-file.js';

export const ANTIGRAVITY_WAIT_INSTRUCTION =
  'Never call the native Antigravity schedule tool. For a timed or event-based wait, use Beeline wake and end the turn.';

const COMMAND_LIMIT_SECONDS = 30 * 60;
const GNU_TIMEOUT = '/usr/bin/timeout';

function shellWord(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

// ACP waits for native non-daemon commands even after the model is done.
// Give a deadlocked command a real exit so Antigravity can report it and continue.
function commandLimitHook(seconds: number) {
  const program = [
    "const { args } = JSON.parse(require('node:fs').readFileSync(0, 'utf8')).toolCall;",
    "const output = { decision: 'allow' };",
    "const original = args?.CommandLine;",
    "if (typeof original === 'string' && original.trim() && args.IsDaemon !== true) {",
    "  const [timeout, limit] = process.argv.slice(1);",
    "  const shellWord = " + shellWord.toString() + ";",
    "  const command = [timeout, '--verbose', '--kill-after=5s', limit, '/bin/bash', '-c', original];",
    "  output.overwrite = { CommandLine: 'exec ' + command.map(shellWord).join(' ') };",
    "}",
    "process.stdout.write(JSON.stringify(output));",
  ].join('\n');
  return {
    type: 'command',
    command: [process.execPath, '-e', program, GNU_TIMEOUT, seconds + 's'].map(shellWord).join(' '),
    timeout: 5,
  };
}

export class AntigravityHooksError extends Error {
  constructor(cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super('Antigravity could not install its tool hooks (' + detail + ').', { cause });
    this.name = 'AntigravityHooksError';
  }
}

export function isAntigravityAcpHarness(command: string | undefined): boolean {
  return Boolean(command && /(^|[/\\])agy(\.[a-z]+)?$/i.test(command));
}

// ACP expands bare default commands anywhere in the input, including chat history.
// Match whole whitespace-delimited tokens so URL and path suffixes are preserved.
const DEFAULT_COMMAND =
  /(?<!\S)\/(?:agy-customizations|antigravity-guide|boost|browser|compact|goal|grill-me|learn|plan|run-workflow|schedule|swarm|teamwork)(?=\s|$)/g;

export function escapeAntigravitySlashCommands(text: string): string {
  return text.replace(DEFAULT_COMMAND, '\\$&');
}

async function readHooks(path: string): Promise<Record<string, unknown>> {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!file) return {};
  try {
    if (!(await file.stat()).isFile()) throw new Error(`Expected an ordinary hook file at ${path}`);
    return JSON.parse(await file.readFile('utf8')) as Record<string, unknown>;
  } finally {
    await file.close();
  }
}

/** Install the native tool hooks in the private home before ACP starts. */
export async function installAntigravityHooks(
  privateHome: string,
  commandLimitSeconds = COMMAND_LIMIT_SECONDS,
): Promise<void> {
  const gemini = join(privateHome, '.gemini');
  const config = join(gemini, 'config');
  for (const dir of [gemini, config]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!(await lstat(dir)).isDirectory())
      throw new Error(`Expected an ordinary directory at ${dir}`);
  }
  const path = join(config, 'hooks.json');
  // Native timers run without an ACP permission request.
  const denial = JSON.stringify({ decision: 'deny', reason: ANTIGRAVITY_WAIT_INSTRUCTION });
  const hook = { type: 'command', command: `printf '%s\\n' '${denial}'`, timeout: 5 };
  const hooks = await readHooks(path);
  hooks['beeline-wake'] = { enabled: true, PreToolUse: [{ matcher: '^schedule$', hooks: [hook] }] };
  delete hooks['beeline-command-limit'];
  if (process.platform === 'linux' && await access(GNU_TIMEOUT, constants.X_OK).then(() => true, () => false)) {
    hooks['beeline-command-limit'] = {
      enabled: true,
      PreToolUse: [{ matcher: '^run_command$', hooks: [commandLimitHook(commandLimitSeconds)] }],
    };
  }
  await writePrivateFileAtomically(path, `${JSON.stringify(hooks, null, 2)}\n`);
}
