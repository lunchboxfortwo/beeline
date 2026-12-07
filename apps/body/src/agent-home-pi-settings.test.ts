import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { prepareRoomAgentCredentials, prepareRoomAgentHome } from './agent-home.js';
import {
  piRetrySettings,
  provisionPiSettings,
  sanitizePiCompactionSettings,
} from './pi-retry-settings.js';
import { testTmpDir } from '../../../packages/test-helpers/helpers/helper.js';

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function newPiRoom() {
  const root = await mkdtemp(`${testTmpDir()}/beeline-pi-settings-`);
  roots.push(root);
  const operatorHome = join(root, 'operator');
  await mkdir(join(operatorHome, '.pi', 'agent'), { recursive: true });
  return { root, home: join(root, 'home'), operatorHome };
}

async function readRoomPiSettings(home: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(home, 'pi', 'settings.json'), 'utf8')) as Record<
    string,
    unknown
  >;
}

const defaultBeelinePiSettings = {
  httpIdleTimeoutMs: 300_000,
  ...piRetrySettings(),
};

it('R1: preserves sanitized operator compaction and modelOverrides while keeping Beeline defaults', async () => {
  const { root, home, operatorHome } = await newPiRoom();
  await writeFile(
    join(operatorHome, '.pi', 'agent', 'settings.json'),
    JSON.stringify({
      httpIdleTimeoutMs: 1234,
      retry: { enabled: false, maxRetries: 99, provider: { maxRetries: 99 } },
      packages: ['operator-pkg'],
      extensions: ['operator-ext.js'],
      defaultProvider: 'operator-provider',
      defaultModel: 'operator-model',
      theme: 'operator-theme',
      apiKey: 'should-not-leak',
      compaction: {
        enabled: true,
        reserveTokens: 4096,
        keepRecentTokens: 6000,
        unknownCompactionField: 'drop-me',
        modelOverrides: {
          'custom/small-36k': {
            enabled: true,
            reserveTokens: 2048,
            keepRecentTokens: 4000,
            apiKey: 'drop-secret',
          },
          'custom/no-compaction': {
            enabled: false,
          },
        },
      },
    }),
  );

  // Pi reads settings.json when it starts, so credentials prep already carries compaction.
  const credEnv = await prepareRoomAgentCredentials({
    root: home,
    operatorHome,
    agentKind: 'pi',
    failClosed: true,
  });
  const expected = {
    ...defaultBeelinePiSettings,
    compaction: {
      enabled: true,
      reserveTokens: 4096,
      keepRecentTokens: 6000,
      modelOverrides: {
        'custom/small-36k': {
          enabled: true,
          reserveTokens: 2048,
          keepRecentTokens: 4000,
        },
        'custom/no-compaction': {
          enabled: false,
        },
      },
    },
  };
  expect(await readRoomPiSettings(home)).toEqual(expected);

  // Full home preparation regenerates the same sanitized settings.
  const env = await prepareRoomAgentHome({
    root: home,
    operatorHome,
    agentKind: 'pi',
    failClosed: true,
  });
  expect(env.PI_CODING_AGENT_DIR).toBe(credEnv.PI_CODING_AGENT_DIR);
  expect(await readRoomPiSettings(home)).toEqual(expected);

  // Verify Pi's real SettingsManager loads the provisioned file cleanly.
  const { SettingsManager } = await import('@earendil-works/pi-coding-agent');
  const manager = SettingsManager.create(root, env.PI_CODING_AGENT_DIR!);
  expect(manager.drainErrors()).toEqual([]);
  expect(manager.getCompactionSettings()).toEqual({
    enabled: true,
    reserveTokens: 4096,
    keepRecentTokens: 6000,
  });
  expect(manager.getRetryEnabled()).toBe(true);
});

it.each([true, false])(
  'keeps missing operator settings.json optional when failClosed is %s',
  async (failClosed) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { home, operatorHome } = await newPiRoom();

    await prepareRoomAgentHome({
      root: home,
      operatorHome,
      agentKind: 'pi',
      failClosed,
    });

    expect(await readRoomPiSettings(home)).toEqual(defaultBeelinePiSettings);
    expect(warn).not.toHaveBeenCalled();
  },
);

