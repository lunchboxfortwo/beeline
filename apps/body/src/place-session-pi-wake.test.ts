import type { AgentCommand } from '@beeline/api-contract/daemon';
import { EventEmitter } from 'node:events';
import { link, lstat, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { AcpClient } from './acp.js';
import { fixture } from './place-session.test-support.js';
import { runOwnedFile } from './wait.js';

vi.mock('./atomic-private-file.js', async (original) => {
  const actual = await original<typeof import('./atomic-private-file.js')>();
  return {
    ...actual,
    writePrivateFileAtomically: vi.fn(async (path: string, contents: string) => {
      if (!path.endsWith('/session-context.json'))
        await actual.writePrivateFileAtomically(path, contents);
    }),
  };
});
vi.mock('./agent-home.js', async (original) => ({
  ...(await original<typeof import('./agent-home.js')>()),
  prepareRoomAgentHome: vi.fn(() => new Promise(() => {})),
}));
vi.mock('./squire-mcp-client.js', async (original) => ({
  ...(await original<typeof import('./squire-mcp-client.js')>()),
  sharedSquireMcpClient: vi.fn(),
}));

function makePiClients() {
  const clients: Array<{
    id: number;
    isAlive: boolean;
    startProcess: ReturnType<typeof vi.fn>;
    stopProcess: ReturnType<typeof vi.fn>;
    sessionNew: ReturnType<typeof vi.fn>;
    sessionLoad: ReturnType<typeof vi.fn>;
    sessionPrompt: ReturnType<typeof vi.fn>;
  }> = [];
  const spawn = vi.fn(() => {
    const id = clients.length + 1;
    const client = Object.assign(new EventEmitter(), {
      id,
      isAlive: true,
      agentLabel: 'pi-acp',
      startProcess: vi.fn(async () => {}),
      stopProcess: vi.fn(async () => {
        client.isAlive = false;
      }),
      sessionNew: vi.fn(async () => ({
        sessionId: 'pi-warm-session',
        raw: {
          configOptions: [
            {
              id: 'model',
              category: 'model',
              currentValue: 'grunt/grunt',
              options: [{ value: 'grunt/grunt' }],
            },
          ],
        },
      })),
      sessionLoad: vi.fn(async ({ sessionId }: { sessionId: string }) => ({
        sessionId,
        raw: {
          configOptions: [
            {
              id: 'model',
              category: 'model',
              currentValue: 'grunt/grunt',
              options: [{ value: 'grunt/grunt' }],
            },
          ],
        },
      })),
      sessionPrompt: vi.fn(async () => ({
        agentText: `Answer from client ${id}`,
        stopReason: 'end_turn',
        updates: [],
        toolCalls: [],
      })),
      supportsStructuredSystemPrompt: false,
      promptDelivery: () => undefined,
      canLoadSession: () => true,
      canPromptWithImages: () => false,
    });
    clients.push(client);
    return client as unknown as AcpClient;
  });
  return { clients, spawn };
}

it('stale-pi-room-wake: refreshes Pi models.json and grunt-session.js on wake and recycles idle pi-acp only when provisioned bytes change', async () => {
  const f = await fixture();
  const operatorPi = join(f.config.operatorHome!, '.pi', 'agent');
  const operatorExtensions = join(operatorPi, 'extensions');
  await mkdir(operatorExtensions, { recursive: true });

  const modelsV1 = {
    providers: {
      grunt: {
        baseUrl: 'http://127.0.0.1:4141/v1',
        api: 'openai-completions',
        apiKey: 'local',
        models: [{ id: 'grunt', name: 'Grunt', contextWindow: 128000 }],
      },
    },
  };
  const modelsV2 = {
    providers: {
      grunt: {
        baseUrl: 'http://127.0.0.1:4141/v1',
        api: 'openai-completions',
        apiKey: 'local',
        models: [{ id: 'grunt', name: 'Grunt', contextWindow: 36864 }],
      },
    },
  };
  const extV1 = '// Managed by Grunt: v1\nexport default function () {}\n';
  const extV2 = '// Managed by Grunt: v2\nexport default function () {}\n';

  await writeFile(join(operatorPi, 'models.json'), JSON.stringify(modelsV1, null, 2));
  await writeFile(join(operatorExtensions, 'grunt-session.js'), extV1);

  f.config.agentKind = 'pi';
  f.config.agentBinary = 'pi-acp';
  f.config.modelSelection = { model: 'grunt/grunt' };
  const { clients, spawn } = makePiClients();
  f.spawn.mockImplementation(spawn);

  const turn = (id: string): AgentCommand => ({
    ...f.item,
    id,
    turnRequestId: id,
    source: { ...f.item.source, id, body: `Turn ${id}` },
  });

  try {
    // Turn 1: cold start provisions v1 models, v1 grunt-session.js, and Grunt settings.json.
    await f.session.start(turn('one'));
    const piHome = join(f.config.agentHomeRoot!, 'pi');
    expect(JSON.parse(await readFile(join(piHome, 'settings.json'), 'utf8'))).toEqual({
      httpIdleTimeoutMs: 300_000,
      retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
      compaction: {
        modelOverrides: {
          'grunt/grunt': { reserveTokens: 6144, keepRecentTokens: 12000 },
        },
      },
    });
    expect(await readFile(join(piHome, 'extensions', 'grunt-session.js'), 'utf8')).toBe(extV1);
    expect(JSON.parse(await readFile(join(piHome, 'models.json'), 'utf8')).providers.grunt.models[0].contextWindow).toBe(128000);

    const first = await f.session.deliver(turn('one'));
    expect(first.text).toBe('Answer from client 1');
    expect(clients).toHaveLength(1);
    expect(clients[0]!.sessionNew).toHaveBeenCalledTimes(1);
    expect(clients[0]!.sessionLoad).not.toHaveBeenCalled();

    // Turn 2: nothing changed on disk -> warm pi-acp stays alive without restarting.
    await f.session.start(turn('two'));
    const second = await f.session.deliver(turn('two'));
    expect(second.text).toBe('Answer from client 1');
    expect(clients).toHaveLength(1);
    expect(clients[0]!.stopProcess).not.toHaveBeenCalled();

    // Update operatorHome extension and models.json, then deliver directly on the warm PlaceSession.
    await writeFile(join(operatorExtensions, 'grunt-session.js'), extV2);
    await writeFile(join(operatorPi, 'models.json'), JSON.stringify(modelsV2, null, 2));

    const third = await f.session.deliver(turn('three'));
    expect(third.text).toBe('Answer from client 2');
    expect(clients).toHaveLength(2);
    expect(clients[0]!.stopProcess).toHaveBeenCalledTimes(1);
    expect(clients[1]!.sessionNew).not.toHaveBeenCalled();
    expect(clients[1]!.sessionLoad).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'pi-warm-session' }),
    );
    expect(clients[1]!.sessionPrompt).toHaveBeenCalledWith(
      'pi-warm-session',
      expect.stringContaining('Turn three'),
      expect.any(Function),
      undefined,
      undefined,
    );
    expect(await readFile(join(piHome, 'extensions', 'grunt-session.js'), 'utf8')).toBe(extV2);
    expect(JSON.parse(await readFile(join(piHome, 'models.json'), 'utf8')).providers.grunt.models[0].contextWindow).toBe(36864);

    // Turn 4 via start() + deliver() after another extension change recycles exactly once.
    const extV3 = '// Managed by Grunt: v3\nexport default function () {}\n';
    await writeFile(join(operatorExtensions, 'grunt-session.js'), extV3);
    await f.session.start(turn('four'));
    const fourth = await f.session.deliver(turn('four'));
    expect(fourth.text).toBe('Answer from client 3');
    expect(clients).toHaveLength(3);
    expect(clients[1]!.stopProcess).toHaveBeenCalledTimes(1);
    expect(clients[2]!.sessionLoad).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'pi-warm-session' }),
    );
    expect(await readFile(join(piHome, 'extensions', 'grunt-session.js'), 'utf8')).toBe(extV3);
  } finally {
    await f.session.dispose();
  }
});

