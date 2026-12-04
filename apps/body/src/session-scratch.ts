import { mkdir, mkdtemp, readlink, readdir, realpath, rm, symlink } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { roomSessionTmpDir } from './agent-home-plan-managed-skills.js';
import { pidAlive } from './session-join/store.js';

async function removeSessionScratch(directory: string): Promise<void> {
  const alias = roomSessionTmpDir(directory);
  const target = await readlink(alias).catch((error) => {
    if (error.code !== 'ENOENT' && error.code !== 'EINVAL') throw error;
  });
  if (target && target === relative(await realpath(dirname(alias)), directory))
    await rm(alias, { force: true });
  await rm(directory, { recursive: true, force: true });
}

/** Each harness owns a directory. A later launch reclaims directories left by dead helpers. */
export async function prepareSessionScratch(agentState: string) {
  const root = join(agentState, 'session-scratch');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const parent = await realpath(root);
  for (const entry of await readdir(parent, { withFileTypes: true })) {
    const match = /^(\d+)-[a-zA-Z0-9]{6}$/.exec(entry.name);
    if (entry.isDirectory() && match && !pidAlive(Number(match[1])))
      await removeSessionScratch(join(parent, entry.name));
  }
  const directory = await mkdtemp(join(parent, process.pid + '-'));
  const alias = roomSessionTmpDir(directory);
  let path = alias;
  try {
    await symlink(relative(await realpath(dirname(alias)), directory), alias);
  } catch (error) {
    // A nested helper may see a read-only /var/tmp. Its directory is still writable.
    if (!['EROFS', 'EACCES', 'EPERM', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
    path = directory;
  }
  return { path, remove: () => removeSessionScratch(directory) };
}
