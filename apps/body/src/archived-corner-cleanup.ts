import { runOwnedFile } from './wait.js';
/** Destructive cleanup is called only with a persisted server-confirmed archive fact. */
import { lstat, readdir, rm } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import {
  ordinaryDirectory,
  storageTree,
  hasMount,
  reclaimWholeStorageObject,
  storageProcessUse,
  type WholeStorageOptions,
  type StorageReclaimEntry,
} from './helper-storage.js';
import { ownedExternalScratch } from './local-socket.js';
import { canonicalStoragePath } from './storage-filesystem.js';
import { DEPENDENCY_LAYERS_DIR, openDependencyLayer } from './dependency-generation.js';

// pidfds fence PID reuse. No environment values, arbitrary shell commands or
// process-group signals. Attribution requires an open file, cwd or an absolute argument
// within an exact closed-corner root. The helper and its ancestors are excluded.
const STOP = String.raw`
import os,sys,json,signal,time
roots=json.loads(sys.argv[1]); helper=int(sys.argv[2]); rows={}
def inside(p): return any(p==r or p.startswith(r+'/') for r in roots)
for name in os.listdir('/proc'):
 if not name.isdigit(): continue
 pid=int(name)
 try:
  base='/proc/'+name
  if os.stat(base).st_uid!=os.getuid(): continue
  with open(base+'/stat') as f: parts=f.read().rsplit(')',1)[1].split()
  with open(base+'/cmdline','rb') as f: args=f.read().decode(errors='replace').split('\0')
  cwd=os.readlink(base+'/cwd'); exe=os.readlink(base+'/exe')
  rows[pid]=(int(parts[1]),parts[19],cwd,args,exe)
 except (OSError,ValueError): continue
protected={os.getpid(),helper}; p=helper
while p in rows and rows[p][0] not in protected:
 p=rows[p][0]; protected.add(p)
brokers={pid for pid,(_,_,_,args,exe) in rows.items() if 'trusty-squire' in exe or any('trusty-squire' in a for a in args[:2])}
changed=True
while changed:
 changed=False
 for pid,(parent,_,_,_,_) in rows.items():
  if parent in brokers and pid not in brokers: brokers.add(pid); changed=True
protected.update(brokers)
def holds_file(pid):
 try:
  base='/proc/'+str(pid)+'/fd'
  for name in os.listdir(base):
   try:
    if inside(os.readlink(base+'/'+name).removesuffix(' (deleted)')): return True
   except OSError: pass
 except OSError: pass
 return False
selected=set()
for pid,(_,_,cwd,args,exe) in rows.items():
 if pid in protected or 'trusty-squire' in exe or any('trusty-squire' in a for a in args[:2]): continue
 if holds_file(pid) or inside(cwd) or any(inside(a.partition('=')[2] if a.startswith('--') and '=' in a else a) for a in args): selected.add(pid)
# Descendants belong to the attributed process, unless explicitly protected.
changed=True
while changed:
 changed=False
 for pid,(parent,_,_,args,exe) in rows.items():
  if parent in selected and pid not in selected and pid not in protected and 'trusty-squire' not in exe and not any('trusty-squire' in a for a in args[:2]):
   selected.add(pid); changed=True
fds=[]
try:
 for pid in selected:
  try:
   fd=os.pidfd_open(pid)
   with open('/proc/'+str(pid)+'/stat') as f: start=f.read().rsplit(')',1)[1].split()[19]
   if start!=rows[pid][1]: os.close(fd); continue
   fds.append(fd)
   signal.pidfd_send_signal(fd,signal.SIGTERM)
  except ProcessLookupError: pass
 if fds: time.sleep(0.5)
 for fd in fds:
  try: signal.pidfd_send_signal(fd,signal.SIGKILL)
  except ProcessLookupError: pass
 print(json.dumps({'stopped':len(fds)}))
finally:
 for fd in fds: os.close(fd)
`;

// Read NUL-delimited argv from the kernel: ps command text loses argument
// boundaries and could mistake a quoted mention of a path for a worker.
const DARWIN_ARGV = String.raw`
import ctypes,json,struct,sys
libc=ctypes.CDLL(None,use_errno=True)
def argv(pid):
    mib=(ctypes.c_int*3)(1,49,pid) # CTL_KERN, KERN_PROCARGS2
    size=ctypes.c_size_t(1024*1024)
    buf=ctypes.create_string_buffer(size.value)
    if libc.sysctl(mib,3,buf,ctypes.byref(size),None,0)!=0: raise OSError(ctypes.get_errno())
    data=buf.raw[:size.value]
    argc=struct.unpack_from('i',data)[0]
    pos=data.index(b'\0',4)+1
    while pos<len(data) and data[pos]==0: pos+=1
    return [a.decode(errors='replace') for a in data[pos:].split(b'\0')[:argc]]
result={}
for pid in json.loads(sys.argv[1]):
    try: result[str(pid)]=argv(pid)
    except (OSError,ValueError): pass # Exited or inaccessible: never attribute.
print(json.dumps(result))
`;

