import { chmod, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  catalogRefresher,
  currentHarnessProgram,
  followHarnessProgram,
  readProgramVersion,
  syncAgentModelCatalog,
  watchHarnessProgram,
} from './model-catalog-sync.js';
import type { AgentModelConfigOption } from './model-types.js';

const catalog: AgentModelConfigOption[] = [
  {
    id: 'model',
    category: 'model',
    currentValue: 'gpt-6.2-sol',
    options: [{ id: 'gpt-6.2-sol' }, { id: 'gpt-6.2-astra' }],
  },
  {
    id: 'reasoning_effort',
    category: 'reasoning_effort',
    currentValue: 'low',
    options: [{ id: 'low' }, { id: 'medium' }],
  },
];

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function sync(
  configuration: { model?: string | null; effort?: string | null },
  runtimeSelection?: { model?: string; effort?: string },
) {
  const runtimeDir = await mkdtemp(join(tmpdir(), 'model-catalog-sync-'));
  dirs.push(runtimeDir);
  const posted: Array<Record<string, unknown>> = [];
  const probed: Array<{ model?: string; effort?: string } | undefined> = [];
  const api = {
    execute: async (name: string, input: Record<string, unknown>) => {
      if (name === 'getAgentConfiguration') return configuration;
      posted.push(input);
      return {};
    },
  };
  const result = await syncAgentModelCatalog({
    api: api as never,
    agent: { kind: 'codex', command: 'codex-acp', args: [] },
    agentEnv: {},
    agentId: 'agent',
    workspaceId: 'workspace',
    runtimeDir,
    ...(runtimeSelection ? { runtimeSelection } : {}),
    fetchCatalog: async (_agent, _env, selection) => {
      probed.push(selection);
      return { catalog };
    },
    log: () => {},
  });
  return { result, posted, probed };
}

it('keeps the runtime effort when the owner chose only a model', async () => {
  const { result, posted, probed } = await sync(
    { model: 'gpt-6.2-astra', effort: null },
    { model: 'gpt-6-astra', effort: 'medium' },
  );
  expect(result).toBe('posted');
  expect(probed).toEqual([{ model: 'gpt-6.2-astra', effort: 'medium' }]);
  expect(posted[0]?.selection).toEqual({ model: 'gpt-6.2-astra', effort: 'medium' });
  const options = posted[0]?.options as AgentModelConfigOption[];
  expect(options.map((axis) => axis.currentValue)).toEqual(['gpt-6.2-astra', 'medium']);
});

it('lets each owner-chosen axis outrank the runtime record', async () => {
  const { posted } = await sync(
    { model: null, effort: 'low' },
    { model: 'gpt-6.2-astra', effort: 'medium' },
  );
  expect(posted[0]?.selection).toEqual({ model: 'gpt-6.2-astra', effort: 'low' });
});

it('posts no selection when neither the owner nor the runtime chose one', async () => {
  const { posted } = await sync({ model: null, effort: null });
  expect(posted[0]).not.toHaveProperty('selection');
});

/** A fake harness CLI whose `--version` prints `version` (or fails when undefined). */
async function writeProgram(path: string, version: string | undefined) {
  // Replace, never edit in place, as npm does.
  const staged = `${path}.staged`;
  await writeFile(
    staged,
    version === undefined
      ? '#!/bin/sh\nexit 1\n'
      : `#!/bin/sh\n[ "$1" = --version ] && echo "codex-cli ${version}"\n`,
  );
  await chmod(staged, 0o755);
  await rename(staged, path);
}

function harness(runtimeDir: string, program: string) {
  const posted: Array<Record<string, unknown>> = [];
  let models = ['gpt-6.2-astra'];
  let probes = 0;
  let selection: { model: string | null; effort: string | null } = { model: null, effort: null };
  const api = {
    execute: async (name: string, input: Record<string, unknown>) => {
      if (name === 'getAgentConfiguration') return selection;
      posted.push(input);
      return {};
    },
  };
  const run = (mode: { onlyIfProgramChanged?: boolean } = {}) =>
    syncAgentModelCatalog({
      api: api as never,
      agent: { kind: 'codex', command: 'codex-acp', args: [] },
      agentEnv: { PATH: process.env.PATH ?? '' },
      agentId: 'agent',
      workspaceId: 'workspace',
      runtimeDir,
      programVersion: () => readProgramVersion(program),
      ...mode,
      fetchCatalog: async () => {
        probes++;
        return {
          catalog: [
            {
              id: 'model',
              category: 'model',
              currentValue: models[0]!,
              options: models.map((id) => ({ id })),
            },
          ],
        };
      },
      log: () => {},
    });
  return {
    posted,
    run,
    probes: () => probes,
    setModels: (next: string[]) => {
      models = next;
    },
    select: (model: string) => {
      selection = { model, effort: null };
    },
  };
}

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'model-catalog-program-'));
  dirs.push(dir);
  return dir;
}

