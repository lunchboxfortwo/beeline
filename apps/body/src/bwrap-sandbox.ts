/**
 * OS sandbox for agent commands on the executing owner's machine.
 * Host root stays read-only in every mode. Threads bind only their own work
 * and Git storage writable; private harness state is writable in both modes.
 * Owner paths and user services require explicit live grants. Credential, sibling
 * and Docker socket masks remain. Host networking is still shared.
 *
 * Sessions receiving the user bus preserve the host PID namespace: sd_bus
 * cannot authenticate peers hidden behind --unshare-pid. Other sessions retain
 * PID isolation. Bus access already permits starting host processes as this
 * user. This is a hygiene boundary, not confinement against that authority.
 *
 * Missing or unusable bubblewrap remains a loudly reported fail-open path.
 */
import { namesCredentialFile,pathGrantAllowsWrite } from '@beeline/api-contract/agent-grants';
import { lstatSync,readdirSync,realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename,dirname,isAbsolute,relative,resolve } from 'node:path';
import type { SessionMode } from './config.js';
import { CURSOR_HARNESS_COMMAND } from './cursor-acp-bridge.js';
import { foreignLoginMaskPaths, type AgentKind } from './agent-command.js';
import { buildBwrapArgv, normalize, type WrappedCommand } from './bwrap-argv.js';
import { bridgeSocketPath } from './session-join/bridge-socket.js';
import { stateDir as joinedSessionStateDir } from './session-join/store.js';

export { buildBwrapArgv };

/** Operator switch, persisted on the runtime record and mirrored onto BodyConfig. */
export type SandboxPolicy = 'bwrap' | 'off';


/**
 * Harness state roots derived from `$HOME` rather than a dedicated state env.
 * `agent-home.ts` now supplies a per-Room HOME, and the caller passes that home
 * here so these paths stay inside the validated agent-home boundary.
 *
 * Keyed on the ACP command, the same way `harness-capabilities.ts` keys its
 * per-adapter facts, so a host running one harness never has empty state
 * directories for four others created in its home. Adding a harness preset means
 * checking whether it needs an entry: the symptom of a missing one is an `EROFS`
 * or "failed to initialize state" error out of `session/new`, not a permission
 * denial, because this is the harness's own bookkeeping rather than a tool call.
 */
export const HARNESS_HOME_STATE_DIRS: Array<{ match: RegExp; dirs: string[] }> = [
  {
    // pi writes ~/.pi/pi-acp/session-map.json on every session/new. pi-acp
    // hard-codes that path, so HOME itself is the relocation boundary.
    match: /(^|[/\\])pi(-acp)?(\.[a-z]+)?$/i,
    dirs: ['.pi'],
  },
  {
    // Only load-bearing for a Room still on the daemon's ambient harness state
    // (no per-room agent home): there CLAUDE_CONFIG_DIR/CODEX_HOME are absent
    // from the env, the overlay list is empty, and this is where state lives.
    match: /(^|[/\\])claude-(agent|code)-acp(\.[a-z]+)?$/i,
    dirs: ['.claude'],
  },
  {
    match: /(^|[/\\])codex-acp(\.[a-z]+)?$/i,
    dirs: ['.codex'],
  },
  {
    match: /(^|[/\\])goose(\.[a-z]+)?$/i,
    dirs: ['.config/goose', '.local/share/goose'],
  },
  {
    match: /(^|[/\\])grok(\.[a-z]+)?$/i,
    dirs: ['.grok'],
  },
  {
    match: CURSOR_HARNESS_COMMAND,
    dirs: ['.cursor'],
  },
  {
    match: /(^|[/\\])opencode(\.[a-z]+)?$/i,
    dirs: ['.local/share/opencode', '.config/opencode'],
  },
  {
    // agy acp writes installation_id, logs and conversations here at start.
    match: /(^|[/\\])agy(\.[a-z]+)?$/i,
    dirs: ['.gemini/antigravity-cli'],
  },
];


/**
 * The configured harness's own `$HOME` state roots, absolute.
 *
 * An unrecognised command gets none. If such a harness turns out to need one,
 * the symptom is a clear `EROFS` at `session/new` and the off-switch is one
 * `runtime.json` field away — which is better than pre-creating directories in
 * the operator's home for every harness Beeline has ever heard of.
 */
