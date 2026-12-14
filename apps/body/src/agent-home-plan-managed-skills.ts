import { createHash, randomUUID } from 'node:crypto';
import { chmod, copyFile, lstat, mkdir, readFile, readdir, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { AgentHomeSecurityError } from './agent-home.js';
import { effectiveSessionMaskPaths } from './bwrap-argv.js';
import { roomSessionTmpDir } from './local-socket.js';
import {
  AGENT_PRIVATE_STATE_ENV,
  OPERATOR_SKILL_SOURCE_DIRS,
  isSharedSkillName,
} from './agent-private-state-env.js';

type PlannedSkill =
  | { kind: 'managed'; name: string; content: string }
  | { kind: 'shared'; name: string; source: string };

const skillWriteQueues = new Map<string, Promise<void>>();

/** Only changes to the live skills tree share this queue. */
async function withSkillWrites(target: string, write: () => Promise<void>): Promise<void> {
  const prior = skillWriteQueues.get(target) ?? Promise.resolve();
  const pending = prior.catch(() => undefined).then(write);
  skillWriteQueues.set(target, pending);
  try {
    await pending;
  } finally {
    if (skillWriteQueues.get(target) === pending) skillWriteQueues.delete(target);
  }
}

/** Stage the validated skills before replacing the live tree. */
export async function provisionManagedSkillsDir(
  target: string,
  managedSkills: Array<{ name: string; content: string }>,
  sharedSkills: Array<{ name: string; source: string }>,
  optionalShares: boolean,
): Promise<void> {
  const parent = dirname(target);
  await assertRealContainedDirectory(parent, dirname(parent));
  const plan = await planManagedSkills(managedSkills, sharedSkills, optionalShares);
  // The destination is agent-writable. Reuse it only when the manifest proves
  // its contents and modes match, with no links or shared inodes.
  if ((await materializedSkillManifest(target)) === plan.manifest) return;
  const staged = resolve(parent, `.skills.${process.pid}.${randomUUID()}.tmp`);
  await mkdir(staged, { mode: 0o700 });
  await chmod(staged, 0o700);
  try {
    for (const entry of plan.entries) {
      if (entry.kind === 'managed') {
        const skillDir = resolve(staged, entry.name);
        await mkdir(skillDir, { recursive: true, mode: 0o700 });
        await chmod(skillDir, 0o700);
        await writeIsolatedHarnessFile(resolve(skillDir, 'SKILL.md'), entry.content);
      } else {
        const destination = resolve(staged, entry.name);
        try {
          await copySafeSkillTree(entry.source, destination, entry.source);
        } catch (error) {
          if (!optionalShares) throw error;
          await rm(destination, { recursive: true, force: true }).catch(() => undefined);
          console.warn(`[body] skipping shared skill ${entry.name} during copy:`, error);
        }
      }
    }
    await withSkillWrites(target, async () => {
      const existing = await lstat(target).catch(() => undefined);
      if (existing) await rm(target, { recursive: existing.isDirectory(), force: true });
      await rename(staged, target);
    });
  } finally {
    await rm(staged, { recursive: true, force: true });
  }
}

/**
 * Everything this activation would materialize, plus the exact manifest of the
 * tree it would produce.
 *
 * The plan is settled BEFORE anything is written, so the reuse test and the
 * rebuild are the same decision read twice — a share that fails validation is
 * skipped here (for an implicit share) or thrown here (for an explicit one),
 * and therefore never appears in a manifest that a materialized tree is asked
 * to match.
 */
export async function planManagedSkills(
  managedSkills: Array<{ name: string; content: string }>,
  sharedSkills: Array<{ name: string; source: string }>,
  optionalShares: boolean,
): Promise<{ entries: PlannedSkill[]; manifest: string }> {
  const entries: PlannedSkill[] = [];
  const lines: string[] = [];
  const names = new Set(managedSkills.map((skill) => skill.name));
  for (const skill of managedSkills) {
    entries.push({ kind: 'managed', name: skill.name, content: skill.content });
    lines.push(`d ${skill.name} 700`, `f ${skill.name}/SKILL.md 600 ${sha256(skill.content)}`);
  }
  for (const shared of sharedSkills) {
    if (names.has(shared.name)) {
      throw new Error(`shared skill collides with Beeline-owned skill: ${shared.name}`);
    }
    names.add(shared.name);
    try {
      const tree: string[] = [];
      await walkSafeSkillTree(shared.source, shared.source, {
        directory: async (rel) => void tree.push(`d ${join(shared.name, rel)} 700`),
        file: async (rel, realPath, mode) =>
          void tree.push(`f ${join(shared.name, rel)} ${mode.toString(8)} ${sha256(await readFile(realPath))}`),
      });
      entries.push({ kind: 'shared', name: shared.name, source: shared.source });
      lines.push(...tree);
    } catch (error) {
      // Default (implicit) shares degrade to fewer skills rather than
      // failing the Room; an explicitly named share still fails loudly.
      if (!optionalShares) throw error;
      console.warn(`[body] skipping shared skill ${shared.name}:`, error);
    }
  }
  return { entries, manifest: lines.sort().join('\n') };
}


/**
 * The manifest of a skills tree that already exists, or `undefined` when it
 * cannot be read as one. A symlink, a device node, or a file sharing its inode
 * with something outside the tree makes the whole tree unusable rather than
 * merely different: those are the shapes a writable home could use to keep a
 * mutable handle on what the harness reads, so a provision is never reused
 * over them.
 */
export async function materializedSkillManifest(target: string): Promise<string | undefined> {
  const stats = await lstat(target).catch(() => undefined);
  if (!stats?.isDirectory() || stats.isSymbolicLink() || (stats.mode & 0o7777) !== 0o700) {
    return undefined;
  }
  const lines: string[] = [];
  const visit = async (directory: string, prefix: string): Promise<boolean> => {
    for (const entry of await readdir(directory)) {
      const path = resolve(directory, entry);
      const rel = prefix ? join(prefix, entry) : entry;
      const entryStats = await lstat(path);
      if (entryStats.isSymbolicLink()) return false;
      if (entryStats.isDirectory()) {
        lines.push(`d ${rel} ${(entryStats.mode & 0o7777).toString(8)}`);
        if (!(await visit(path, rel))) return false;
        continue;
      }
      if (!entryStats.isFile() || entryStats.nlink !== 1) return false;
      lines.push(`f ${rel} ${(entryStats.mode & 0o7777).toString(8)} ${sha256(await readFile(path))}`);
    }
    return true;
  };
  try {
    if (!(await visit(target, ''))) return undefined;
  } catch {
    return undefined;
  }
  return lines.sort().join('\n');
}


export function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}


