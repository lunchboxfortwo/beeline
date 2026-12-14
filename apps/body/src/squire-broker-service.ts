import { readFile, realpath, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SQUIRE_CONNECT_PACKAGE } from './connector-squire.js';
import { assertLifecycleTestIsolation } from './lifecycle-test-guard.js';
import { ensureSquireHostDir, TRUSTY_SQUIRE_BROKER_UNIT_NAME } from './squire-host.js';
import { runOwned } from './wait.js';

const legacyLaunchdLabel = 'app.usebeeline.trusty-squire-broker';

/** Install the host broker through the same installer that Squire connect uses. */
export async function installSquireBroker(
  manager: 'systemd' | 'launchd',
  options: { env: NodeJS.ProcessEnv; signal?: AbortSignal; run?: typeof runOwned },
): Promise<void> {
  const { signal, run = runOwned } = options;
  assertLifecycleTestIsolation(options.env, Boolean(options.run));
  const home = options.env.HOME?.trim() || homedir();
  const node = await realpath(process.execPath);
  const env = {
    ...options.env,
    HOME: home,
    PATH: [dirname(node), options.env.PATH].filter(Boolean).join(delimiter),
  };
  const command = (file: string, args: string[]) =>
    run({
      step: 'Trusty Squire broker setup',
      file,
      args,
      env,
      cwd: home,
      signal,
      machineRead: true,
    });
  const checked = async (file: string, args: string[]) => {
    const result = await command(file, args);
    if (result.code !== 0)
      throw new Error(result.stderr.trim() || `${file} exited ${result.signal ?? result.code}`);
    return result.stdout.trim();
  };

  // Resolve the package before retiring the old service. Invoke the installer
  // directly because connect also configures an agent and enrolls an account.
  const bin = await realpath(
    await checked('npx', [
      '--yes',
      '--prefer-online',
      `--package=${SQUIRE_CONNECT_PACKAGE}`,
      '--',
      'sh',
      '-c',
      'command -v mcp',
    ]),
  );
  const installer = pathToFileURL(
    await realpath(resolve(dirname(bin), 'install/broker-service.js')),
  ).href;
  const { profileDir } = ensureSquireHostDir(home);
  const registration =
    manager === 'systemd'
      ? resolve(
          options.env.XDG_CONFIG_HOME?.trim() || resolve(home, '.config'),
          'systemd/user',
          TRUSTY_SQUIRE_BROKER_UNIT_NAME,
        )
      : resolve(home, 'Library/LaunchAgents', `${legacyLaunchdLabel}.plist`);
  const previous = await readFile(registration, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  });
  if (manager === 'systemd' && /^ExecStart=.*\/beeline"?\s+--squire-broker\s*$/m.test(previous)) {
    // Squire uses the same unit name and preserves external registrations.
    await checked('systemctl', ['--user', 'disable', '--now', TRUSTY_SQUIRE_BROKER_UNIT_NAME]);
    await rm(registration);
    await checked('systemctl', ['--user', 'daemon-reload']);
  } else if (manager === 'launchd' && previous.includes('<string>--squire-broker</string>')) {
    const target = `gui/${process.getuid!()}/${legacyLaunchdLabel}`;
    await checked('launchctl', ['disable', target]);
    const stopped = await command('launchctl', ['bootout', target]);
    if (
      stopped.code !== 0 &&
      !/No such process|Could not find service|failed:\s*3\b/i.test(stopped.stderr)
    )
      throw new Error(
        stopped.stderr.trim() || `launchctl bootout exited ${stopped.signal ?? stopped.code}`,
      );
    await rm(registration);
  }
  await checked(node, [
    '--input-type=module',
    '--eval',
    'const { installBrokerService } = await import(process.argv[1]); await installBrokerService(process.argv[2]);',
    installer,
    profileDir,
  ]);
}