it('re-posts the catalog when the harness program version changes (Reproduction emberus-6.3)', async () => {
  const dir = await tempDir();
  const program = join(dir, 'codex');
  await writeProgram(program, '0.176.0');
  const helper = harness(dir, program);
  helper.select('gpt-6.2-astra');
  // Activation, before the update.
  expect(await helper.run()).toBe('posted');
  expect(helper.posted[0]?.selection).toEqual({ model: 'gpt-6.2-astra' });
  // Picker opened with nothing changed: no probe.
  expect(await helper.run({ onlyIfProgramChanged: true })).toBe('unchanged');
  expect(helper.probes()).toBe(1);
  // The owner updates codex; the new CLI lists a new model.
  await writeProgram(program, '0.177.1');
  helper.setModels(['gpt-6.2-astra', 'gpt-6.3-astra']);
  expect(await helper.run({ onlyIfProgramChanged: true })).toBe('posted');
  expect(helper.probes()).toBe(2);
  const options = helper.posted.at(-1)?.options as AgentModelConfigOption[];
  expect(options[0]?.options.map((option) => option.id)).toContain('gpt-6.3-astra');
  // The owner's selection never rides a background check: one made while the
  // harness was probed must not be written back over.
  expect(helper.posted.at(-1)).not.toHaveProperty('selection');
  // Checked again at the new version: nothing more.
  expect(await helper.run({ onlyIfProgramChanged: true })).toBe('unchanged');
  expect(helper.posted).toHaveLength(2);
});

it('re-probes once when no version was saved yet', async () => {
  const dir = await tempDir();
  const program = join(dir, 'codex');
  await writeProgram(program, '0.177.1');
  const helper = harness(dir, program);
  expect(await helper.run({ onlyIfProgramChanged: true })).toBe('posted');
  expect(await helper.run({ onlyIfProgramChanged: true })).toBe('unchanged');
  expect(helper.probes()).toBe(1);
});

it('keeps the saved catalog when the version cannot be read mid-update', async () => {
  const dir = await tempDir();
  const program = join(dir, 'codex');
  await writeProgram(program, '0.176.0');
  const helper = harness(dir, program);
  await helper.run();
  await writeProgram(program, undefined);
  expect(await helper.run({ onlyIfProgramChanged: true })).toBe('failed');
  await rm(program);
  expect(await helper.run({ onlyIfProgramChanged: true })).toBe('failed');
  // A helper restarted mid-update keeps the saved catalog too.
  expect(await helper.run()).toBe('failed');
  expect(helper.probes()).toBe(1);
  expect(helper.posted).toHaveLength(1);
  // The next check after the update finishes picks it up.
  await writeProgram(program, '0.177.1');
  expect(await helper.run({ onlyIfProgramChanged: true })).toBe('posted');
});