function isContainedPath(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${sep}`) && resolve(root, rel) === resolve(candidate))
  );
}

async function matchMaskPath(
  resolvedOperatorHome: string,
  realOperatorHome: string,
  realTarget: string,
  maskPaths: readonly string[],
  checkAncestors: boolean,
): Promise<boolean> {
  const overlaps = (mask: string) =>
    isContainedPath(mask, realTarget) || (checkAncestors && isContainedPath(realTarget, mask));
  for (const rawMask of maskPaths) {
    const mask = resolve(resolvedOperatorHome, rawMask);
    if (overlaps(mask)) return true;
    if (resolvedOperatorHome !== realOperatorHome && isContainedPath(resolvedOperatorHome, mask)) {
      if (overlaps(resolve(realOperatorHome, relative(resolvedOperatorHome, mask)))) return true;
    }
    const realMask = await realpath(mask).catch(() => undefined);
    if (realMask && overlaps(realMask)) return true;
  }
  return false;
}

type ResolvedSkillEntry =
  | { ok: true; source: string }
  | { ok: false; reason: string };

/**
 * Resolve one operator skill entry (ordinary directory or symlink) into a
 * validated real directory inside `realOperatorHome`, outside effective
 * session mask paths, with an ordinary `SKILL.md`.
 */
async function resolveSkillEntryDirectory(
  resolvedOperatorHome: string,
  realOperatorHome: string,
  sourceRoot: string,
  realSourceRoot: string,
  entry: string,
  candidate: string,
  maskPaths: readonly string[],
): Promise<ResolvedSkillEntry> {
  const candidateStats = await lstat(candidate);
  let targetDir: string;
  if (candidateStats.isSymbolicLink()) {
    const realTarget = await realpath(candidate).catch((error: unknown) => {
      if (isMissingPathError(error)) return undefined;
      throw error;
    });
    if (!realTarget) return { ok: false, reason: 'dangling symlink' };
    if (!isContainedPath(realOperatorHome, realTarget) || realTarget === realOperatorHome) {
      return { ok: false, reason: 'symlink escapes operator home' };
    }
    const targetStats = await lstat(realTarget);
    if (!targetStats.isDirectory() || targetStats.isSymbolicLink()) {
      return { ok: false, reason: 'symlink target is not an ordinary directory' };
    }
    if (BLOCKED_SHARED_FILENAMES.test(basename(realTarget))) {
      return { ok: false, reason: 'symlink targets credential or configuration material' };
    }
    targetDir = realTarget;
  } else {
    if (!candidateStats.isDirectory()) {
      return { ok: false, reason: 'not an ordinary directory' };
    }
    assertContained(sourceRoot, candidate);
    const realTarget = await realpath(candidate);
    if (realTarget !== resolve(realSourceRoot, entry)) {
      return { ok: false, reason: 'resolves through a link' };
    }
    if (!isContainedPath(realOperatorHome, realTarget) || realTarget === realOperatorHome) {
      return { ok: false, reason: 'escapes operator home' };
    }
    targetDir = realTarget;
  }
  if (await matchMaskPath(resolvedOperatorHome, realOperatorHome, targetDir, maskPaths, true)) {
    return { ok: false, reason: 'targets masked path' };
  }
  const skillMd = resolve(targetDir, 'SKILL.md');
  const skillStats = await lstat(skillMd).catch((error: unknown) => {
    if (isMissingPathError(error)) return undefined;
    throw error;
  });
  if (!skillStats) return { ok: false, reason: 'missing SKILL.md' };
  if (!skillStats.isFile() || skillStats.isSymbolicLink() || skillStats.nlink !== 1) {
    return { ok: false, reason: 'SKILL.md is not an ordinary file' };
  }
  return { ok: true, source: targetDir };
}

export async function resolveSharedSkillSources(
  operatorHome: string,
  names: string[],
  maskPaths?: readonly string[],
): Promise<Array<{ name: string; source: string }>> {
  const effectiveMasks = maskPaths ?? effectiveSessionMaskPaths({}, operatorHome);
  if (names.length > 0) return resolveExplicitSkillSources(operatorHome, names, effectiveMasks);
  const resolvedOperatorHome = resolve(operatorHome);
  const realOperatorHome = await realpath(operatorHome).catch(() => undefined);
  if (!realOperatorHome) return [];
  const seen = new Set<string>();
  const resolved: Array<{ name: string; source: string }> = [];
  const skipped: Array<{ path: string; reason: string }> = [];
  for (const relativeRoot of OPERATOR_SKILL_SOURCE_DIRS) {
    const sourceRoot = resolve(operatorHome, relativeRoot);
    const rootStats = await lstat(sourceRoot).catch(() => undefined);
    if (!rootStats?.isDirectory() || rootStats.isSymbolicLink()) continue;
    const realSourceRoot = await realpath(sourceRoot).catch(() => undefined);
    if (!realSourceRoot || !isContainedPath(realOperatorHome, realSourceRoot)) continue;
    if (await matchMaskPath(resolvedOperatorHome, realOperatorHome, realSourceRoot, effectiveMasks, false)) {
      skipped.push({ path: sourceRoot, reason: 'targets masked path' });
      continue;
    }
    let entries: string[];
    try {
      entries = await readdir(sourceRoot);
    } catch (error) {
      if (!isMissingPathError(error)) {
        console.warn(`[body] skipping unreadable operator skill directory ${sourceRoot}:`, error);
      }
      continue;
    }
    for (const entry of entries) {
      if (!isSharedSkillName(entry) || seen.has(entry)) continue;
      const candidate = resolve(sourceRoot, entry);
      try {
        const result = await resolveSkillEntryDirectory(
          resolvedOperatorHome,
          realOperatorHome,
          sourceRoot,
          realSourceRoot,
          entry,
          candidate,
          effectiveMasks,
        );
        if (!result.ok) {
          skipped.push({ path: candidate, reason: result.reason });
          continue;
        }
        seen.add(entry);
        resolved.push({ name: entry, source: result.source });
      } catch (error) {
        if (isMissingPathError(error)) {
          skipped.push({ path: candidate, reason: 'missing during discovery' });
          continue;
        }
        console.warn(`[body] skipping operator skill ${entry}:`, error);
      }
    }
  }
  logSkippedOperatorSkills(skipped);
  return resolved;
}


export function isMissingPathError(error: unknown): error is NodeJS.ErrnoException {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as NodeJS.ErrnoException).code === 'ENOENT'
  );
}


/**
 * Expected bad shapes in an operator's ambient skills directory are not daemon
 * failures. Keep each diagnosis to one journal line, then give repeated
 * reasons a per-activation total so a stale symlink farm does not hide real
 * warnings later in the same activation.
 */
export function logSkippedOperatorSkills(skipped: Array<{ path: string; reason: string }>): void {
  const totals = new Map<string, number>();
  for (const { path, reason } of skipped) {
    console.warn(`[body] skipping operator skill ${path}: ${reason}`);
    totals.set(reason, (totals.get(reason) ?? 0) + 1);
  }
  for (const [reason, count] of totals) {
    if (count > 1) console.warn(`[body] ${count} skill entries skipped: ${reason}`);
  }
}


export async function resolveExplicitSkillSources(
  operatorHome: string,
  names: string[],
  maskPaths?: readonly string[],
): Promise<Array<{ name: string; source: string }>> {
  const effectiveMasks = maskPaths ?? effectiveSessionMaskPaths({}, operatorHome);
  const unique = [...new Set(names)];
  for (const name of unique) {
    if (!isSharedSkillName(name)) throw new Error(`invalid shared skill name: ${name}`);
  }
  const resolvedOperatorHome = resolve(operatorHome);
  const realOperatorHome = await realpath(operatorHome).catch(() => undefined);
  const resolved: Array<{ name: string; source: string }> = [];
  for (const name of unique) {
    if (!realOperatorHome) throw new Error(`shared skill is unavailable: ${name}`);
    const matches = new Set<string>();
    for (const relativeRoot of OPERATOR_SKILL_SOURCE_DIRS) {
      const sourceRoot = resolve(operatorHome, relativeRoot);
      const candidate = resolve(sourceRoot, name);
      const rootStats = await lstat(sourceRoot).catch(() => undefined);
      const candidateStats = await lstat(candidate).catch(() => undefined);
      if (!candidateStats) continue;
      if (!rootStats?.isDirectory() || rootStats.isSymbolicLink()) {
        throw new Error(`shared skill source root is not an ordinary directory: ${sourceRoot}`);
      }
      const realSourceRoot = await realpath(sourceRoot);
      if (!isContainedPath(realOperatorHome, realSourceRoot)) {
        throw new Error(`shared skill source root escapes operator home: ${sourceRoot}`);
      }
      const result = await resolveSkillEntryDirectory(
        resolvedOperatorHome,
        realOperatorHome,
        sourceRoot,
        realSourceRoot,
        name,
        candidate,
        effectiveMasks,
      );
      if (!result.ok) {
        throw new Error(`shared skill ${name} is invalid (${result.reason}): ${candidate}`);
      }
      matches.add(result.source);
    }
    if (matches.size !== 1) {
      throw new Error(
        matches.size === 0
          ? `shared skill is unavailable: ${name}`
          : `shared skill source is ambiguous: ${name}`,
      );
    }
    resolved.push({ name, source: [...matches][0]! });
  }
  return resolved;
}


export function assertContained(root: string, candidate: string): void {
  const rel = relative(root, candidate);
  if (rel === '..' || rel.startsWith(`..${sep}`) || resolve(root, rel) !== resolve(candidate)) {
    throw new Error(`path escapes the agent skill boundary: ${candidate}`);
  }
}


export async function assertRealContainedDirectory(path: string, root: string): Promise<void> {
  assertContained(root, path);
  const stats = await lstat(path);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new AgentHomeSecurityError(
      `agent skill destination is not an ordinary directory: ${path}`,
    );
  }
}

/**
 * Create and validate every directory from `root` down to `directory` so
 * nested harness skill parents (such as `goose/config`, `user/.cursor`, and
 * `user/.gemini/config`) cannot traverse a session-planted symlink.
 */
export async function ensureRealContainedDirectory(root: string, directory: string): Promise<void> {
  const resolvedRoot = resolve(root);
  const resolvedDir = resolve(directory);
  assertContained(resolvedRoot, resolvedDir);
  await assertRealContainedDirectory(resolvedRoot, resolvedRoot);
  const rel = relative(resolvedRoot, resolvedDir);
  if (!rel) return;
  let current = resolvedRoot;
  for (const segment of rel.split(sep)) {
    current = resolve(current, segment);
    await mkdir(current, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    await assertRealContainedDirectory(current, resolvedRoot);
  }
}


export const BLOCKED_SHARED_FILENAMES =
  /^(?:\.env(?:\..*)?|auth\.json|\.credentials\.json|config\.toml|settings(?:\.local)?\.json|\.mcp\.json|credentials?|secrets?|plugins?|\.codex-plugin|\.claude-plugin|memory(?:\.md)?|\.netrc|\.git-credentials|.*\.(?:pem|key))$/i;


export interface SkillTreeVisitor {
  /** A directory the copy would create, by its path relative to the skill root. */
  directory(rel: string): Promise<void>;
  /** An ordinary file the copy would carry, with the real path to read it from. */
  file(rel: string, realPath: string, mode: number): Promise<void>;
}


/**
 * Walk one shared skill under its whole safety boundary, once.
 *
 * Copying and hashing are the same walk with different visitors deliberately:
 * the reuse test only means anything while the manifest it compares against is
 * produced by exactly the rules the copy obeys, and a second walker written
 * beside this one would drift out of that agreement silently.
 */
export async function walkSafeSkillTree(
  source: string,
  sourceRoot: string,
  visitor: SkillTreeVisitor,
  rel = '',
): Promise<void> {
  assertContained(sourceRoot, source);
  const resolvedSource = await realpath(source);
  if (resolvedSource !== resolve(source)) {
    throw new Error(`shared skill path resolves through a link: ${source}`);
  }
  assertContained(sourceRoot, resolvedSource);
  const stats = await lstat(resolvedSource);
  if (stats.isSymbolicLink()) throw new Error(`shared skill contains a symlink: ${source}`);
  if (BLOCKED_SHARED_FILENAMES.test(basename(source))) {
    throw new Error(`shared skill contains credential or configuration material: ${source}`);
  }
  if (stats.isDirectory()) {
    await visitor.directory(rel);
    for (const entry of await readdir(resolvedSource)) {
      if (entry === '.' || entry === '..') throw new Error('invalid shared skill entry');
      await walkSafeSkillTree(
        resolve(source, entry),
        sourceRoot,
        visitor,
        rel ? join(rel, entry) : entry,
      );
    }
    return;
  }
  if (!stats.isFile() || stats.nlink !== 1) {
    throw new Error(`shared skill contains a nonordinary file: ${source}`);
  }
  // Keep files private and discard special bits and group/other permissions.
  await visitor.file(rel, resolvedSource, 0o600 | (stats.mode & 0o100));
}


export async function copySafeSkillTree(
  source: string,
  target: string,
  sourceRoot: string,
): Promise<void> {
  await walkSafeSkillTree(source, sourceRoot, {
    directory: async (rel) => {
      const dir = resolve(target, rel);
      await mkdir(dir, { mode: 0o700 });
      await chmod(dir, 0o700);
    },
    file: async (rel, realPath, mode) => {
      const destination = resolve(target, rel);
      await copyFile(realPath, destination);
      await chmod(destination, mode);
    },
  });
}


/**
 * Replace one generated harness file without ever following a symlink already
 * occupying the target. A session can write its isolated state directory, so
 * plain `writeFile(target)` would let a stale/malicious symlink redirect the
 * daemon's next regeneration into another file. The temporary file is private
 * from creation and `rename` replaces the directory entry itself.
 */
export async function writeIsolatedHarnessFile(path: string, content: string): Promise<void> {
  const parent = dirname(path);
  const parentStats = await lstat(parent);
  if (!parentStats.isDirectory() || parentStats.isSymbolicLink()) {
    throw new Error(`isolated harness parent is not a real directory: ${parent}`);
  }
  const temporary = resolve(parent, `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { mode: 0o600, flag: 'wx' });
    await chmod(temporary, 0o600);
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}


