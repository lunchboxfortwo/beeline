import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { platform } from 'node:os';
import { buildBwrapArgv } from './bwrap-sandbox.js';
import { runOwned } from './wait.js';

const bwrapPath = '/usr/bin/bwrap';
const restrictedProfile = '/etc/apparmor.d/bwrap-userns-restrict';

export async function appArmorRestrictsUserNamespaces(): Promise<boolean> {
  const value = await readFile('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8')
    .catch(() => '');
  return value.trim() === '1';
}

export async function isUbuntu(): Promise<boolean> {
  if (platform() !== 'linux') return false;
  const release = await readFile('/etc/os-release', 'utf8').catch(() => '');
  return /^ID=(?:ubuntu|"ubuntu"|'ubuntu')$/m.test(release);
}

export function isSandboxPermissionDenial(output: string): boolean {
  const permissionDenied = /^(?:bwrap:[^\n]*\b(?:mount|overlay|namespace|[ug]id map)\b|mount:)[^\n]*(?:permission denied|operation not permitted)/im;
  const namespaceDenied = /^bwrap: No permissions to create (?:a )?new namespace/im;
  return permissionDenied.test(output) || namespaceDenied.test(output);
}

async function probeBubblewrap() {
  // /tmp is private inside the inner sandbox. Use an empty parent in /var/tmp
  // to exercise the same nested bind and overlay as an absent login mask.
  const parent = await mkdtemp('/var/tmp/beeline-bwrap-probe-').catch(() => undefined);
  if (!parent) return;
  try {
    const { command, args } = buildBwrapArgv({
      bwrapPath,
      plan: { readOnly: [], writable: [], masks: [{ path: `${parent}/mask`, kind: 'dir', create: true }] },
      cwd: '/',
      command: '/bin/true',
    });
    return await runOwned({
      file: command,
      args,
      step: 'Checking Beeline sandbox mounts',
      machineRead: true,
      maxBuffer: 16_384,
    });
  } catch {
    return;
  } finally {
    await rm(parent, { recursive: true, force: true }).catch(() => {});
  }
}

const installProfile = `set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
profile=/etc/apparmor.d/beeline-bwrap
staged=$(mktemp /etc/apparmor.d/.beeline-bwrap.XXXXXX)
trap 'rm -f -- "$staged"' EXIT
cat > "$staged" <<'BEELINE_PROFILE'
abi <abi/4.0>,
include <tunables/global>
profile beeline-bwrap ${bwrapPath} flags=(unconfined) {
  userns,
}
BEELINE_PROFILE
chmod 0644 "$staged"
apparmor_parser -r "$staged"
mv -fT -- "$staged" "$profile"`;

// Ubuntu can ship another profile for this executable. Keep its file intact
// and mark it disabled so AppArmor does not load it again on reboot.
const disableRestrictedProfile = `
restricted=${restrictedProfile}
disabled=/etc/apparmor.d/disable/bwrap-userns-restrict
mkdir -p /etc/apparmor.d/disable
if [ ! -e "$disabled" ] && [ ! -L "$disabled" ]; then
  ln -sT "$restricted" "$disabled"
fi
apparmor_parser -R "$restricted"`;

export async function ensureConnectAppArmor(): Promise<void> {
  if (!(await isUbuntu()) || !(await appArmorRestrictsUserNamespaces())) return;
  const probe = await probeBubblewrap();
  if (!probe || probe.code === 0 || !isSandboxPermissionDenial(probe.stderr)) return;

  console.error('Ubuntu blocks the sandbox Beeline uses to keep your logins hidden from agents.');
  const distroSetup = await access(restrictedProfile).then(() => disableRestrictedProfile, () => '');
  const setup = installProfile + distroSetup;
  await runOwned({
    step: 'Setting up the Beeline AppArmor profile',
    file: 'sudo',
    args: ['--', '/bin/sh', '-c', setup],
    interactive: true,
  }).catch(() => undefined);

  if ((await probeBubblewrap())?.code === 0) {
    console.error('Beeline sandbox mount check passed.');
    return;
  }
  console.error(
    'To finish sandbox setup, run these commands as root. Connect will continue.\n' +
    `/bin/sh <<'BEELINE_APPARMOR_SETUP'\n${setup}\nBEELINE_APPARMOR_SETUP`,
  );
}