it('keeps maxRetries: 2 for non-Grunt Pi models on cold start and warm wake', async () => {
  const f = await fixture();
  f.config.agentKind = 'pi';
  f.config.agentBinary = 'pi-acp';
  f.config.modelSelection = { model: 'openrouter/deepseek/deepseek-v4' };
  const { clients, spawn } = makePiClients();
  f.spawn.mockImplementation(spawn);

  try {
    await f.session.start(f.item);
    const piHome = join(f.config.agentHomeRoot!, 'pi');
    expect(JSON.parse(await readFile(join(piHome, 'settings.json'), 'utf8'))).toEqual({
      httpIdleTimeoutMs: 300_000,
      retry: { enabled: true, maxRetries: 2, provider: { maxRetries: 2 } },
      compaction: {
        modelOverrides: {
          'grunt/grunt': { reserveTokens: 6144, keepRecentTokens: 12000 },
        },
      },
    });
    await f.session.deliver(f.item);
    await f.session.deliver({ ...f.item, id: 'two', turnRequestId: 'two' });
    expect(clients).toHaveLength(1);
  } finally {
    await f.session.dispose();
  }
});

it('preserves cached OpenRouter provider pin, limits, and input modalities across warm Pi wakes', async () => {
  const f = await fixture();
  const cacheDir = join(f.config.workspaceRoot!, 'openrouter-routing');
  const operatorExtensions = join(f.config.operatorHome!, '.pi', 'agent', 'extensions');
  await mkdir(cacheDir, { recursive: true });
  await mkdir(operatorExtensions, { recursive: true });

  const cachedPin = {
    policy: 'cache-sticky-v1',
    model: 'deepseek/deepseek-v4',
    fetchedAt: Date.now(),
    providers: ['deepinfra', 'novita'],
    bar: 98,
    input: ['text', 'image'],
    limits: { contextWindow: 131072, maxTokens: 32768 },
  };
  await writeFile(join(cacheDir, 'deepseek_deepseek-v4.json'), JSON.stringify(cachedPin, null, 2));
  await writeFile(join(operatorExtensions, 'user-helper.js'), 'export default function () {}\n');

  f.config.agentKind = 'pi';
  f.config.agentBinary = 'pi-acp';
  f.config.modelSelection = { model: 'openrouter/deepseek/deepseek-v4' };
  f.config.openRouterRoutingCacheDir = cacheDir;
  const { clients, spawn } = makePiClients();
  f.spawn.mockImplementation(spawn);

  const expectedOverride = {
    compat: {
      openRouterRouting: {
        only: ['deepinfra', 'novita'],
        allow_fallbacks: true,
        require_parameters: false,
      },
    },
    input: ['text', 'image'],
    contextWindow: 131072,
    maxTokens: 32768,
  };

  try {
    const piHome = join(f.config.agentHomeRoot!, 'pi');
    await f.session.start(f.item);
    const modelsAfterStart = JSON.parse(await readFile(join(piHome, 'models.json'), 'utf8'));
    expect(modelsAfterStart.providers.openrouter.modelOverrides['deepseek/deepseek-v4']).toEqual(
      expectedOverride,
    );

    await f.session.deliver(f.item);
    // Warm wake with no changes keeps the OpenRouter pin intact and does not restart pi-acp.
    await f.session.start({ ...f.item, id: 'two', turnRequestId: 'two' });
    await f.session.deliver({ ...f.item, id: 'two', turnRequestId: 'two' });
    expect(clients).toHaveLength(1);
    const modelsAfterWarmWake = JSON.parse(await readFile(join(piHome, 'models.json'), 'utf8'));
    expect(modelsAfterWarmWake.providers.openrouter.modelOverrides['deepseek/deepseek-v4']).toEqual(
      expectedOverride,
    );

    // Updating a user extension recycles pi-acp and still preserves the OpenRouter routing pin.
    await writeFile(
      join(operatorExtensions, 'user-helper.js'),
      '// v2\nexport default function () {}\n',
    );
    await f.session.deliver({ ...f.item, id: 'three', turnRequestId: 'three' });
    expect(clients).toHaveLength(2);
    expect(clients[1]!.sessionLoad).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'pi-warm-session' }),
    );
    const modelsAfterRecycle = JSON.parse(await readFile(join(piHome, 'models.json'), 'utf8'));
    expect(modelsAfterRecycle.providers.openrouter.modelOverrides['deepseek/deepseek-v4']).toEqual(
      expectedOverride,
    );
  } finally {
    await f.session.dispose();
  }
});

