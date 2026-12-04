import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, realpathSync, type Stats } from 'node:fs';
import { lstat, mkdir, realpath, rename, symlink, unlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';

function hash(key: string, length: number): string {
  return createHash('sha256').update(key).digest('hex').slice(0, length);
}

/** A bounded endpoint, independent of home/install paths and macOS TMPDIR. */
export function privateSocketPath(key: string): string {
  // /var/tmp remains visible to Room clients whose /tmp is a private namespace.
  return `/var/tmp/beeline-${process.getuid!()}-${hash(key, 32)}/control.sock`;
}

export async function preparePrivateSocketDirectory(path: string): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  assertPrivateSocketDirectory(directory, await lstat(directory));
}

export function preparePrivateSocketDirectorySync(path: string): void {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  assertPrivateSocketDirectory(directory, lstatSync(directory));
}

function privateDirectory(entry?: Stats): boolean {
  return !!entry?.isDirectory() && entry.uid === process.getuid!() && !(entry.mode & 0o077);
}

function assertPrivateSocketDirectory(directory: string, entry: Stats): void {
  if (!privateDirectory(entry))
    throw new Error(`expected a private helper control directory: ${directory}`);
}

/** A stable room alias short enough for Unix sockets, also mounted by Bubblewrap. */
export function roomSessionTmpDir(root: string, base?: string): string {
  // Nested helpers can create links in their own mounted scratch.
  const inherited = tmpdir();
  base ??= /^\/var\/tmp\/beeline-[0-9a-f]{12}$/.test(inherited) &&
    lstatSync(inherited, { throwIfNoEntry: false })?.isDirectory() ? inherited : '/var/tmp';
  return join(base, `beeline-${hash(resolve(root), 12)}`);
}

/** The external path is derived from the room identity, never from the target of a link. */
function externalRoomScratch(room: string): string {
  // The nested helper's home is mounted across launches. Its /tmp is private.
  const home = realpathSync(homedir());
  const base = /^\/(?:private\/)?tmp(?:\/|$)/.test(home) ? resolve(room, '../..') : home;
  return join(checkoutParent(base) ?? base, `.beeline-scratch-${hash(room, 32)}`);
}

function checkoutParent(directory: string): string | undefined {
  const parent = dirname(directory);
  const outer = parent !== directory ? checkoutParent(parent) : undefined;
  if (outer) return outer;
  const git = join(directory, '.git');
  if (existsSync(join(git, 'HEAD')) || lstatSync(git, { throwIfNoEntry: false })?.isFile()) return parent;
}

export function ownedExternalScratch(room: string): string[] {
  const path = externalRoomScratch(room);
  const info = lstatSync(path, { throwIfNoEntry: false });
  return privateDirectory(info) ? [path] : [];
}

export async function prepareRoomTmpDir(home: string, storageRoot = home): Promise<string> {
  const directory = resolve(home, 'tmp');
  const alias = roomSessionTmpDir(home);
  const room = dirname(home);
  let [real] = storageRoot === home ? [] : ownedExternalScratch(room);
  if (!real) {
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      real = await realpath(directory);
      if (real !== resolve(await realpath(storageRoot), relative(storageRoot, directory)) || (storageRoot !== home && checkoutParent(real)))
        throw new Error(`unsafe room scratch: ${directory}`);
    } catch (error) {
      if (storageRoot === home) throw error;
      real = externalRoomScratch(room);
      await preparePrivateSocketDirectory(join(real, 'socket'));
    }
  }
  real = await realpath(real);
  if (storageRoot !== home && checkoutParent(real)) throw new Error(`scratch inside checkout: ${real}`);

  try {
    const target = relative(await realpath(dirname(alias)), real);
    await symlink(target, alias).catch(async error => {
      if (error.code !== 'EEXIST') throw error;
      if (await realpath(alias).catch(() => undefined) === real) return;
      const entry = await lstat(alias);
      if (!entry.isSymbolicLink() || entry.uid !== process.getuid?.()) throw error;
      const staged = alias + '-' + randomUUID();
      await symlink(target, staged);
      try { await rename(staged, alias); } finally { await unlink(staged).catch(() => undefined); }
    });
    return alias;
  } catch (error) {
    console.error(`[body] short TMPDIR link unavailable under ${home}:`, error);
    return real;
  }
}