// macOS has no /proc or pidfds. Revalidate birth, command and exact
// cwd/argv attribution immediately before each signal.
async function stopDarwinProcesses(roots: string[]): Promise<number> {
  roots = roots.map(canonicalStoragePath);
  const snapshot = async () => {
    const { stdout } = await runOwnedFile('/bin/ps', ['-axo', 'pid=,ppid=,uid=,lstart=,command=']);
    return stdout.split('\n').flatMap((line) => {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+((?:\S+\s+){4}\S+)\s+(.+)$/);
      return match
        ? [
            {
              pid: Number(match[1]),
              parent: Number(match[2]),
              uid: Number(match[3]),
              birth: match[4]!,
              command: match[5]!,
            },
          ]
        : [];
    });
  };
  const files = async (pid: number): Promise<string[]> => {
    try {
      const { stdout } = await runOwnedFile('/usr/sbin/lsof', ['-a', '-p', String(pid), '-Fn']);
      return stdout
        .split('\n')
        .filter((line) => line.startsWith('n/'))
        .map((line) => canonicalStoragePath(line.slice(1)));
    } catch {
      return [];
    }
  };
  const inside = (path: string | undefined) =>
    path !== undefined && roots.some((root) => path === root || path.startsWith(`${root}/`));
  const attributed = async (pid: number): Promise<boolean> => {
    if ((await files(pid)).some(inside)) return true;
    try {
      const { stdout } = await runOwnedFile('/usr/bin/python3', [
        '-c',
        DARWIN_ARGV,
        JSON.stringify([pid]),
      ]);
      const args = (JSON.parse(stdout) as Record<string, string[]>)[pid] ?? [];
      return args.some((arg) => arg.startsWith('/') && inside(canonicalStoragePath(arg)));
    } catch {
      return false;
    }
  };
  const rows = await snapshot();
  const protectedPids = new Set([process.pid]);
  let parent = rows.find((row) => row.pid === process.pid)?.parent;
  while (parent && !protectedPids.has(parent)) {
    protectedPids.add(parent);
    parent = rows.find((row) => row.pid === parent)?.parent;
  }
  const brokers = new Set(
    rows
      .filter((row) =>
        row.command
          .split(/\s+/)
          .slice(0, 2)
          .some((arg) => arg.includes('trusty-squire')),
      )
      .map((row) => row.pid),
  );
  for (let changed = true; changed;) {
    changed = false;
    for (const row of rows)
      if (brokers.has(row.parent) && !brokers.has(row.pid)) {
        brokers.add(row.pid);
        changed = true;
      }
  }
  // One host-wide file inventory and one kernel argv collector avoid paying
  // lsof/Python startup for every unrelated process while holding storage idle.
  const candidates = rows.filter(
    (row) => !protectedPids.has(row.pid) && !brokers.has(row.pid) && row.uid === process.getuid?.(),
  );
  if (!candidates.length) return 0;
  const fileOwners = new Set<number>();
  {
    const { stdout } = await runOwnedFile(
      '/usr/sbin/lsof',
      ['-nP', '-a', '-u', String(process.getuid!()), '-Fpn'],
      { maxBuffer: 32 * 1024 * 1024 },
    );
    let pid: number | undefined;
    for (const line of stdout.split('\n')) {
      if (line.startsWith('p')) pid = Number(line.slice(1));
      else if (
        pid !== undefined &&
        line.startsWith('n/') &&
        inside(canonicalStoragePath(line.slice(1)))
      )
        fileOwners.add(pid);
    }
  }
  const { stdout: argvOutput } = await runOwnedFile(
    '/usr/bin/python3',
    ['-c', DARWIN_ARGV, JSON.stringify(candidates.map((row) => row.pid))],
    { maxBuffer: 32 * 1024 * 1024 },
  );
  const argumentsByPid = JSON.parse(argvOutput) as Record<string, string[]>;
  let stopped = 0;
  for (const row of candidates) {
    if (
      !fileOwners.has(row.pid) &&
      !(argumentsByPid[row.pid] ?? []).some(
        (arg) => arg.startsWith('/') && inside(canonicalStoragePath(arg)),
      )
    )
      continue;
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      const current = (await snapshot()).find((candidate) => candidate.pid === row.pid);
      if (
        !current ||
        current.birth !== row.birth ||
        current.command !== row.command ||
        !(await attributed(row.pid))
      )
        break;
      try {
        process.kill(row.pid, signal);
        if (signal === 'SIGTERM') stopped++;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
  }
  return stopped;
}

async function stopArchivedProcesses(roomId: string, roots: string[]): Promise<void> {
  if (!roots.length) return;
  let stopped: number;
  if (process.platform === 'darwin') {
    stopped = await stopDarwinProcesses(roots);
  } else if (process.platform === 'linux') {
    const result = await runOwnedFile(
      '/usr/bin/python3',
      ['-c', STOP, JSON.stringify(roots), String(process.pid)],
      { maxBuffer: 1024 },
    );
    ({ stopped } = JSON.parse(result.stdout) as { stopped: number });
  } else {
    throw new Error('unsupported archived process attribution platform');
  }
  if (stopped) console.log(`[helper] archived Room ${roomId} stopped ${stopped} attributed processes`);
}