it.each([
  { mode: 'keyed', env: { OPENROUTER_API_KEY: 'sk-or-test' } },
  { mode: 'keyless', env: {} },
])(
  'never blocks $mode OpenRouter startup or warm delivery on a stalled lookup when the cache is cold or stale',
  async ({ env }) => {
    const f = await fixture();
    const cacheDir = join(f.config.workspaceRoot!, 'openrouter-routing');
    await mkdir(cacheDir, { recursive: true });
    f.config.agentKind = 'pi';
    f.config.agentBinary = 'pi-acp';
    f.config.agentEnv = env;
    f.config.modelSelection = { model: 'openrouter/deepseek/deepseek-v4' };
    f.config.openRouterRoutingCacheDir = cacheDir;
    const { clients, spawn } = makePiClients();
    f.spawn.mockImplementation(spawn);

    const stalledFetch = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal('fetch', stalledFetch);
    try {
      // Cold cache: startup and warm delivery complete without calling fetch.
      await f.session.start(f.item);
      expect((await f.session.deliver(f.item)).text).toBe('Answer from client 1');
      await f.session.deliver({ ...f.item, id: 'two', turnRequestId: 'two' });
      expect(stalledFetch).not.toHaveBeenCalled();
      expect(clients).toHaveLength(1);

      // Existing generated pin in models.json (e.g. from optional setup without cache) is preserved.
      const piHome = join(f.config.agentHomeRoot!, 'pi');
      const existingPin = {
        compat: {
          openRouterRouting: {
            only: ['deepinfra'],
            order: ['deepinfra'],
            allow_fallbacks: false,
            require_parameters: false,
          },
        },
        input: ['text', 'image'],
        contextWindow: 65536,
        maxTokens: 16384,
      };
      await writeFile(
        join(piHome, 'models.json'),
        JSON.stringify(
          { providers: { openrouter: { modelOverrides: { 'deepseek/deepseek-v4': existingPin } } } },
          null,
          2,
        ),
      );
      await f.session.deliver({ ...f.item, id: 'three', turnRequestId: 'three' });
      expect(stalledFetch).not.toHaveBeenCalled();
      const preserved = JSON.parse(await readFile(join(piHome, 'models.json'), 'utf8'));
      expect(preserved.providers.openrouter.modelOverrides['deepseek/deepseek-v4']).toEqual(
        existingPin,
      );

      // Stale (>24h expired) cache on disk is also read locally without calling fetch.
      await writeFile(
        join(cacheDir, 'deepseek_deepseek-v4.json'),
        JSON.stringify({
          policy: 'cache-sticky-v1',
          model: 'deepseek/deepseek-v4',
          fetchedAt: Date.now() - 48 * 60 * 60 * 1000,
          providers: ['novita', 'deepinfra'],
          bar: 98,
          input: ['text', 'image'],
          limits: { contextWindow: 131072, maxTokens: 32768 },
        }),
      );
      await f.session.deliver({ ...f.item, id: 'four', turnRequestId: 'four' });
      expect(stalledFetch).not.toHaveBeenCalled();
      const fromStaleCache = JSON.parse(await readFile(join(piHome, 'models.json'), 'utf8'));
      expect(fromStaleCache.providers.openrouter.modelOverrides['deepseek/deepseek-v4']).toEqual({
        compat: {
          openRouterRouting: {
            only: ['novita', 'deepinfra'],
            allow_fallbacks: true,
            require_parameters: false,
          },
        },
        input: ['text', 'image'],
        contextWindow: 131072,
        maxTokens: 32768,
      });
    } finally {
      vi.unstubAllGlobals();
      await f.session.dispose();
    }
  },
);