it('turns a burst of program writes into one probe, through a symlink, and keeps watching', async () => {
  const dir = await tempDir();
  const bin = join(dir, 'bin');
  const pkg = join(dir, 'lib', 'codex', 'bin');
  await mkdir(bin);
  await mkdir(pkg, { recursive: true });
  const target = join(pkg, 'codex.js');
  await writeProgram(target, '0.176.0');
  const link = join(bin, 'codex');
  await symlink(target, link);
  const helper = harness(dir, link);
  await helper.run();
  const refresh = catalogRefresher((mode) => helper.run({ onlyIfProgramChanged: mode === 'check' }));
  let changes = 0;
  const stop = watchHarnessProgram(link, () => { changes++; void refresh('check'); });
  try {
    await new Promise((settle) => setTimeout(settle, 50));
    helper.setModels(['gpt-6.2-astra', 'gpt-6.3-astra']);
    for (let index = 0; index < 5; index++) await writeProgram(target, '0.177.1');
    await expect.poll(() => helper.posted.length, { timeout: 2_000 }).toBe(2);
    await new Promise((settle) => setTimeout(settle, 250));
    await refresh('check');
    expect(helper.probes()).toBe(2);
    expect(changes).toBeGreaterThan(0);
    // npm replaces the whole package directory on the next update.
    await rm(join(dir, 'lib'), { recursive: true });
    await mkdir(pkg, { recursive: true });
    await writeProgram(target, '0.178.0');
    await expect.poll(() => helper.probes(), { timeout: 2_000 }).toBe(3);
    await new Promise((settle) => setTimeout(settle, 250));
    // After a replaced directory, the watch is armed again on the new one.
    await writeProgram(target, '0.179.0');
    await expect.poll(() => helper.probes(), { timeout: 2_000 }).toBe(4);
  } finally {
    stop();
  }
});

it('never probes on a check for a harness without a tracked program', async () => {
  const runtimeDir = await tempDir();
  let probes = 0;
  const run = (mode: { force?: boolean; onlyIfProgramChanged?: boolean }) =>
    syncAgentModelCatalog({
      api: { execute: async (name: string) => (name === 'getAgentConfiguration' ? { model: null, effort: null } : {}) } as never,
      agent: { kind: 'goose', command: 'goose', args: [] },
      agentEnv: {},
      agentId: 'agent',
      workspaceId: 'workspace',
      runtimeDir,
      ...mode,
      fetchCatalog: async () => {
        probes++;
        return { catalog };
      },
      log: () => {},
    });
  expect(await run({ onlyIfProgramChanged: true })).toBe('unchanged');
  expect(probes).toBe(0);
  // Activation and an explicit refresh still probe.
  expect(await run({})).toBe('posted');
  expect(await run({ force: true })).toBe('posted');
  expect(probes).toBe(2);
});

it('checks, probes and watches the same program when it moves to another path', async () => {
  const dir = await tempDir();
  const [first, second] = [join(dir, 'a'), join(dir, 'b')];
  await mkdir(first);
  await mkdir(second);
  await writeProgram(join(first, 'codex'), '0.176.0');
  const env = { PATH: `${first}:${second}`, HOME: dir, BEELINE_HARNESS_PATH_AUGMENT: '0' };
  const before = currentHarnessProgram('codex', env, { PATH: 'x' });
  expect(before).toEqual({ program: join(first, 'codex'), agentEnv: { PATH: 'x', CODEX_PATH: join(first, 'codex') } });
  expect(currentHarnessProgram('goose', env, { PATH: 'x' })).toEqual({ agentEnv: { PATH: 'x' } });
  let changes = 0;
  const watch = followHarnessProgram(() => changes++);
  try {
    watch.follow(before.program);
    await new Promise((settle) => setTimeout(settle, 50));
    // The update installs the program on another path and removes the old one.
    await writeProgram(join(second, 'codex'), '0.177.1');
    await rm(join(first, 'codex'));
    await expect.poll(() => changes, { timeout: 2_000 }).toBeGreaterThan(0);
    const after = currentHarnessProgram('codex', env, { PATH: 'x' });
    expect(after.program).toBe(join(second, 'codex'));
    expect(after.agentEnv.CODEX_PATH).toBe(join(second, 'codex'));
    expect(await readProgramVersion(after.program!)).toBe('codex-cli 0.177.1');
    watch.follow(after.program);
    await new Promise((settle) => setTimeout(settle, 50));
    const settled = changes;
    // The old path is no longer watched; the new one is.
    await writeFile(join(first, 'unrelated'), '');
    await new Promise((settle) => setTimeout(settle, 150));
    expect(changes).toBe(settled);
    await writeProgram(join(second, 'codex'), '0.178.0');
    await expect.poll(() => changes, { timeout: 2_000 }).toBeGreaterThan(settled);
  } finally {
    watch.stop();
  }
  expect(currentHarnessProgram('codex', { ...env, PATH: first }, {}).program).toBe('');
});
