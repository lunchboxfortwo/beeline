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

# FFmpeg's split_commandline consumes one operand for HAS_ARG and AVOptions,
# even when the operand starts with a dash. Boolean switches take none.
FFMPEG_OPTION_ARITY = {
    **{prefix + name: 0 for prefix in ("-", "-no") for name in (
        "accurate_seek", "an", "auto_conversion_filters", "benchmark", "benchmark_all",
        "bitexact", "copyinkf", "copyts", "copy_unknown", "debug_ts", "display_hflip",
        "display_vflip", "dn", "dump", "find_stream_info", "fix_sub_duration",
        "fix_sub_duration_heartbeat", "force_fps", "hex", "hide_banner", "ignore_unknown",
        "n", "print_graphs", "psnr", "re", "recast_media", "shortest", "sn",
        "start_at_zero", "stats", "stdin", "vn", "xerror", "y",
    )},
    "-qphist": 0, "-report": 0, "-vstats": 0,
    # The positive forms take a value in FFmpeg 6 and are switches in 7+.
    "-autorotate": None, "-autoscale": None, "-noautorotate": 0, "-noautoscale": 0,
}

def render_options(arguments, versioned_arity):
    arguments = iter(arguments)
    for argument in arguments:
        if argument is None:
            yield None, None
        elif argument == "--":
            yield "", next(arguments, None)
        elif argument == "-" or not argument.startswith("-"):
            yield "", argument
        else:
            flag = argument.split(":", 1)[0]
            arity = FFMPEG_OPTION_ARITY.get(flag, 1)
            if arity is None:
                arity = versioned_arity
            yield flag, next(arguments, None) if arity == 1 else None

def render_readings(arguments):
    switches = list(render_options(arguments, 0))
    yield switches
    if any(FFMPEG_OPTION_ARITY.get(flag, 1) is None for flag, _ in switches):
        yield list(render_options(arguments, 1))

STDERR_PATHS = ("/dev/stderr", "/dev/fd/2", "/proc/self/fd/2", "/proc/thread-self/fd/2")

def destination_may_write_stderr(target, cwd, avio=False):
    if target is None:
        return True
    if avio and target.startswith("pipe:"):
        return re.fullmatch(r"\s*\+?0*2", target[5:]) is not None
    path = target[5:] if avio and target.startswith("file:") else target
    if not os.path.isabs(path):
        if cwd is None:
            return True
        path = os.path.join(cwd, path)
    resolved = os.path.realpath(path)
    # Resolving the descriptor aliases also identifies the current stderr tty.
    return any(resolved == os.path.realpath(stderr) for stderr in STDERR_PATHS)

def report_setting(env, inherited, default=""):
    if env is None or (isinstance(env, ast.Constant) and env.value is None) or call_path(env) == ("os", "environ"):
        return inherited
    if not isinstance(env, ast.Dict):
        return None
    report = default
    for key, value in zip(env.keys, env.values):
        if key is None:
            report = report_setting(value, inherited, report)
        else:
            name = literal_string(key)
            if name == "FFREPORT":
                report = literal_string(value)
            elif name is None:
                report = None
    return report

def report_may_write_stderr(report, cwd):
    if report is None:
        return True
    tokens = shlex.shlex(report, posix=True)
    tokens.whitespace, tokens.quotes, tokens.commenters = ":", "'", ""
    tokens.whitespace_split = True
    target = None
    try:
        for token in tokens:
            key, equals, value = token.partition("=")
            if not equals or not re.fullmatch(r"[a-zA-Z0-9_.-]+", key.strip()):
                break
            if key.strip() == "file":
                target = value
    except ValueError:
        return True
    if target is None:
        return False  # FFmpeg uses its default timestamped report filename.
    pieces = re.split(r"(%.)", target)
    if "%t" in pieces[1::2]:
        return True
    path = "".join({"%%": "%", "%p": "ffmpeg"}.get(piece, "") if index % 2 else piece
                   for index, piece in enumerate(pieces))
    return any(destination_may_write_stderr(candidate, cwd) for candidate in (path, path.strip()))