export function harnessHomeStateDirs(
  agentCommand: string | undefined,
  home: string = homedir(),
): string[] {
  if (!agentCommand) return [];
  for (const { match, dirs } of HARNESS_HOME_STATE_DIRS) {
    if (match.test(agentCommand)) return dirs.map((dir) => resolve(home, dir));
  }
  return [];
}


/**
 * Home-relative paths whose contents must be ABSENT from every sandboxed
 * session — readable credentials are usable credentials, and the whole-home
 * read-only bind does not hide anything. Directories are replaced by an empty
 * writable tmpfs (so tools that insist on writing e.g. `known_hosts` still
 * work against nothing), files by `/dev/null`.
 */
const REQUIRED_CREDENTIAL_MASK_PATHS = [
  '.config/beeline',
  '.claude/.credentials.json', '.codex/auth.json', '.grok/auth.json',
  '.pi/agent/auth.json', '.local/share/opencode/auth.json',
] as const;

export const KNOWN_CREDENTIAL_MASK_PATHS = [
  '.config/gh',
  '.ssh',
  '.netrc',
  '.git-credentials',
  '.secrets.env',
  '.beeline/registry-mcp',
  '.gnupg', '.aws', '.azure', '.kube', '.gcloud', '.docker',
  '.config/gcloud', '.config/trusty-squire',
  '.local/share/keyrings',
  ...REQUIRED_CREDENTIAL_MASK_PATHS,
] as const;


/** One masked path plus whether it was seen as a directory or a file. */
export interface MaskedPath {
  path: string;
  kind: 'dir' | 'file';
  create?: boolean;
}


/**
 * The credential-mask entries for one host: the built-in known list plus the
 * owner's configured extras, resolved against `$HOME`. Optional entries that
 * do not exist are skipped. Required absent entries get namespace-only
 * directory mountpoints so later-created host paths remain hidden. Existing
 * entry kinds come from a real stat so the argv builder can pick tmpfs vs
 * `/dev/null` without touching the filesystem itself.
 */
export function credentialMaskPaths(
  extraPaths: string[] | undefined,
  home: string = homedir(),
  stat: (path: string) => { isDirectory: boolean } | undefined = (path) => {
    try {
      const info = lstatSync(path);
      return { isDirectory: info.isDirectory() };
    } catch {
      return undefined;
    }
  },
  requiredPaths: string[] = [],
): MaskedPath[] {
  const required = new Set([...requiredPaths.map((path) => resolve(path)), ...REQUIRED_CREDENTIAL_MASK_PATHS.map((path) => resolve(home, path))]);
  const candidates = new Set([
    ...KNOWN_CREDENTIAL_MASK_PATHS.map((entry) => resolve(home, entry)),
    ...(extraPaths ?? []).map((entry) => resolve(entry)),
    // Include credential-named dotfiles without opening their contents.
    ...[home, resolve(home, '.config')].flatMap(root => {
      try { return readdirSync(root).filter(name => namesCredentialFile(['read', resolve(root, name)]) ||
        namesCredentialFile(['read', resolve(root, name, 'entry')]))
        .map(name => resolve(root, name)); } catch { return []; }
    }),
  ]);
  const masks: MaskedPath[] = [];
  for (const path of candidates) {
    const info = stat(path);
    if (!info) {
      if (required.has(path)) masks.push({ path, kind: 'dir', create: true });
      continue;
    }
    masks.push({ path, kind: info.isDirectory ? 'dir' : 'file' });
  }
  return masks.sort((a, b) => a.path.localeCompare(b.path));
}


/**
 * {@link credentialMaskPaths} for one session: also hides, present or not,
 * every harness-scoped operator login that belongs to a different harness.
 */
export function sessionCredentialMaskPaths(
  config: { sandboxMaskPaths?: string[]; agentKind?: AgentKind },
  home: string = homedir(),
): MaskedPath[] {
  // A symlinked cache is masked at the directory it resolves to; masking the
  // link itself would only hide the link, not the login behind it.
  const foreign = foreignLoginMaskPaths(config.agentKind, home).map((path) => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  });
  return credentialMaskPaths([...(config.sandboxMaskPaths ?? []), ...foreign], home, undefined, foreign);
}