const HARNESS_DIRS = {
  CLAUDE_CONFIG_DIR: 'claude',
  CODEX_HOME: 'codex',
  GOOSE_PATH_ROOT: 'goose',
  GROK_HOME: 'grok',
  CURSOR_HOME: 'cursor',
  OPENCODE_CONFIG_DIR: 'opencode',
  PI_CODING_AGENT_DIR: 'pi',
  XDG_CONFIG_HOME: 'user/.config',
  XDG_DATA_HOME: 'user/.local/share',
  XDG_STATE_HOME: 'state',
  XDG_CACHE_HOME: 'cache',
};

export const HOME_SUBDIRS = ['user', ...Object.values(HARNESS_DIRS), 'tmp'];
export const HARNESS_STATE_ENV_VARS = [...Object.keys(HARNESS_DIRS), AGENT_PRIVATE_STATE_ENV];

/**
 * The env overlay alone, without touching the filesystem. `TMPDIR` is the
 * short {@link roomSessionTmpDir} path; every other path is under `root`.
 */
export function roomAgentHomeEnv(root: string): Record<string, string> {
  const env: Record<string, string> = { HOME: resolve(root, 'user'), TMPDIR: roomSessionTmpDir(root) };
  for (const [name, dir] of Object.entries(HARNESS_DIRS)) env[name] = resolve(root, dir);
  return env;
}

export function harnessStateDirsFromEnv(env: Record<string, string | undefined>): {
  stateDirs: string[];
  tmpDir?: string;
} {
  const stateDirs: string[] = [];
  for (const name of HARNESS_STATE_ENV_VARS) {
    const value = env[name];
    if (value) stateDirs.push(resolve(value));
  }
  const tmp = env.TMPDIR;
  return { stateDirs, ...(tmp ? { tmpDir: resolve(tmp) } : {}) };
}
