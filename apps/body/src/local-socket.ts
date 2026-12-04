import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, type Stats } from 'node:fs';
import { lstat, mkdir, realpath, rename, symlink, unlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';

const privateMode = { recursive: true, mode: 0o700 };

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
  await mkdir(directory, privateMode);
  assertPrivateSocketDirectory(directory, await lstat(directory));
}

export function preparePrivateSocketDirectorySync(path: string): void {
  const directory = dirname(path);
  mkdirSync(directory, privateMode);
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

// A nested helper can use the enclosing room's private bind even if its
// inherited TMPDIR changes. Multiple visible rooms give no unique owner.
function enclosingRoomMount() {
  try {
    const mounts = readFileSync('/proc/self/mountinfo', 'utf8').split('\n')
      .map(line => line.split(' ')[4]).filter(path => path && /^\/(?:var\/)?tmp(?:\/beeline-[0-9a-f]{12}){1,2}$/.test(path) &&
        privateDirectory(lstatSync(path, { throwIfNoEntry: false })));
    if (mounts.length === 1) return mounts[0];
  } catch { /* Hosts without a private room mount use their storage roots. */ }
}
const enclosingScratch = enclosingRoomMount();

/** The external path is derived from the room identity, never from the target of a link. */
function externalScratch(room: string, create: boolean) {
  const bases = [homedir(), resolve(room, '../..'), process.env.XDG_STATE_HOME, enclosingScratch, '/var/tmp'];
  const paths = new Map<string, string>();
  for (const base of bases) {
    if (!base) continue;
    try {
      const real = realpathSync(base);
      const parent = checkoutParent(real) ?? real;
      if (parent === '/' || (parent !== enclosingScratch && /^\/(?:private\/)?tmp(?:\/|$)/.test(parent))) continue;
      const path = join(parent, `.beeline-scratch-${hash(room, 32)}`);
      if (create) mkdirSync(path, privateMode);
      const entry = lstatSync(path);
      if (privateDirectory(entry)) {
        if (create) return [path];
        paths.set(`${entry.dev}:${entry.ino}`, path);
      }
    } catch { /* An optional base may be absent or inaccessible. */ }
  }
  return [...paths.values()];
}

function checkoutParent(directory: string): string | undefined {
  const parent = dirname(directory);
  const outer = parent !== directory ? checkoutParent(parent) : undefined;
  if (outer) return outer;
  const git = join(directory, '.git');
  if (existsSync(join(git, 'HEAD')) || lstatSync(git, { throwIfNoEntry: false })?.isFile()) return parent;
}

export function ownedExternalScratch(room: string): string[] {
  return externalScratch(room, false);
}

export async function prepareRoomTmpDir(home: string, storageRoot = home): Promise<string> {
  const directory = resolve(home, 'tmp');
  const room = dirname(home);
  let [real] = storageRoot === home ? [] : ownedExternalScratch(room);
  if (!real) {
    try {
      await mkdir(directory, privateMode);
      real = await realpath(directory);
      if (real !== resolve(await realpath(storageRoot), relative(storageRoot, directory)) || (storageRoot !== home && checkoutParent(real)))
        throw new Error(`unsafe room scratch: ${directory}`);
    } catch (error) {
      if (storageRoot === home) throw error;
      [real] = externalScratch(room, true);
      if (!real) throw new Error(`no writable external scratch for ${room}`);
    }
  }
  real = await realpath(real);
  if (storageRoot !== home && checkoutParent(real)) throw new Error(`scratch inside checkout: ${real}`);

  try {
    return await linkScratch(roomSessionTmpDir(home), real);
  } catch {
    return linkScratch(roomSessionTmpDir(home, '/tmp'), real);
  }
}

async function linkScratch(alias: string, real: string): Promise<string> {
  await symlink(real, alias).catch(async error => {
    if (error.code !== 'EEXIST') throw error;
    if (await realpath(alias).catch(() => undefined) === real) return;
    const entry = await lstat(alias);
    if (!entry.isSymbolicLink() || entry.uid !== process.getuid?.()) throw error;
    const staged = alias + '-' + randomUUID();
    await symlink(real, staged);
    try { await rename(staged, alias); } finally { await unlink(staged).catch(() => undefined); }
  });
  return alias;
}