/**
 * Every OTHER agent's runtime directory on this host, masked absent.
 *
 * Beeline agents share one Unix account, so the whole-home `--ro-bind / /`
 * above makes every sibling agent's `<supervisorRoot>/beeline/agents/<publicKey>`
 * tree readable from inside this session — `runtime.json` there carries that
 * agent's own signing `secretKeyHex` and its `daemonToken`, and its Rooms'
 * `agent-home` subtrees carry harness logins (`claude/.credentials.json`,
 * `codex/auth.json`, `pi/auth.json`, …). A same-user sandbox cannot rely on
 * file permission bits for this — 0600 stops nothing when the reading process
 * runs as the same account — so the sibling's whole directory is masked
 * empty, the same technique {@link credentialMaskPaths} uses for ambient
 * credential stores. Only THIS agent's own directory (derived from
 * `ownRuntimeDir`, never enumerated or altered) stays out of the mask list;
 * everything under it keeps reaching the session exactly as it does today
 * through the existing harness-state and home overlays.
 */
export function siblingAgentMaskPaths(
  ownRuntimeDir: string,
  listAgentDirs: (agentsRoot: string) => string[] = (agentsRoot) => {
    try {
      return readdirSync(agentsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      return [];
    }
  },
): MaskedPath[] {
  const own = resolve(ownRuntimeDir);
  const agentsRoot = dirname(own);
  const ownName = basename(own).toLowerCase();
  return listAgentDirs(agentsRoot)
    .filter((name) => name.toLowerCase() !== ownName)
    .map((name) => ({ path: resolve(agentsRoot, name), kind: 'dir' as const }))
    .sort((a, b) => a.path.localeCompare(b.path));
}


/** What one session may reach, before it is turned into bwrap argv. */
export interface SandboxMountPlan {
  /** Broad owner capabilities precede every credential and sibling mask. */
  ownerPaths?: Array<{ path: string; writable: boolean }>;
  userBus?: string;
  /**
   * Paths re-bound read-only after the tmpfs that would otherwise hide them.
   *
   * `--tmpfs /tmp` replaces the whole of `/tmp` with an empty filesystem, so a
   * session whose checkout, worktree or harness state happens to live under
   * `/tmp` would find it simply *gone* — a harness silently losing its
   * credentials, or a Room unable to read the code it was asked about. Anything
   * the session must still reach there is restored here, read-only.
   */
  readOnly: string[];
  sealed?: string[];
  /** Paths bind-mounted read-write, deduplicated and sorted. */
  writable: string[];
  /** Short session TMPDIR mounted from the real scratch directory. */
  scratchAlias?: { path: string; source: string };
  /** Helper socket directories to keep on their original filesystem. */
  hostSocketDirs?: string[];
  /** Session bridge endpoints whose directories may need to be prepared before launch. */
  bridgeSockets?: Array<{ path: string; fallback: boolean }>;
  /** Copy-on-write layers mounted over shared dependency trees; see {@link DependencyLayer}. */
  overlays?: DependencyLayer[];
  /**
   * Credential stores replaced by emptiness (empty tmpfs for directories,
   * `/dev/null` for files). Emitted AFTER the whole-home ro-bind — which
   * would otherwise expose them read-only — and BEFORE the writable binds,
   * so a deliberate harness-state bind always wins over a mask.
   */
  masks: MaskedPath[];
  /** Approved host device nodes bound into the private `/dev`. */
  devices?: string[];
}


/**
 * A shared dependency tree seen through an overlay: reads come from `tree`
 * (hard links into the Workspace store), writes land in `upper`. `upper` and
 * `work` belong to one checkout, so a write never reaches another corner.
 */
export interface DependencyLayer { tree: string; upper: string; work: string }


export interface SandboxSessionSpec {
  userRuntimeDir?: string;
  grantedPaths?: Array<{ path: string; writable: boolean }>;
  mode: SessionMode;
  /** The child's working directory; also the ACP session cwd. */
  cwd: string;
  /** Corner worktree, for an edit session. */
  worktreePath?: string;
  /**
   * This Room's harness state directories — the `CLAUDE_CONFIG_DIR`/`CODEX_HOME`/
   * `XDG_STATE_HOME`/`XDG_CACHE_HOME` values of the `agent-home.ts` env overlay.
   */
  harnessStateDirs?: string[];
  /**
   * Harness state roots under `$HOME` that no env var relocates — normally
   * {@link harnessHomeStateDirs}. Separate from `harnessStateDirs` only so a
   * caller can supply a test home instead of the daemon's real one.
   */
  harnessHomeStateDirs?: string[];
  /** This Room's `TMPDIR`, when `agent-home.ts` relocated it. */
  tmpDir?: string;
  /** Sockets served by the helper outside the session. */
  hostSocketPaths?: Array<string | undefined>;
  /** The joined-session state directory used by the harness environment. */
  bridgeStateDir?: string;
  /** Git common directory backing a corner's linked worktree. */
  gitCommonDir?: string;
  /** Shared dependency trees, each writable through this checkout's own layer. */
  dependencyLayers?: DependencyLayer[];
  /** Helper-owned paths that stay read-only inside writable checkout storage. */
  sealedPaths?: string[];
  /** Explicit capabilities restored writable after protected parent mounts. */
  additionalWritablePaths?: string[];
  /** Credential stores hidden from this session ({@link credentialMaskPaths}).
   * Both modes hide ambient credentials. */
  maskPaths?: MaskedPath[];
  /** Approved `device` grants ({@link grantedSandboxDevices}). */
  devices?: string[];
}


/**
 * The device nodes an approved `device` grant mounts for a tool call. Only absolute paths under `/dev/` qualify; any other target is
 * ignored rather than bound.
 */
export function grantedSandboxPaths(result: unknown): Array<{ path: string; writable: boolean }> {
  const grants = (result as { grants?: unknown } | undefined)?.grants;
  if (!Array.isArray(grants)) return [];
  return grants.filter(grant => grant?.kind === 'path' && grant.status === 'approved' &&
    typeof grant.target === 'string' && isAbsolute(grant.target))
    .map(grant => ({ path: grant.target, writable: pathGrantAllowsWrite(grant.capabilities) }));
}

export function grantedSandboxDevices(result: unknown): string[] {
  if (!result || typeof result !== 'object' || !('grants' in result)) return [];
  const grants = (result as { grants?: unknown }).grants;
  if (!Array.isArray(grants)) return [];
  const devices = new Set<string>();
  for (const entry of grants) {
    if (!entry || typeof entry !== 'object') continue;
    const grant = entry as Record<string, unknown>;
    if (grant.kind !== 'device') continue;
    if (grant.status !== 'approved' && grant.status !== 'once') continue;
    if (typeof grant.target !== 'string') continue;
    const path = sandboxDevicePath(grant.target);
    if (path) devices.add(path);
  }
  return [...devices].sort();
}


/** The `/dev/` node a device grant target mounts, or undefined when it mounts nothing. */
export function sandboxDevicePath(target: string): string | undefined {
  const trimmed = target.trim();
  if (!isAbsolute(trimmed)) return undefined;
  const path = resolve(trimmed);
  return path.startsWith('/dev/') ? path : undefined;
}


/** `/tmp` is always a private tmpfs, so a path under it is the shadowed case. */
function isUnderTmp(path: string): boolean {
  const rel = relative('/tmp', path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}


/**
 * The exact mount table for one session. Resolve optional capabilities here;
 * private paths and credentials are applied after the read-only host root.
 */
export function sandboxMountPlan(spec: SandboxSessionSpec): SandboxMountPlan {
  const ownerPaths: NonNullable<SandboxMountPlan['ownerPaths']> = [];
  for (const grant of spec.grantedPaths ?? []) {
    try {
      // Bind the actual destination, never a symlink mountpoint. A saved grant
      // may outlive its source, or point through a broken/unreachable link.
      const path = realpathSync(grant.path);
      // Read access already comes from the root mount. Only /tmp needs
      // restoring through its private tmpfs; old grants must not pin artifacts.
      if (grant.writable || isUnderTmp(path)) ownerPaths.push({ path, writable: grant.writable });
    } catch { /* An unavailable optional capability mounts nothing. */ }
  }
  // User services are a host capability, never an ambient session mount.
  const userBus = spec.userRuntimeDir && spec.grantedPaths?.some(grant =>
    grant.writable && resolve(grant.path) === resolve(spec.userRuntimeDir!)) &&
    lstatSync(spec.userRuntimeDir, { throwIfNoEntry: false })?.isDirectory()
    ? resolve(spec.userRuntimeDir) : undefined;
  const tmpDir = spec.tmpDir && resolve(spec.tmpDir);
  let scratchAlias: SandboxMountPlan['scratchAlias'];
  if (tmpDir && /^\/(?:var\/)?tmp(?:\/beeline-[0-9a-f]{12}){1,2}$/.test(tmpDir) &&
      lstatSync(tmpDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    try {
      const source = realpathSync(tmpDir);
      if (lstatSync(source).isDirectory()) scratchAlias = { path: tmpDir, source };
    } catch { /* An unavailable scratch path remains an optional bind. */ }
  }
  // Harness bookkeeping, both modes — see the module comment for why a Room
  // cannot have this read-only. No part of any repository is in here.
  const harnessState = [
    ...(spec.harnessStateDirs ?? []),
    ...(spec.harnessHomeStateDirs ?? []),
    scratchAlias?.source ?? spec.tmpDir,
  ];
  // A Room keeps source files read-only. Edit sessions also mount their
  // worktree, Git storage, and one writable parent for each overlay upper/work.
  const writable = normalize([
    ...(spec.mode === 'edit' ? [
      spec.worktreePath,
      spec.gitCommonDir,
      ...(spec.dependencyLayers ?? []).map(layer => dirname(layer.upper)),
    ] : []),
    ...(spec.additionalWritablePaths ?? []),
    ...harnessState,
  ]);
  // Everything this session must still see through the /tmp tmpfs, minus what a
  // writable bind already restores. `tmpDir` is never restored read-only: under
  // /tmp it is already served, writably, by the private tmpfs.
  const readOnly = normalize([
    spec.cwd,
    spec.worktreePath,
    spec.gitCommonDir,
    ...(spec.harnessStateDirs ?? []),
    ...(spec.harnessHomeStateDirs ?? []),
  ]).filter((path) => isUnderTmp(path) && path !== '/tmp' && !writable.includes(path));
  const hostSocketDirs = scratchAlias
    ? normalize((spec.hostSocketPaths ?? []).map(path => path && dirname(path)))
      .filter(path => path.startsWith('/var/tmp/'))
    : [];
  const bridgeSockets = scratchAlias
    ? [...new Set([joinedSessionStateDir(), spec.bridgeStateDir])].flatMap(stateDir => {
        if (!stateDir) return [];
        const path = bridgeSocketPath(stateDir);
        return [{ path: resolve(path), fallback: dirname(path) !== stateDir }];
      })
    : [];
  return {
    ownerPaths,
    userBus,
    readOnly,
    sealed: spec.sealedPaths,
    writable,
    scratchAlias,
    hostSocketDirs,
    bridgeSockets,
    overlays: spec.dependencyLayers,
    masks: [...(spec.maskPaths ?? []),
      ...[...new Set(['/run/docker.sock', '/var/run/docker.sock', ...(spec.userRuntimeDir ? [resolve(spec.userRuntimeDir, 'docker.sock')] : [])]
        .filter(path => lstatSync(path, { throwIfNoEntry: false }) &&
          !spec.grantedPaths?.some(grant => resolve(grant.path) === path)).map(path => realpathSync(path)))]
        .map(path => ({ path, kind: 'file' as const }))],
    devices: normalize(spec.devices ?? []),
  };
}


/** Whether a native edit reaches a writable host mount in this exact plan. */
export function sandboxAllowsWrite(plan: SandboxMountPlan, path: string): boolean {
  const covers = (root: string) => path === resolve(root) || path.startsWith(resolve(root) === '/' ? '/' : `${resolve(root)}/`);
  let allowed = false;
  for (const binding of plan.ownerPaths ?? []) if (covers(binding.path)) allowed = binding.writable;
  if (plan.userBus && covers(plan.userBus)) allowed = true;
  for (const mask of plan.masks) if (covers(mask.path)) allowed = false;
  for (const root of plan.writable) if (covers(root)) allowed = true;
  if (plan.scratchAlias && covers(plan.scratchAlias.path)) allowed = true;
  for (const layer of plan.overlays ?? []) if (covers(layer.tree)) allowed = true;
  for (const root of plan.sealed ?? []) if (covers(root)) allowed = false;
  return allowed;
}


/** Convenience: plan + argv in one call. Returns the bare command when disabled. */
export function wrapAgentCommand(input: {
  bwrapPath?: string;
  spec: SandboxSessionSpec;
  command: string;
  args?: string[];
}): WrappedCommand {
  const { bwrapPath, spec, command, args } = input;
  if (!bwrapPath) return { command, args: [...(args ?? [])] };
  return buildBwrapArgv({
    bwrapPath,
    plan: sandboxMountPlan(spec),
    cwd: spec.cwd,
    command,
    args,
  });
}