FFMPEG_FILE_DESTINATIONS = {
    "": True, "-progress": True, "-vstats_file": False, "-sdp_file": False,
    "-stats_enc_pre": False, "-stats_enc_post": False, "-stats_mux_pre": False,
    "-print_graphs_file": False,
}

def render_may_fill_stderr(options, cwd, report, unknown_keywords):
    if not any(flag == "-i" and target in ("-", "pipe:0") for flag, target in options):
        return False
    levels = [level for flag, level in options if flag in ("-loglevel", "-v")]
    stats = [flag for flag, _ in options if flag in ("-stats", "-nostats")]
    if not levels or levels[-1] not in ("quiet", "-8") or stats[-1:] == ["-stats"]:
        return True
    return (unknown_keywords or any(flag is None for flag, _ in options)
            or any(destination_may_write_stderr(target, cwd, FFMPEG_FILE_DESTINATIONS[flag])
                   for flag, target in options if flag in FFMPEG_FILE_DESTINATIONS)
            or report_may_write_stderr(report, cwd))

def delayed_stderr(tree, cwd):
    assignments = {}
    inherited_report = os.environ.get("FFREPORT", "")
    attrs = [expr for expr in ast.walk(tree) if isinstance(expr, ast.Attribute)]
    calls = [(expr.lineno, call_path(expr.func)) for expr in ast.walk(tree) if isinstance(expr, ast.Call)]
    loop_calls = {expr.lineno for loop in ast.walk(tree) if isinstance(loop, (ast.For, ast.While))
                  for expr in ast.walk(loop) if isinstance(expr, ast.Call)}
    module_lines = {stmt.lineno for stmt in tree.body}
    for node in tree.body:
        if not isinstance(node, ast.Assign) or len(node.targets) != 1:
            continue
        target, value = node.targets[0], node.value
        if (isinstance(target, ast.Subscript) and call_path(target.value) == ("os", "environ")
            and literal_string(target.slice) == "FFREPORT"):
            inherited_report = literal_string(value)
        if not isinstance(target, ast.Name):
            continue
        name = target.id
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
        pipes = {kw.arg for kw in value.keywords if call_path(kw.value) == ("subprocess", "PIPE")}
        if not {"stdin", "stderr"}.issubset(pipes):
            continue
        writes = [line for line, path in calls if path == (name, "stdin", "write")]
        reads = [line for line, path in calls if path == (name, "stderr", "read")]
        closes = [line for line, path in calls if path == (name, "stdin", "close")]
        stderr_uses = sum(call_path(expr) == (name, "stderr") for expr in attrs)
        if not (writes and any(line in loop_calls for line in writes)
                and len(closes) == len(reads) == stderr_uses == 1
                and closes[0] in module_lines and reads[0] in module_lines
                and node.lineno < min(writes) and max(writes) < closes[0] < reads[0]):
            continue
        keywords = {kw.arg: kw.value for kw in value.keywords}
        child_cwd = cwd
        cwd_arg = keywords.get("cwd")
        if cwd_arg is not None and not (isinstance(cwd_arg, ast.Constant) and cwd_arg.value is None):
            relative_cwd = literal_string(cwd_arg)
            child_cwd = os.path.join(cwd, relative_cwd) if relative_cwd is not None else None
        env = keywords.get("env")
        if isinstance(env, ast.Name):
            env = assignments.get(env.id, env)
        report = report_setting(env, inherited_report)
        arguments = [literal_string(arg) for arg in command.elts[1:]]
        if any(render_may_fill_stderr(options, child_cwd, report, None in keywords)
               for options in render_readings(arguments)):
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
            if stat.S_ISREG(info.st_mode) and info.st_size <= 262144 and delayed_stderr(ast.parse(source.read(262144)), context["cwd"]):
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