it.each([
  { label: 'malformed JSON', content: '{not valid json' },
  { label: 'non-object JSON array', content: '["not", "an", "object"]' },
])(
  'stops strict room provisioning on $label without writing defaults',
  async ({ content }) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { home, operatorHome } = await newPiRoom();
    await writeFile(join(operatorHome, '.pi', 'agent', 'settings.json'), content);

    await expect(
      prepareRoomAgentHome({
        root: home,
        operatorHome,
        agentKind: 'pi',
        failClosed: true,
      }),
    ).rejects.toThrow(/operator Pi settings\.json/i);

    await expect(readFile(join(home, 'pi', 'settings.json'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(warn).not.toHaveBeenCalled();
  },
);

it.each([
  { label: 'malformed JSON', content: '{not valid json' },
  { label: 'non-object JSON array', content: '["not", "an", "object"]' },
])(
  'warns and writes Beeline defaults in permissive room provisioning on $label',
  async ({ content }) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { home, operatorHome } = await newPiRoom();
    await writeFile(join(operatorHome, '.pi', 'agent', 'settings.json'), content);

    await prepareRoomAgentHome({
      root: home,
      operatorHome,
      agentKind: 'pi',
      failClosed: false,
    });

    expect(await readRoomPiSettings(home)).toEqual(defaultBeelinePiSettings);
    expect(warn).toHaveBeenCalledTimes(1);
  },
);

it('strips prototype-pollution keys and invalid compaction fields while keeping valid overrides', async () => {
  const { home, operatorHome } = await newPiRoom();
  const maliciousPayload = `{
    "compaction": {
      "enabled": "yes",
      "reserveTokens": 0,
      "keepRecentTokens": -100,
      "extra": "drop",
      "modelOverrides": {
        "__proto__": { "reserveTokens": 1000 },
        "constructor": { "reserveTokens": 1000 },
        "prototype": { "reserveTokens": 1000 },
        "": { "reserveTokens": 1000 },
        "   ": { "reserveTokens": 1000 },
        "provider/all-invalid": { "enabled": 1, "reserveTokens": 1.5, "keepRecentTokens": "4096" },
        "provider/partial-valid": { "reserveTokens": 3072, "keepRecentTokens": 0, "secret": "nope" }
      }
    }
  }`;
  await writeFile(join(operatorHome, '.pi', 'agent', 'settings.json'), maliciousPayload);

  await prepareRoomAgentHome({
    root: home,
    operatorHome,
    agentKind: 'pi',
    failClosed: true,
  });

  const written = await readRoomPiSettings(home);
  expect(written).toEqual({
    ...defaultBeelinePiSettings,
    compaction: {
      modelOverrides: {
        'provider/partial-valid': {
          reserveTokens: 3072,
        },
      },
    },
  });
  const overrides = (written.compaction as { modelOverrides: Record<string, unknown> })
    .modelOverrides;
  expect(Object.hasOwn(overrides, '__proto__')).toBe(false);
  expect(Object.hasOwn(overrides, 'constructor')).toBe(false);
  expect(Object.hasOwn(overrides, 'prototype')).toBe(false);
  expect(({} as Record<string, unknown>).reserveTokens).toBeUndefined();
});

it('omits compaction completely when no valid compaction fields remain', async () => {
  const { home, operatorHome } = await newPiRoom();
  await writeFile(
    join(operatorHome, '.pi', 'agent', 'settings.json'),
    `{
      "compaction": {
        "reserveTokens": -1,
        "keepRecentTokens": 0,
        "modelOverrides": {
          "__proto__": { "reserveTokens": 1024 },
          "provider/empty": {},
          "provider/bad": { "reserveTokens": "2048", "keepRecentTokens": 1.25 }
        }
      }
    }`,
  );

  await prepareRoomAgentHome({
    root: home,
    operatorHome,
    agentKind: 'pi',
    failClosed: true,
  });

  expect(await readRoomPiSettings(home)).toEqual(defaultBeelinePiSettings);
  expect('compaction' in (await readRoomPiSettings(home))).toBe(false);
});

it('rejects non-finite, unsafe-integer, and prototype-inherited values in sanitizePiCompactionSettings', () => {
  expect(
    sanitizePiCompactionSettings({
      reserveTokens: Number.NaN,
      keepRecentTokens: Number.POSITIVE_INFINITY,
      modelOverrides: {
        a: { reserveTokens: Number.MAX_SAFE_INTEGER + 1, keepRecentTokens: Number.NEGATIVE_INFINITY },
      },
    }),
  ).toBeUndefined();

  const inherited = Object.create({
    enabled: true,
    reserveTokens: 4096,
    modelOverrides: { 'custom/a': { reserveTokens: 2048 } },
  }) as unknown;
  expect(sanitizePiCompactionSettings(inherited)).toBeUndefined();
});

it('cleans up stale compaction settings when re-provisioned after operator removes or deletes them', async () => {
  const { home, operatorHome } = await newPiRoom();
  const operatorSettings = join(operatorHome, '.pi', 'agent', 'settings.json');

  await writeFile(
    operatorSettings,
    JSON.stringify({
      compaction: {
        modelOverrides: {
          'custom/small-36k': { reserveTokens: 2048, keepRecentTokens: 4000 },
        },
      },
    }),
  );
  await prepareRoomAgentHome({ root: home, operatorHome, agentKind: 'pi', failClosed: true });
  expect((await readRoomPiSettings(home)).compaction).toEqual({
    modelOverrides: {
      'custom/small-36k': { reserveTokens: 2048, keepRecentTokens: 4000 },
    },
  });

  // Operator removes compaction from settings.json.
  await writeFile(operatorSettings, JSON.stringify({ theme: 'light' }));
  await prepareRoomAgentHome({ root: home, operatorHome, agentKind: 'pi', failClosed: true });
  expect(await readRoomPiSettings(home)).toEqual(defaultBeelinePiSettings);

  // Operator re-adds compaction, then deletes settings.json completely.
  await writeFile(operatorSettings, JSON.stringify({ compaction: { reserveTokens: 4096 } }));
  await prepareRoomAgentHome({ root: home, operatorHome, agentKind: 'pi', failClosed: true });
  expect((await readRoomPiSettings(home)).compaction).toEqual({ reserveTokens: 4096 });

  await rm(operatorSettings);
  await prepareRoomAgentHome({ root: home, operatorHome, agentKind: 'pi', failClosed: true });
  expect(await readRoomPiSettings(home)).toEqual(defaultBeelinePiSettings);
});

it('respects failClosed when writing isolated pi/settings.json fails', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const { root, home, operatorHome } = await newPiRoom();
  const outside = join(root, 'outside');
  await mkdir(outside, { recursive: true });
  await mkdir(home, { recursive: true });
  await symlink(outside, join(home, 'pi'));

  await expect(provisionPiSettings(home, operatorHome, true)).rejects.toThrow(
    /not a real directory/,
  );
  await expect(provisionPiSettings(home, operatorHome, false)).resolves.toBeUndefined();
  expect(warn).toHaveBeenCalled();
});
