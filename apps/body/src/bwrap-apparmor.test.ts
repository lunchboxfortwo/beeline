import { access, readFile } from 'node:fs/promises';
import { platform, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { ensureConnectAppArmor } from './bwrap-apparmor.js';
import { runOwned, type OwnedResult } from './wait.js';

vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  platform: vi.fn(),
}));
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return {
    ...fs,
    access: vi.fn(),
    mkdtemp: (prefix: string) => fs.mkdtemp(join(tmpdir(), basename(prefix))),
    readFile: vi.fn(),
  };
});
vi.mock('./wait.js', async (original) => ({
  ...(await original<typeof import('./wait.js')>()),
  runOwned: vi.fn(),
}));

const restrictedProfile = '/etc/apparmor.d/bwrap-userns-restrict';
const restriction = '/proc/sys/kernel/apparmor_restrict_unprivileged_userns';
const ready: OwnedResult = { code: 0, signal: null, stdout: '', stderr: '' };
const failure = (stderr: string): OwnedResult => ({ ...ready, code: 1, stderr });
const mountDenied = failure('mount: /dev/shm/beeline-masks/0/lower: permission denied');
const uidMapDenied = failure('bwrap: setting up uid map: Permission denied');
const run = vi.mocked(runOwned);
let release: string, restrictUserns: string;

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.mocked(platform).mockReturnValue('linux');
  release = 'ID=ubuntu\n';
  restrictUserns = '1\n';
  vi.mocked(readFile).mockImplementation(async (path) =>
    path === '/etc/os-release' ? release : path === restriction ? restrictUserns : '');
  vi.mocked(access).mockResolvedValue(undefined);
  run.mockResolvedValue(ready);
});

afterEach(() => vi.restoreAllMocks());

it.each(['darwin', 'win32'] as const)('skips %s', async (host) => {
  vi.mocked(platform).mockReturnValue(host);
  await ensureConnectAppArmor();
  expect(readFile).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
});

it.each(['non-Ubuntu', 'unrestricted Ubuntu'])('skips %s', async (host) => {
  if (host === 'non-Ubuntu') release = 'ID=debian\n';
  else restrictUserns = '0\n';
  await ensureConnectAppArmor();
  expect(run).not.toHaveBeenCalled();
  expect(console.error).not.toHaveBeenCalled();
});

it('uses the nested mask mount and does nothing when it works', async () => {
  await ensureConnectAppArmor();
  expect(run).toHaveBeenCalledTimes(1);
  expect(run).toHaveBeenCalledWith(expect.objectContaining({
    file: '/usr/bin/bwrap',
    args: expect.arrayContaining([
      expect.stringContaining('mount --bind "$1" "$scratch/$i/lower"'),
      expect.stringContaining('/beeline-bwrap-probe-'),
      '/bin/true',
    ]),
  }));
  expect(console.error).not.toHaveBeenCalled();
});

it('does not prompt when bubblewrap is missing or the failure is unrelated', async () => {
  run.mockRejectedValueOnce(Object.assign(new Error('not found'), { code: 'ENOENT' }));
  await ensureConnectAppArmor();
  run.mockResolvedValueOnce(failure('mount: overlay: invalid argument'));
  await ensureConnectAppArmor();
  expect(run.mock.calls.map(([child]) => child.file)).toEqual(['/usr/bin/bwrap', '/usr/bin/bwrap']);
  expect(console.error).not.toHaveBeenCalled();
});

it.each([
  { name: 'bind mount denied with a distro profile', denial: mountDenied, distroProfile: true },
  { name: 'UID map denied without a distro profile', denial: uidMapDenied, distroProfile: false },
])('uses one interactive sudo and rechecks the probe when $name', async ({ denial, distroProfile }) => {
  if (!distroProfile) vi.mocked(access).mockRejectedValueOnce(new Error('no distro profile'));
  run.mockResolvedValueOnce(denial);
  await ensureConnectAppArmor();

  expect(access).toHaveBeenCalledWith(restrictedProfile);
  expect(run.mock.calls.map(([child]) => child.file)).toEqual(['/usr/bin/bwrap', 'sudo', '/usr/bin/bwrap']);
  const sudo = run.mock.calls[1]![0];
  expect(sudo).toMatchObject({ interactive: true, args: ['--', '/bin/sh', '-c', expect.any(String)] });
  const setup = sudo.args[3]!;
  expect(setup).toContain('profile beeline-bwrap /usr/bin/bwrap flags=(unconfined) {\n  userns,');
  expect(setup).toContain('apparmor_parser -r "$staged"');
  if (distroProfile) {
    expect(setup).toContain('ln -sT "$restricted" "$disabled"');
    expect(setup).toContain('apparmor_parser -R "$restricted"');
  } else {
    expect(setup).not.toContain('bwrap-userns-restrict');
  }
  expect(console.error).toHaveBeenNthCalledWith(1, 'Ubuntu blocks the sandbox Beeline uses to keep your logins hidden from agents.');
  expect(console.error).toHaveBeenNthCalledWith(2, 'Beeline sandbox mount check passed.');
});

it.each(['missing sudo', 'declined sudo', 'a failed recheck'])('prints the same setup and returns after %s', async (outcome) => {
  run.mockResolvedValueOnce(mountDenied);
  if (outcome === 'missing sudo') run.mockRejectedValueOnce(new Error('sudo not found'));
  else run.mockResolvedValueOnce(outcome === 'declined sudo' ? failure('sudo: a password is required') : ready);
  run.mockResolvedValueOnce(mountDenied);

  await ensureConnectAppArmor();
  expect(run.mock.calls.map(([child]) => child.file)).toEqual(['/usr/bin/bwrap', 'sudo', '/usr/bin/bwrap']);
  const setup = run.mock.calls[1]![0].args[3];
  expect(console.error).toHaveBeenNthCalledWith(2,
    expect.stringContaining(`/bin/sh <<'BEELINE_APPARMOR_SETUP'\n${setup}\nBEELINE_APPARMOR_SETUP`));
});
