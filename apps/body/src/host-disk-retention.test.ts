import { execFile } from 'node:child_process';
import { lstat, readdir, access, mkdir, mkdtemp, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, it } from 'vitest';
import { pruneDeletedRuntimes, pruneRepositoryCaches, repositoryCacheIsPublished } from './host-disk-retention.js';

const execFileAsync = promisify(execFile);
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

it('immediately removes confirmed retired runtimes including homes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'beeline-retention-'));
  roots.push(root);
  const deleted = join(root, 'beeline', 'deleted-runtimes');
  const now = Date.now();
  const old = join(deleted, `${'a'.repeat(64)}-${now - 31 * 86400_000}`);
  const oldWithHome = join(deleted, `${'d'.repeat(64)}-${now - 31 * 86400_000}`);
  const fresh = join(deleted, `${'b'.repeat(64)}-${now}`);
  const unknown = join(deleted, 'operator-notes');
  await Promise.all([old, fresh, unknown].map((path) => mkdir(path, { recursive: true })));
  await mkdir(join(oldWithHome, 'rooms', 'one', 'agent-home', 'codex', 'sessions'), { recursive: true });
  await writeFile(join(oldWithHome, 'rooms', 'one', 'agent-home', 'codex', 'sessions', 'thread.json'), 'history');
  expect(new Set(await pruneDeletedRuntimes(root, now))).toEqual(new Set([old, oldWithHome, fresh]));
  await expect(access(old)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(access(fresh)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(access(oldWithHome)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(access(unknown)).resolves.toBeUndefined();
});

it('expires an old bare clone only if git has no linked checkout', async () => {
  const { root, bare, checkout } = await repositoryCacheFixture();
  const now = Date.now();
  const options = { inUse: async () => false };
  await ageTree(bare, now);
  expect(await pruneRepositoryCaches(root, now, options)).toEqual([]);
  await execFileAsync('git', [`--git-dir=${bare}`, 'worktree', 'remove', checkout]);
  await ageTree(bare, now);
  expect(await pruneRepositoryCaches(root, now, options)).toEqual([bare]);
  await expect(access(bare)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('ignores a missing linked checkout and requires origin coverage of local branches', async () => {
  const { bare, checkout } = await repositoryCacheFixture();
  const git = async (args: string[]) =>
    (await execFileAsync('git', [`--git-dir=${bare}`, ...args])).stdout;
  await execFileAsync('git', ['-C', checkout, 'switch', '-c', 'local-only']);
  await execFileAsync('git', ['-C', checkout, '-c', 'user.name=Bee', '-c', 'user.email=bee@example.test',
    'commit', '--allow-empty', '-m', 'local work']);
  await rename(checkout, `${checkout}-moved`);
  expect(await git(['worktree', 'list', '--porcelain'])).toContain('prunable ');
  expect(await repositoryCacheIsPublished(bare, git)).toBe(false);
  await git(['update-ref', 'refs/remotes/origin/local-only', 'refs/heads/local-only']);
  expect(await repositoryCacheIsPublished(bare, git)).toBe(true);
  for (const failingCommand of ['worktree', 'rev-list']) {
    const gitOutput = async (args: string[]) => args[0] === failingCommand ? undefined : git(args);
    expect(await repositoryCacheIsPublished(bare, gitOutput)).toBe(false);
  }
});

async function repositoryCacheFixture() {
  const root = await mkdtemp(join(tmpdir(), 'beeline-repo-retention-'));
  roots.push(root);
  const repositories = join(root, 'beeline', 'repositories');
  await mkdir(repositories, { recursive: true });
  const source = join(root, 'source');
  await execFileAsync('git', ['init', source]);
  await writeFile(join(source, 'README'), 'recoverable commit');
  await execFileAsync('git', ['-C', source, 'add', 'README']);
  await execFileAsync('git', ['-C', source, '-c', 'user.name=Bee', '-c', 'user.email=bee@example.test', 'commit', '-m', 'seed']);
  const bare = join(repositories, `${'c'.repeat(24)}.git`);
  await execFileAsync('git', ['clone', '--bare', source, bare]);
  const branch = (await execFileAsync('git', ['-C', source, 'symbolic-ref', '--short', 'HEAD'])).stdout.trim();
  await execFileAsync('git', [`--git-dir=${bare}`, 'fetch', source,
    `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
  const checkout = join(root, 'checkout');
  await execFileAsync('git', [`--git-dir=${bare}`, 'worktree', 'add', '--detach', checkout]);
  return { root, bare, checkout };
}

async function ageTree(path: string, now: number): Promise<void> {
  if ((await lstat(path)).isDirectory()) for (const child of await readdir(path)) await ageTree(join(path, child), now);
  await utimes(path, new Date(now - 8 * 86400_000), new Date(now - 8 * 86400_000));
}
