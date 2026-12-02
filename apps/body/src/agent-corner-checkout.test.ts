import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, it } from 'vitest';
import { materializeAgentCornerCheckout } from './agent-corner-checkout.js';

const exec = promisify(execFile);
const git = async (...args: string[]) => (await exec('git', args)).stdout.trim();
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

it.each([
  'empty folder',
  'missing .git',
  'rebuilt storage',
  'both empty',
  'intact',
  'branch elsewhere',
  'moved remote',
])(
  'recovers %s without replacing bound folders',
  async (state) => {
    const root = await mkdtemp(join(tmpdir(), 'agent-checkout-'));
    roots.push(root);
    const seed = join(root, 'seed');
    await git('init', '-b', 'main', seed);
    await writeFile(join(seed, 'proof.txt'), 'seed\n');
    await git('-C', seed, 'add', '.');
    await git(
      '-C',
      seed,
      '-c',
      'user.name=Proof',
      '-c',
      'user.email=proof@example.com',
      'commit',
      '-m',
      'seed',
    );
    const input = {
      root,
      cornerId: 'thread',
      agentId: 'agent',
      sourceGitDir: join(seed, '.git'),
      remote: `file://${seed}`,
      branch: 'feature/thread',
      startRef: 'refs/heads/main',
      targetBranch: 'main',
    };
    const paths = await materializeAgentCornerCheckout(input);
    if (state === 'branch elsewhere') {
      const other = join(root, 'other');
      await git(`--git-dir=${paths.gitCommonDir}`, 'worktree', 'move', paths.path, other);
      await mkdir(paths.path);
      await writeFile(join(paths.path, 'proof.txt'), 'preserved\n');
      await expect(materializeAgentCornerCheckout(input)).rejects.toThrow(
        /already (checked out|used by worktree)/,
      );
      expect(await readFile(join(paths.path, 'proof.txt'), 'utf8')).toBe('preserved\n');
      expect(await git('-C', other, 'branch', '--show-current')).toBe(input.branch);
      return;
    }
    const pathInode = (await stat(paths.path)).ino;
    const gitInode = (await stat(paths.gitCommonDir)).ino;
    if (state === 'empty folder' || state === 'both empty') {
      for (const entry of await readdir(paths.path))
        await rm(join(paths.path, entry), { recursive: true, force: true });
    } else {
      await writeFile(join(paths.path, 'proof.txt'), 'local edit\n');
      await writeFile(join(paths.path, 'untracked.txt'), 'keep me\n');
      if (state === 'missing .git') {
        await git('-C', paths.path, 'add', 'proof.txt');
        await writeFile(join(paths.path, 'proof.txt'), 'unstaged edit\n');
        await rm(join(paths.path, '.git'));
      }
    }
    if (state === 'rebuilt storage') await rm(join(paths.gitCommonDir, 'HEAD'));
    if (state === 'both empty') {
      for (const entry of await readdir(paths.gitCommonDir))
        await rm(join(paths.gitCommonDir, entry), { recursive: true, force: true });
    }
    let movedHead: string | undefined;
    if (state === 'moved remote') {
      const moved = join(root, 'moved');
      await rename(seed, moved);
      input.remote = `file://${moved}`;
      await writeFile(join(moved, 'proof.txt'), 'remote update\n');
      await git('-C', moved, 'add', '.');
      await git(
        '-C',
        moved,
        '-c',
        'user.name=Proof',
        '-c',
        'user.email=proof@example.com',
        'commit',
        '-m',
        'remote update',
      );
      movedHead = await git('-C', moved, 'rev-parse', 'HEAD');
    }
    await materializeAgentCornerCheckout(input);
    if (movedHead) {
      expect(await git('-C', paths.path, 'remote', 'get-url', 'origin')).toBe(input.remote);
      expect(await git('-C', paths.path, 'rev-parse', 'refs/remotes/origin/main')).toBe(movedHead);
    }
    expect((await stat(paths.path)).ino).toBe(pathInode);
    expect((await stat(paths.gitCommonDir)).ino).toBe(gitInode);
    expect(await git('-C', paths.path, 'branch', '--show-current')).toBe(input.branch);
    const preserved = !['empty folder', 'both empty'].includes(state);
    expect(await readFile(join(paths.path, 'proof.txt'), 'utf8')).toBe(
      state === 'missing .git' ? 'unstaged edit\n' : preserved ? 'local edit\n' : 'seed\n',
    );
    if (state === 'missing .git')
      expect(await git('-C', paths.path, 'show', ':proof.txt')).toBe('local edit');
    if (preserved) {
      expect(await readFile(join(paths.path, 'untracked.txt'), 'utf8')).toBe('keep me\n');
      expect(await git('-C', paths.path, 'status', '--porcelain')).toContain('M proof.txt');
    }
  },
  30_000,
);

it(
  'preserves a temporarily unavailable real worktree during abandoned temporary worktree recovery',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'agent-checkout-'));
    roots.push(root);
    const seed = join(root, 'seed');
    await git('init', '-b', 'main', seed);
    await writeFile(join(seed, 'proof.txt'), 'seed\n');
    await git('-C', seed, 'add', '.');
    await git(
      '-C',
      seed,
      '-c',
      'user.name=Proof',
      '-c',
      'user.email=proof@example.com',
      'commit',
      '-m',
      'seed',
    );
    const input = {
      root,
      cornerId: 'thread',
      agentId: 'agent',
      sourceGitDir: join(seed, '.git'),
      remote: `file://${seed}`,
      branch: 'feature/thread',
      startRef: 'refs/heads/main',
      targetBranch: 'main',
    };
    const paths = await materializeAgentCornerCheckout(input);
    const other = join(root, 'other');
    const movedAside = join(root, 'other-moved');
    await git(
      `--git-dir=${paths.gitCommonDir}`,
      'worktree',
      'add',
      '-b',
      'feature/other',
      other,
      'refs/remotes/origin/main',
    );
    await git('-C', other, 'config', '--worktree', 'core.bare', 'false');
    await rename(other, movedAside);

    await rm(join(paths.path, '.git'));
    const worktrees = join(paths.gitCommonDir, 'worktrees');
    for (const entry of await readdir(worktrees)) {
      if (entry !== 'other') await rm(join(worktrees, entry), { recursive: true, force: true });
    }
    const abandonedWorktree = join(paths.path, '..', '.reattach-AbCd12', 'worktree');
    await mkdir(abandonedWorktree, { recursive: true });
    const abandonedReg = join(worktrees, 'reattach-stale');
    await mkdir(abandonedReg, { recursive: true });
    await writeFile(join(abandonedReg, 'gitdir'), `${join(abandonedWorktree, '.git')}\n`);
    await writeFile(join(abandonedReg, 'HEAD'), `ref: refs/heads/${input.branch}\n`);

    await materializeAgentCornerCheckout(input);

    await rename(movedAside, other);
    const listed = await git(`--git-dir=${paths.gitCommonDir}`, 'worktree', 'list', '--porcelain');
    expect(listed).not.toContain('/.reattach-');
    expect(listed).toContain(`worktree ${other}`);
    expect(await git('-C', other, 'branch', '--show-current')).toBe('feature/other');
    await expect(git('-C', other, 'status', '--porcelain')).resolves.toBe('');
    await expect(
      git(
        `--git-dir=${paths.gitCommonDir}`,
        'worktree',
        'add',
        join(root, 'replacement'),
        'feature/other',
      ),
    ).rejects.toThrow(/already (checked out|used by worktree)/);
  },
  30_000,
);
