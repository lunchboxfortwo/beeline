import { runOwnedFile } from './wait.js';
import { access, lstat, readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';

/**
 * Two agents, one branch. The branch on GitHub, not any one helper's
 * checkout, is the shared artifact, so before a thread turn the remote branch
 * is fetched and this checkout is brought onto it:
 *
 *   - remote absent, or already contained in this checkout → nothing to do;
 *   - this checkout strictly behind → fast-forward;
 *   - the histories diverged → rebase this checkout's own commits on top;
 *   - uncommitted work (apart from untracked node_modules) or a conflicting
 *     rebase → keep local work and throw.
 *
 * Unpublished commits survive a failed sync. The remote is never force-pushed.
 */
export async function syncCornerBranch(input: {
  worktreePath: string;
  featureBranch: string;
  env?: NodeJS.ProcessEnv;
  /** Lazily resolves GitHub credentials only when a remote fetch is actually required. */
  resolveEnv?: () => Promise<NodeJS.ProcessEnv | undefined>;
  /** Server-observed remote head SHA for this branch, if known. */
  observedHeadSha?: string;
  /** True on review, merge, or PR-gate wakes that must always run an authoritative fetch. */
  requiresAuthoritativeFetch?: boolean;
  /** True after a push rejection, forcing an authoritative fetch before retrying. */
  pushRejected?: boolean;
}): Promise<'unchanged' | 'fast-forwarded' | 'rebased'> {
  let activeEnv = input.env;
  const git = async (args: readonly string[], env?: NodeJS.ProcessEnv) =>
    (
      await runOwnedFile('git', ['-C', input.worktreePath, ...args], {
        ...(env ? { env } : {}),
        maxBuffer: 4 * 1024 * 1024,
      })
    ).stdout;
  const marker = await readFile(resolve(input.worktreePath, '.git'), 'utf8').catch(() => '');
  const gitDir = resolve(
    input.worktreePath,
    marker.startsWith('gitdir: ') ? marker.slice(8).trim() : '.git',
  );
  // Always guard unfinished rebases locally before any remote call.
  for (const directory of ['rebase-merge', 'rebase-apply'])
    if (
      await access(resolve(gitDir, directory)).then(
        () => true,
        () => false,
      )
    )
      throw new Error('a rebase is in progress; finish it before refreshing the branch');
  const local = await git(['rev-parse', '--verify', 'HEAD']).then(
    (out) => out.trim(),
    () => undefined,
  );
  // Skip pre-turn token RPC + git fetch on ordinary turns when local HEAD already matches
  // the server-observed branch head SHA.
  if (
    !input.requiresAuthoritativeFetch &&
    !input.pushRejected &&
    input.observedHeadSha &&
    local &&
    local === input.observedHeadSha
  ) {
    return 'unchanged';
  }
  if (!activeEnv && input.resolveEnv) activeEnv = await input.resolveEnv();
  const remoteRef = `refs/remotes/origin/${input.featureBranch}`;
  const fetched = await git(
    ['fetch', 'origin', `+refs/heads/${input.featureBranch}:${remoteRef}`],
    activeEnv,
  ).then(
    () => true,
    (error) => {
      if (
        /remote ref does not exist|remote reference does not exist|couldn't find remote ref/i.test(
          String(error),
        )
      )
        return false;
      throw error;
    },
  );
  // Nothing has been pushed to this branch yet: this checkout is all of it.
  if (!fetched) return 'unchanged';
  const remote = (await git(['rev-parse', remoteRef], activeEnv)).trim();
  const contains = (head: string, ancestor: string) =>
    git(['merge-base', '--is-ancestor', ancestor, head], activeEnv).then(
      () => true,
      () => false,
    );
  // Equal, or ahead: this checkout's push will fast-forward the branch.
  if (local && (local === remote || (await contains(local, remote)))) return 'unchanged';
  // Exclude node_modules only from the untracked scan. Prepared dependencies
  // can be symlinks, which a directory-only gitignore rule does not match.
  // Keep file paths so a symlink in a removed workspace remains visible.
  const tracked = await git(['status', '--porcelain=v1', '--untracked-files=no'], activeEnv);
  const untracked = await git(
    ['ls-files', '--others', '--exclude-standard', '--exclude=node_modules/', '-z'],
    activeEnv,
  );
  const dirtyPaths = tracked.split('\n').filter(Boolean).map((entry) => entry.slice(3));
  for (const path of untracked.split('\0').filter(Boolean)) {
    if (basename(path) === 'node_modules') {
      const entry = await lstat(resolve(input.worktreePath, path)).catch(() => undefined);
      if (entry?.isSymbolicLink()) continue;
    }
    dirtyPaths.push(JSON.stringify(path));
  }
  if (dirtyPaths.length)
    throw new Error(
      `Local changes in ${dirtyPaths.join(', ')} were preserved. Commit or stash them before syncing with the remote branch.`,
    );
  if (!local) {
    await git(['checkout', '--quiet', '-B', input.featureBranch, remote], activeEnv);
    return 'fast-forwarded';
  }
  const behind = await contains(remote, local);
  try {
    await git(behind ? ['merge', '--ff-only', remote] : ['rebase', remote], activeEnv);
    return behind ? 'fast-forwarded' : 'rebased';
  } catch (error) {
    if (!behind) await git(['rebase', '--abort'], activeEnv).catch(() => undefined);
    throw new Error('rebase conflict: local commits preserved; resolve against the remote branch', {
      cause: error,
    });
  }
}
