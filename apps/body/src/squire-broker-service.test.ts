import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installSquireBroker } from './squire-broker-service.js';
import { squireHostPaths, TRUSTY_SQUIRE_BROKER_UNIT_NAME } from './squire-host.js';
import { runOwned } from './wait.js';

const unit = TRUSTY_SQUIRE_BROKER_UNIT_NAME;
const label = 'app.usebeeline.trusty-squire-broker';
const target = `gui/${process.getuid?.()}/${label}`;

describe.skipIf(process.platform === 'win32')('Squire broker installation', () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  let bin: string;
  let installModule: string;
  let run: ReturnType<typeof vi.fn<typeof runOwned>>;

  beforeEach(async () => {
    home = await realpath(await mkdtemp(join(tmpdir(), 'squire-service-')));
    env = {
      HOME: home,
      XDG_CONFIG_HOME: join(home, 'config'),
      XDG_STATE_HOME: join(home, 'state'),
    };
    bin = join(home, '_npx/pkg/node_modules/@trusty-squire/mcp/dist/bin.js');
    installModule = join(dirname(bin), 'install/broker-service.js');
    await mkdir(dirname(installModule), { recursive: true });
    await writeFile(bin, '');
    await writeFile(installModule, '');
    run = vi.fn<typeof runOwned>(async ({ file }) => ({
      code: 0,
      signal: null,
      stdout: file === 'npx' ? `${bin}\n` : '',
      stderr: '',
    }));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  const unitPath = (env: NodeJS.ProcessEnv) => join(env.XDG_CONFIG_HOME!, 'systemd/user', unit);
  const plistPath = (home: string) => join(home, 'Library/LaunchAgents', `${label}.plist`);
  const commands = () => run.mock.calls.map(([{ file, args }]) => [file, ...args]);

  it('runs the latest package installer for the host profile without configuring an agent', async () => {
    await writeFile(join(dirname(bin), 'package.json'), '{"type":"module"}');
    await writeFile(
      installModule,
      `
      import { writeFile } from 'node:fs/promises';
      export function installBrokerService(profile) {
        return writeFile(process.env.HOME + '/installed-profile', profile);
      }
    `,
    );
    const lookup = run.getMockImplementation()!;
    run.mockImplementation((input) => (input.file === 'npx' ? lookup(input) : runOwned(input)));

    await installSquireBroker('systemd', { env, run });

    expect(commands()[0]).toEqual([
      'npx',
      '--yes',
      '--prefer-online',
      '--package=@trusty-squire/mcp@latest',
      '--',
      'sh',
      '-c',
      'command -v mcp',
    ]);
    expect(commands()[1]).toContain(pathToFileURL(installModule).href);
    expect(await readFile(join(home, 'installed-profile'), 'utf8')).toBe(
      squireHostPaths(home).profileDir,
    );
  });

  it.each([
    {
      manager: 'systemd' as const,
      registration: () => unitPath(env),
      legacy: '[Service]\nExecStart=%h/.local/bin/beeline --squire-broker\n',
      replacement: '[Service]\nExecStart=/usr/bin/node /squire/dist/bin.js broker\n',
      retirement: [
        ['systemctl', '--user', 'disable', '--now', unit],
        ['systemctl', '--user', 'daemon-reload'],
      ],
    },
    {
      manager: 'launchd' as const,
      registration: () => plistPath(home),
      legacy:
        '<array><string>/home/example/.local/bin/beeline</string><string>--squire-broker</string></array>',
      replacement: '',
      retirement: [
        ['launchctl', 'disable', target],
        ['launchctl', 'bootout', target],
      ],
    },
  ])(
    'retires the old $manager registration before invoking Squire',
    async ({ manager, registration, legacy, replacement, retirement }) => {
      const path = registration();
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, legacy);
      const runCommand = run.getMockImplementation()!;
      run.mockImplementation(async (input) => {
        if (input.args.includes(pathToFileURL(installModule).href)) {
          await expect(readFile(path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
          if (replacement) await writeFile(path, replacement);
        }
        return runCommand(input);
      });
      await installSquireBroker(manager, { env, run });
      expect(commands().slice(1, -1)).toEqual(retirement);

      run.mockClear().mockImplementation(runCommand);
      await installSquireBroker(manager, { env, run });
      expect(commands()).toHaveLength(2);
      if (replacement) expect(await readFile(path, 'utf8')).toBe(replacement);
    },
  );

  it('preserves the running service if npm cannot retrieve the installer', async () => {
    const path = unitPath(env);
    const legacy = '[Service]\nExecStart=%h/.local/bin/beeline --squire-broker\n';
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, legacy);
    run.mockResolvedValueOnce({
      code: 1,
      signal: null,
      stdout: '',
      stderr: 'registry unavailable',
    });

    await expect(installSquireBroker('systemd', { env, run })).rejects.toThrow(
      'registry unavailable',
    );
    expect(run).toHaveBeenCalledOnce();
    expect(await readFile(path, 'utf8')).toBe(legacy);
  });
});
