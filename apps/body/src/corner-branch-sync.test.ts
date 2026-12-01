import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { syncCornerBranch } from './corner-branch-sync.js';

const exec = promisify(execFile);

it.each([false, true])(
  'preserves an unfinished rebase and its resolutions (apply=%s)',
  async (apply) => {
    const root = await mkdtemp(join(tmpdir(), 'branch-sync-'));
    const git = (...args: string[]) =>
      exec('git', ['-C', root, '-c', 'user.name=T', '-c', 'user.email=t@t', ...args]);
    try {
      await git('init', '-b', 'main');
      await writeFile(join(root, 'file'), 'base\n');
      await git('add', 'file');
      await git('commit', '-m', 'base');
      await git('checkout', '-b', 'feature');
      await writeFile(join(root, 'file'), 'feature\n');
      await git('commit', '-am', 'feature');
      await git('checkout', 'main');
      await writeFile(join(root, 'file'), 'main\n');
      await git('commit', '-am', 'main');
      await git('checkout', 'feature');
      await expect(git('rebase', ...(apply ? ['--apply'] : []), 'main')).rejects.toThrow();
      await writeFile(join(root, 'file'), 'partially resolved\n');
      await git('add', 'file');
      const head = (await git('rev-parse', 'HEAD')).stdout;
      await expect(
        syncCornerBranch({ worktreePath: root, featureBranch: 'feature' }),
      ).rejects.toThrow('a rebase is in progress');
      expect(await readFile(join(root, 'file'), 'utf8')).toBe('partially resolved\n');
      expect((await git('show', ':file')).stdout).toBe('partially resolved\n');
      expect((await git('rev-parse', 'HEAD')).stdout).toBe(head);
      await git('rebase', '--abort');
      expect((await git('branch', '--show-current')).stdout.trim()).toBe('feature');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('skips git fetch and token RPC when local HEAD matches observedHeadSha on ordinary turns, but always fetches on review/merge, mismatch, missing sha, or push rejection', async () => {
  const root = await mkdtemp(join(tmpdir(), 'branch-sync-cond-'));
  const bare = join(root, 'origin.git');
  const work = join(root, 'work');
  const other = join(root, 'other');
  const git = (cwd: string, ...args: string[]) =>
    exec('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@t', ...args]);
  try {
    await exec('git', ['init', '--bare', '-b', 'main', bare]);
    await exec('git', ['clone', `file://${bare}`, work]);
    await writeFile(join(work, 'file'), 'v1\n');
    await git(work, 'checkout', '-b', 'feature');
    await git(work, 'add', 'file');
    await git(work, 'commit', '-m', 'v1');
    await git(work, 'push', '-u', 'origin', 'feature');
    const v1Sha = (await git(work, 'rev-parse', 'HEAD')).stdout.trim();

    // Advance origin from a second clone so a real fetch would fast-forward.
    await exec('git', ['clone', `file://${bare}`, other]);
    await git(other, 'checkout', 'feature');
    await writeFile(join(other, 'file'), 'v2\n');
    await git(other, 'commit', '-am', 'v2');
    await git(other, 'push', 'origin', 'feature');
    const v2Sha = (await git(other, 'rev-parse', 'HEAD')).stdout.trim();

    // 1) Ordinary turn with localHead === observedHeadSha skips resolveEnv and git fetch.
    const resolveEnvSkip = vi.fn(async () => undefined);
    await expect(
      syncCornerBranch({
        worktreePath: work,
        featureBranch: 'feature',
        observedHeadSha: v1Sha,
        resolveEnv: resolveEnvSkip,
      }),
    ).resolves.toBe('unchanged');
    expect(resolveEnvSkip).not.toHaveBeenCalled();
    expect((await git(work, 'rev-parse', 'HEAD')).stdout.trim()).toBe(v1Sha);

    // 2) Review/merge wake (requiresAuthoritativeFetch: true) forces full fetch even when observedHeadSha matches local HEAD.
    const resolveEnvReview = vi.fn(async () => undefined);
    await expect(
      syncCornerBranch({
        worktreePath: work,
        featureBranch: 'feature',
        observedHeadSha: v1Sha,
        requiresAuthoritativeFetch: true,
        resolveEnv: resolveEnvReview,
      }),
    ).resolves.toBe('fast-forwarded');
    expect(resolveEnvReview).toHaveBeenCalledOnce();
    expect((await git(work, 'rev-parse', 'HEAD')).stdout.trim()).toBe(v2Sha);

    // Advance origin again to v3.
    await writeFile(join(other, 'file'), 'v3\n');
    await git(other, 'commit', '-am', 'v3');
    await git(other, 'push', 'origin', 'feature');
    const v3Sha = (await git(other, 'rev-parse', 'HEAD')).stdout.trim();

    // 3) Mismatched observedHeadSha runs full fetch.
    const resolveEnvMismatch = vi.fn(async () => undefined);
    await expect(
      syncCornerBranch({
        worktreePath: work,
        featureBranch: 'feature',
        observedHeadSha: v3Sha,
        resolveEnv: resolveEnvMismatch,
      }),
    ).resolves.toBe('fast-forwarded');
    expect(resolveEnvMismatch).toHaveBeenCalledOnce();
    expect((await git(work, 'rev-parse', 'HEAD')).stdout.trim()).toBe(v3Sha);

    // Advance origin again to v4.
    await writeFile(join(other, 'file'), 'v4\n');
    await git(other, 'commit', '-am', 'v4');
    await git(other, 'push', 'origin', 'feature');
    const v4Sha = (await git(other, 'rev-parse', 'HEAD')).stdout.trim();

    // 4) pushRejected: true forces full fetch even when observedHeadSha matches local HEAD.
    const resolveEnvPush = vi.fn(async () => undefined);
    await expect(
      syncCornerBranch({
        worktreePath: work,
        featureBranch: 'feature',
        observedHeadSha: v3Sha,
        pushRejected: true,
        resolveEnv: resolveEnvPush,
      }),
    ).resolves.toBe('fast-forwarded');
    expect(resolveEnvPush).toHaveBeenCalledOnce();
    expect((await git(work, 'rev-parse', 'HEAD')).stdout.trim()).toBe(v4Sha);

    // 5) Missing observedHeadSha runs full fetch.
    const resolveEnvMissing = vi.fn(async () => undefined);
    await expect(
      syncCornerBranch({
        worktreePath: work,
        featureBranch: 'feature',
        resolveEnv: resolveEnvMissing,
      }),
    ).resolves.toBe('unchanged');
    expect(resolveEnvMissing).toHaveBeenCalledOnce();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