it('rejects symlink, hard-link, and FIFO room models.json entries when preserving an OpenRouter pin', async () => {
  const f = await fixture();
  const cacheDir = join(f.config.workspaceRoot!, 'openrouter-routing');
  await mkdir(cacheDir, { recursive: true });
  f.config.agentKind = 'pi';
  f.config.agentBinary = 'pi-acp';
  f.config.modelSelection = { model: 'openrouter/deepseek/deepseek-v4' };
  f.config.openRouterRoutingCacheDir = cacheDir;
  const { spawn } = makePiClients();
  f.spawn.mockImplementation(spawn);

  const outsidePath = join(f.config.workspaceRoot!, 'outside-models.json');
  const outsideContents = JSON.stringify({
    providers: {
      openrouter: {
        modelOverrides: {
          'deepseek/deepseek-v4': {
            compat: { openRouterRouting: { only: ['rogue'], allow_fallbacks: false, require_parameters: false } },
            input: ['text'],
            contextWindow: 12345,
            maxTokens: 1234,
          },
        },
      },
    },
  });
  await writeFile(outsidePath, outsideContents);

  const stalledFetch = vi.fn(() => new Promise<Response>(() => {}));
  vi.stubGlobal('fetch', stalledFetch);
  try {
    await f.session.start(f.item);
    await f.session.deliver(f.item);
    const modelsPath = join(f.config.agentHomeRoot!, 'pi', 'models.json');

    // 1. Symlink pointing outside the room must not be followed or preserved.
    await rm(modelsPath, { force: true });
    await symlink(outsidePath, modelsPath);
    await f.session.deliver({ ...f.item, id: 'sym', turnRequestId: 'sym' });
    const afterSymlink = JSON.parse(await readFile(modelsPath, 'utf8'));
    expect(afterSymlink.providers?.openrouter).toBeUndefined();
    expect((await lstat(modelsPath)).isSymbolicLink()).toBe(false);
    expect(await readFile(outsidePath, 'utf8')).toBe(outsideContents);

    // 2. Hard link must be rejected and replaced without mutating the linked source.
    await rm(modelsPath, { force: true });
    await link(outsidePath, modelsPath);
    await f.session.deliver({ ...f.item, id: 'hard', turnRequestId: 'hard' });
    const afterHardlink = JSON.parse(await readFile(modelsPath, 'utf8'));
    expect(afterHardlink.providers?.openrouter).toBeUndefined();
    expect((await lstat(modelsPath)).nlink).toBe(1);
    expect(await readFile(outsidePath, 'utf8')).toBe(outsideContents);

    // 3. FIFO / named pipe must not stall the prompt path and must be replaced.
    if (process.platform !== 'win32') {
      await rm(modelsPath, { force: true });
      await runOwnedFile('mkfifo', [modelsPath]);
      await f.session.deliver({ ...f.item, id: 'fifo', turnRequestId: 'fifo' });
      const stats = await lstat(modelsPath);
      expect(stats.isFile()).toBe(true);
      expect(stats.isFIFO()).toBe(false);
    }

    expect(stalledFetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    await f.session.dispose();
  }
});