/** Called with an explicit archive fact while the host holds the idle Room lease. */
export async function removeArchivedRoomData(
  roomId: string,
  roots: string[],
  options: WholeStorageOptions = {},
): Promise<void> {
  try {
    const existing: string[] = [];
    const scratch = roots.flatMap(ownedExternalScratch);
    for (const path of [...scratch, ...roots])
      if (await ordinaryDirectory(path) && !(await hasMount(path))) existing.push(path);
    if (!options.dryRun) await stopArchivedProcesses(roomId, existing);
    // The sweep's process snapshot may still list children we just stopped.
    const inUse = storageProcessUse({ progress: options.progress });
    for (const path of existing) {
      const keepRoot = roots.includes(path) && ownedExternalScratch(path).length > 0;
      await reclaimWholeStorageObject(path, true, { ...options, inUse, keepRoot });
    }
  } catch (error) {
    console.warn(`[helper] archived Room ${roomId} cleanup failed:`, error);
  }
}

export async function removeArchivedCornerData(
  supervisorRoot: string,
  cornerId: string,
  checkout: string,
  options: WholeStorageOptions & { runtimeDir?: string; checkoutOnly?: boolean } = {},
): Promise<StorageReclaimEntry[]> {
  if (!/^[a-zA-Z0-9-]{1,80}$/.test(cornerId)) throw new Error('invalid archived thread id');
  const base = resolve(supervisorRoot, 'beeline');
  if (resolve(checkout) !== resolve(base, 'corners', basename(checkout)))
    throw new Error('invalid archived checkout root');
  const roots = [checkout];
  // The private repository has the same deterministic key as the recorded
  // checkout. Recover it without Git metadata after an interrupted deletion.
  const itemId = basename(checkout);
  if (/^[a-f0-9]{64}$/.test(itemId))
    roots.push(resolve(base, 'repositories', `agent-corner-${itemId}.git`));
  if (!options.checkoutOnly) {
    if (options.runtimeDir) roots.push(resolve(options.runtimeDir, 'rooms', cornerId));
    for (const agent of await readdir(resolve(base, 'agents')).catch(() => [])) {
      if (/^[a-f0-9]{64}$/.test(agent)) roots.push(resolve(base, 'agents', agent, 'rooms', cornerId));
    }
  }
  const entries: StorageReclaimEntry[] = [];
  try {
    const existing: string[] = [];
    for (const path of roots) if (await ordinaryDirectory(path)) existing.push(path);
    if (!options.dryRun) await stopArchivedProcesses(cornerId, existing);
    for (const path of existing) {
      if (ownedExternalScratch(path).length) {
        await removeArchivedRoomData(cornerId, [path], options);
        continue;
      }
      // A remaining mount is an operational failure, never permission
      // to walk into an unrelated mounted filesystem.
      if (await hasMount(path)) throw new Error(`archived thread mount still present: ${path}`);
      let allocatedBytes = 0,
        freedBytes = 0,
        files = 0;
      const tree = await storageTree(path, options.progress).catch(() => undefined);
      const seen = new Map<
        string,
        { bytes: number; links: number; count: number; directory: boolean }
      >();
      for (const item of tree?.values() ?? []) {
        if (!item.directory) files++;
        const key = `${item.dev}:${item.ino}`;
        const inode = seen.get(key) ?? {
          bytes: item.blocks,
          links: item.links,
          count: 0,
          directory: item.directory,
        };
        inode.count++;
        seen.set(key, inode);
      }
      for (const item of seen.values()) {
        allocatedBytes += item.bytes;
        if (item.directory || item.count >= item.links) freedBytes += item.bytes;
      }
      if (!options.dryRun) {
        const layers = resolve(path, DEPENDENCY_LAYERS_DIR);
        for (const layer of await readdir(layers).catch(() => []))
          await openDependencyLayer(resolve(layers, layer));
        await rm(path, { recursive: true, force: true });
        if (files > 0)
          console.log(`[helper] storage cleared ${path}; deleted ${files} files; freed ${freedBytes} bytes`);
      }
      const entry: StorageReclaimEntry = {
        roomId: cornerId,
        path,
        kind: 'archived',
        allocatedBytes,
        freedBytes,
      };
      entries.push(entry);
      options.log?.(entry);
    }
    // Missing roots are already clean, including after an interrupted prior pass.
    if (!options.dryRun && (await lstat(checkout).catch(() => undefined)))
      throw new Error('archived checkout survived cleanup');
  } catch (error) {
    // One attempt per caller trigger. A leftover must not stall the host sweep.
    console.warn(`[helper] archived thread ${cornerId} cleanup failed:`, error);
  }
  return entries;
}
