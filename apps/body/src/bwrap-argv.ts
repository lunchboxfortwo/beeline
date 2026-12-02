import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import type { SandboxMountPlan } from './bwrap-sandbox.js';
import { preparePrivateSocketDirectorySync } from './local-socket.js';

export function normalize(paths: Array<string | undefined>): string[] {
  return [...new Set(paths.flatMap(path => path ? [resolve(path)] : []))].sort();
}

export interface WrappedCommand {
  command: string;
  args: string[];
}


/** Mounts each `tree upper work` triple before the unprivileged inner sandbox. */
const OVERLAY_BOOTSTRAP = `set -eu
while [ "$1" != -- ]; do
  mount -t overlay overlay -o "lowerdir=$1,upperdir=$2,workdir=$3,userxattr" "$1"
  shift 3
done
shift
exec "$@"`;

/** Prepare mountpoints on namespace-only copies of their parents. */
const MOUNTPOINT_BOOTSTRAP = `set -eu
scratch_link=$1
shift
scratch=/dev/shm/beeline-masks
mkdir "$scratch"
i=0
while [ "$1" != -- ]; do
  mkdir "$scratch/$i" "$scratch/$i/lower" "$scratch/$i/upper" "$scratch/$i/work"
  mount --bind "$1" "$scratch/$i/lower"
  mount -t overlay overlay -o "lowerdir=$scratch/$i/lower,upperdir=$scratch/$i/upper,workdir=$scratch/$i/work,userxattr" "$1"
  i=$((i + 1))
  shift
done
shift
while [ "$1" != -- ]; do mkdir -p -- "$1"; shift; done
shift
if [ -n "$scratch_link" ]; then
  if [ -L "$scratch_link" ]; then rm -- "$scratch_link"; fi
  mkdir -p -- "$scratch_link"
fi
exec "$@"`;

const OVERLAY_CAPABILITIES = [
  '--unshare-user', '--uid', '0', '--gid', '0',
  ...['CAP_SYS_ADMIN', 'CAP_DAC_OVERRIDE', 'CAP_SETFCAP'].flatMap(cap => ['--cap-add', cap]),
];
const MOUNTPOINT_NAMESPACE = ['--bind', '/', '/', '--dev-bind', '/dev', '/dev', '--tmpfs', '/dev/shm'];
const BOOTSTRAP_COMMAND = ['--die-with-parent', '--', 'sh', '-c', MOUNTPOINT_BOOTSTRAP, 'beeline-mountpoints'];
const MOUNTPOINT_PROBE_PARENT = '/dev/shm/beeline-mountpoint-probe';
const SCRATCH_MOUNTPOINTS = '/dev/shm/beeline-scratch-mountpoints';
const maskMountSupport = new Map<string, boolean>();

function supportsMaskMounts(bwrapPath: string, mode: 'native' | 'outer'): boolean {
  const key = JSON.stringify([bwrapPath, mode]);
  const cached = maskMountSupport.get(key);
  if (cached !== undefined) return cached;
  const args = mode === 'native' ? ['--help'] : [
    ...OVERLAY_CAPABILITIES, ...MOUNTPOINT_NAMESPACE, '--dir', MOUNTPOINT_PROBE_PARENT,
    ...BOOTSTRAP_COMMAND, '', MOUNTPOINT_PROBE_PARENT, '--', '--', '/usr/bin/true',
  ];
  const probe = spawnSync(bwrapPath, args, { encoding: 'utf8', timeout: 3000 });
  const supported = probe.status === 0 &&
    (mode === 'outer' || /^\s+--tmp-overlay\s/m.test(probe.stdout));
  maskMountSupport.set(key, supported);
  return supported;
}

/**
 * Wrap `command`/`args` so they run under bwrap with `plan`'s mount table.
 *
 * Argument order is load-bearing and asserted by tests: bwrap applies mount
 * operations in the order given, so the root bind must come first and every
 * per-session mount must come after the `/tmp` tmpfs that would shadow it.
 */
