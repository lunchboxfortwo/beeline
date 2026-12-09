import { constants } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { writePrivateFileAtomically } from './atomic-private-file.js';

export const ANTIGRAVITY_WAIT_INSTRUCTION =
  'Never call the native Antigravity schedule tool. For a timed or event-based wait, use Beeline wake and end the turn.';

function shellWord(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

// Antigravity waits for native background tasks. Catch the render script's
// pipe ordering before FFmpeg can block writing stderr while Python feeds stdin.
const ffmpegPipeHook = {
  type: 'command',
  timeout: 5,
  command: ['python3', '-I', '-S', '-c', shellWord(String.raw`
import ast, json, os, re, shlex, stat, sys

def call_path(node):
    if isinstance(node, ast.Attribute):
        return call_path(node.value) + (node.attr,)
    return (node.id,) if isinstance(node, ast.Name) else ()

def literal_string(node):
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        left, right = literal_string(node.left), literal_string(node.right)
        if left is not None and right is not None:
            return left + right
    return None

def render_options(arguments):
    for flag in arguments:
        if flag in ("-i", "-loglevel", "-v", "-progress"):
            yield flag, next(arguments, None)
        elif flag in ("-stats", "-nostats"):
            yield flag, None

def progress_may_write_stderr(target):
    if not isinstance(target, str):
        return True
    if target.startswith("pipe:"):
        return re.fullmatch(r"\s*\+?0*2", target[5:]) is not None
    path = target[5:] if target.startswith("file:") else target
    if path.startswith("/"):
        path = "/" + path.lstrip("/")
    return os.path.normpath(path) in ("/dev/stderr", "/dev/fd/2", "/proc/self/fd/2", "/proc/thread-self/fd/2")

def delayed_stderr(tree):
    assignments = {}
    attrs = [expr for expr in ast.walk(tree) if isinstance(expr, ast.Attribute)]
    calls = [(expr.lineno, call_path(expr.func)) for expr in ast.walk(tree) if isinstance(expr, ast.Call)]
    loop_calls = {expr.lineno for loop in ast.walk(tree) if isinstance(loop, (ast.For, ast.While))
                  for expr in ast.walk(loop) if isinstance(expr, ast.Call)}
    module_lines = {stmt.lineno for stmt in tree.body}
    for node in tree.body:
        if not isinstance(node, ast.Assign) or len(node.targets) != 1 or not isinstance(node.targets[0], ast.Name):
            continue
        name, value = node.targets[0].id, node.value
        assignments[name] = value
        if not isinstance(value, ast.Call) or call_path(value.func) != ("subprocess", "Popen") or not value.args:
            continue
        command = value.args[0]
        if isinstance(command, ast.Name):
            command = assignments.get(command.id)
        if not isinstance(command, (ast.List, ast.Tuple)) or not command.elts:
            continue
        exe = command.elts[0]
        if not isinstance(exe, ast.Constant) or not isinstance(exe.value, str) or os.path.basename(exe.value) != "ffmpeg":
            continue
        options = list(render_options(literal_string(arg) for arg in command.elts[1:]))
        if not any(flag == "-i" and target in ("-", "pipe:0") for flag, target in options):
            continue
        levels = [level for flag, level in options if flag in ("-loglevel", "-v")]
        stats = [flag for flag, _ in options if flag in ("-stats", "-nostats")]
        stats_enabled = bool(stats) and stats[-1] == "-stats"
        stderr_progress = any(flag == "-progress" and progress_may_write_stderr(target) for flag, target in options)
        if levels and levels[-1] in ("quiet", "-8") and not stats_enabled and not stderr_progress:
            continue
        pipes = {kw.arg for kw in value.keywords if call_path(kw.value) == ("subprocess", "PIPE")}
        if not {"stdin", "stderr"}.issubset(pipes):
            continue
        writes = [line for line, path in calls if path == (name, "stdin", "write")]
        reads = [line for line, path in calls if path == (name, "stderr", "read")]
        closes = [line for line, path in calls if path == (name, "stdin", "close")]
        stderr_uses = sum(call_path(expr) == (name, "stderr") for expr in attrs)
        if (writes and any(line in loop_calls for line in writes)
            and len(closes) == len(reads) == stderr_uses == 1
            and closes[0] in module_lines and reads[0] in module_lines
            and node.lineno < min(writes) and max(writes) < closes[0] < reads[0]):
            return True
    return False

try:
    context = json.load(sys.stdin)
    tool = context["toolCall"]["args"]
    args = shlex.split(tool["CommandLine"])
    if tool.get("IsDaemon") is not True and len(args) == 2 and os.path.basename(args[0]) in ("python", "python3") and args[1].endswith(".py"):
        path = os.path.join(context["cwd"], args[1])
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW), "rb") as source:
            info = os.fstat(source.fileno())
            if stat.S_ISREG(info.st_mode) and info.st_size <= 262144 and delayed_stderr(ast.parse(source.read(262144))):
                print(json.dumps({"decision": "deny", "reason": "This Python script writes frames to FFmpeg before draining its piped stderr. Redirect stderr to a temporary file or drain it concurrently, then retry the render."}))
except (OSError, KeyError, TypeError, ValueError, SyntaxError, RecursionError):
    pass
`)].join(' '),
};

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
export async function installAntigravityHooks(privateHome: string): Promise<void> {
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
  if (process.platform === 'linux') {
    hooks['beeline-ffmpeg-pipe'] = {
      enabled: true,
      PreToolUse: [{ matcher: '^run_command$', hooks: [ffmpegPipeHook] }],
    };
  }
  await writePrivateFileAtomically(path, `${JSON.stringify(hooks, null, 2)}\n`);
}
