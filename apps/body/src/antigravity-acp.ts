import { constants } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { writePrivateFileAtomically } from './atomic-private-file.js';

export const ANTIGRAVITY_WAIT_INSTRUCTION =
  'Never call the native Antigravity schedule tool. For a timed or event-based wait, use Beeline wake and end the turn.';

export class AntigravityScheduleGuardError extends Error {
  constructor(cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`Antigravity could not install its timer hook (${detail}).`, { cause });
    this.name = 'AntigravityScheduleGuardError';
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

/** Native timers run without an ACP permission request. Deny them before execution. */
export async function installAntigravityScheduleGuard(privateHome: string): Promise<void> {
  const gemini = join(privateHome, '.gemini');
  const config = join(gemini, 'config');
  for (const dir of [gemini, config]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!(await lstat(dir)).isDirectory())
      throw new Error(`Expected an ordinary directory at ${dir}`);
  }
  const path = join(config, 'hooks.json');
  const denial = JSON.stringify({ decision: 'deny', reason: ANTIGRAVITY_WAIT_INSTRUCTION });
  const hook = { type: 'command', command: `printf '%s\\n' '${denial}'`, timeout: 5 };
  const hooks = {
    ...(await readHooks(path)),
    'beeline-wake': { enabled: true, PreToolUse: [{ matcher: '^schedule$', hooks: [hook] }] },
  };
  await writePrivateFileAtomically(path, `${JSON.stringify(hooks, null, 2)}\n`);
}