export function buildBwrapArgv({ bwrapPath, plan, cwd, command, args: commandArgs = [] }: {
  bwrapPath: string;
  plan: SandboxMountPlan;
  cwd: string;
  command: string;
  args?: string[];
}): WrappedCommand {
  const overlays = plan.overlays ?? [];
  const missingPaths = plan.masks.filter(mask => mask.create).map(mask => mask.path);
  const mountpointParents = missingPaths.map(path => {
    let parent = dirname(path);
    while (!lstatSync(parent, { throwIfNoEntry: false })) parent = dirname(parent);
    return parent;
  });
  if (plan.scratchAlias) mountpointParents.push(dirname(plan.scratchAlias.path));
  const parents = normalize(mountpointParents).filter((parent, _index, all) => !all.some(other =>
    other !== parent && parent.startsWith(`${other}/`)));
  // Keep the private root, /tmp and /dev mounts and the session's /proc.
  const nativeMaskMounts = parents.length > 0 && parents.every(parent =>
    parent !== '/' && !/^\/(dev|proc|tmp)(\/|$)/.test(parent)) &&
    supportsMaskMounts(bwrapPath, 'native');
  const skipMountpoints = parents.length > 0 && !nativeMaskMounts &&
    !supportsMaskMounts(bwrapPath, 'outer');
  const scratchAlias = skipMountpoints ? undefined : plan.scratchAlias;
  let masks = plan.masks;
  if (skipMountpoints) {
    const skipped: string[] = [];
    masks = masks.flatMap(mask => {
      if (!mask.create) return [mask];
      // The path can appear after the mount plan was assembled.
      const current = lstatSync(mask.path, { throwIfNoEntry: false });
      if (current) return [{ path: mask.path, kind: current.isDirectory() ? 'dir' : 'file' }];
      skipped.push(mask.path);
      return [];
    });
    if (plan.scratchAlias) skipped.push(plan.scratchAlias.path);
    if (skipped.length) console.warn(`[body] sandbox skipped mountpoints ${JSON.stringify(skipped)}`);
  }
  const scratchParent = scratchAlias && parents.find(parent => scratchAlias.path.startsWith(`${parent}/`));
  const args = [
    // sd_bus rejects peers whose PID cannot be resolved in its namespace.
    ...(plan.userBus ? [] : ['--unshare-pid']),
    // Overlay setup needs namespace root. SETFCAP permits remapping that UID
    // in the inner namespace, which drops all capabilities before the command.
    ...(overlays.length ? OVERLAY_CAPABILITIES : []),
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
  ];
  // `--dev-bind-try`: a host without the node still spawns the session.
  for (const device of new Set(plan.devices ?? [])) {
    args.push('--dev-bind-try', device, device);
  }
  args.push('--proc', '/proc', '--tmpfs', '/tmp');
  for (const path of plan.readOnly) args.push('--ro-bind', path, path);
  if (nativeMaskMounts) {
    for (const parent of parents) {
      args.push('--overlay-src', parent);
      if (parent === scratchParent) args.push('--overlay-src', SCRATCH_MOUNTPOINTS);
      args.push('--tmp-overlay', parent);
    }
  }
  const bridgeSocketDirs = (plan.bridgeSockets ?? []).flatMap(({ path, fallback }) => {
    const directory = dirname(path);
    if (!directory.startsWith('/var/tmp/')) return [];
    // The bridge can start later. Bind the directory now so the socket it
    // creates on the host appears inside the sandbox on the original inode.
    try {
      if (fallback) preparePrivateSocketDirectorySync(path);
      return [directory];
    } catch { return []; } // An unavailable optional socket must not prevent sandbox startup.
  });
  const hostSocketDirs = normalize([...(plan.hostSocketDirs ?? []), ...bridgeSocketDirs]);
  for (const path of hostSocketDirs) args.push('--ro-bind-try', path, path);
  for (const binding of plan.ownerPaths ?? [])
    args.push(binding.writable ? '--bind-try' : '--ro-bind-try', binding.path, binding.path);
  if (plan.userBus) {
    args.push('--bind', plan.userBus, plan.userBus,
      '--setenv', 'XDG_RUNTIME_DIR', plan.userBus,
      '--setenv', 'DBUS_SESSION_BUS_ADDRESS', `unix:path=${plan.userBus}/bus`);
  }
  // Credential masks: applied after the ro-bind they override and before the
  // writable binds a deliberate harness-state bind would win with. A masked
  // DIRECTORY becomes an empty writable tmpfs (tools may write into nothing);
  // a masked FILE becomes /dev/null (readable, empty).
  for (const mask of masks) {
    if (mask.kind === 'dir') args.push('--tmpfs', mask.path);
    else args.push('--ro-bind', '/dev/null', mask.path);
  }
  // Only the empty masks and explicit writable binds should remain writable.
  if (nativeMaskMounts) {
    for (const parent of parents) args.push('--remount-ro', parent);
  }
  // Optional harness roots may be absent.
  for (const path of plan.writable) args.push('--bind-try', path, path);
  if (scratchAlias) args.push('--bind', scratchAlias.source, scratchAlias.path);
  for (const path of plan.sealed ?? []) args.push('--ro-bind', path, path);
  args.push('--chdir', cwd);
  // The sandbox must not outlive the daemon that owns the session.
  args.push('--die-with-parent');
  const unprivilegedUser = () => [
    '--unshare-user', '--uid', String(process.getuid!()), '--gid', String(process.getgid!()), '--cap-drop', 'ALL',
  ];
  if (overlays.length) {
    for (const layer of overlays) for (const dir of [layer.upper, layer.work]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Rebind the already-private /dev with device access in the inner mount
    // namespace; an ordinary bind makes child-process stdio fail with EACCES.
    args.push('--', 'sh', '-c', OVERLAY_BOOTSTRAP, 'beeline-dependency-layers',
      ...overlays.flatMap(layer => [layer.tree, layer.upper, layer.work]), '--',
      bwrapPath, ...unprivilegedUser(), '--bind', '/', '/', '--dev-bind', '/dev', '/dev', '--', command, ...commandArgs);
  } else {
    args.push('--', command, ...commandArgs);
  }
  if (nativeMaskMounts && scratchAlias && scratchParent) {
    // Bubblewrap follows symlink destinations. Stage a directory above the
    // host link in the overlay, then bind the real scratch inode onto it.
    return { command: bwrapPath, args: [
      ...MOUNTPOINT_NAMESPACE,
      '--dir', resolve(SCRATCH_MOUNTPOINTS, relative(scratchParent, scratchAlias.path)),
      '--die-with-parent', '--', bwrapPath, ...args,
    ] };
  }
  if (!parents.length || nativeMaskMounts || skipMountpoints) return { command: bwrapPath, args };
  // Writable grants and private state must bind the host inode, rather than
  // writing into the temporary overlay. /dev is replaced by the inner bwrap,
  // hiding these original-parent aliases before the agent starts.
  // Read-only restores keep the overlay's namespace-only mask mountpoints.
  // Helper socket directories must keep their original inodes for connection.
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    const flag = args[i]!;
    const source = args[i + 1]!;
    if (!['--bind', '--bind-try', '--dev-bind-try'].includes(flag) &&
        !(flag === '--ro-bind-try' && hostSocketDirs.includes(source))) continue;
    const parentIndex = parents.findIndex(parent => source === parent || source.startsWith(`${parent}/`));
    if (parentIndex !== -1) args[i + 1] = `/dev/shm/beeline-masks/${parentIndex}/lower${source.slice(parents[parentIndex]!.length)}`;
    i += 2;
  }
  // The inner root bind makes these temporary overlays read-only before any
  // agent code runs. Lower directories remain live, including native Cursor
  // logins created after startup; mkdir never touches a host credential path.
  // Inherit /proc here. --proc adds read-only submounts which become locked
  // across the inner user namespace; Linux then refuses its fresh PID procfs
  // as more revealing. The inner sandbox still owns --proc and PID isolation.
  return { command: bwrapPath, args: [
    ...OVERLAY_CAPABILITIES, ...MOUNTPOINT_NAMESPACE, ...BOOTSTRAP_COMMAND,
    scratchAlias?.path ?? '', ...parents, '--', ...missingPaths, '--', bwrapPath,
    ...(overlays.length ? [] : unprivilegedUser()),
    ...args,
  ] };
}
