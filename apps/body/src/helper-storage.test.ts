import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { fixture } from './place-session.test-support.js';
import { runtimeDirectory } from './runtime.js';
import { resolve } from 'node:path';
import { reclaimHelperStorage, storageOperation, STORAGE_ITEM_UNUSED_MS } from './helper-storage.js';

vi.mock('node:fs/promises', async importOriginal => {
  const original = await importOriginal<typeof fs>();
  return { ...original, readdir: vi.fn(original.readdir) };
});

// A readable empty /proc is deterministic and does not inspect the test host.
afterEach(() => vi.restoreAllMocks());
it('shares one in-flight host inventory across nested roots, even after the old refresh interval', async () => {
  let release!: (pids: []) => void;
  const read = vi.mocked(fs.readdir).mockImplementation((async () =>
    await new Promise<[]>(resolve => { release = resolve; })) as typeof fs.readdir);
  const operation = storageOperation({});
  const first = operation.inUse('/one');
  const nested = storageOperation({ ...operation });
  const second = nested.inUse('/two');
  expect(read).toHaveBeenCalledOnce();
  release([]);
  expect(await Promise.all([first, second])).toEqual([false, false]);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5_000);
  expect(await nested.inUse('/three')).toBe(false);
  expect(read).toHaveBeenCalledOnce();
  read.mockResolvedValue([] as never);
  expect(await storageOperation({}).inUse('/next-operation')).toBe(false);
  expect(read).toHaveBeenCalledTimes(2);
});
it('retains caller supplied active-use evidence across related operations', async () => {
  const inUse = vi.fn(async (path: string) => path.startsWith('/busy'));
  const operation = storageOperation({ inUse });
  expect(await operation.inUse('/busy/root')).toBe(true);
  expect(await storageOperation(operation).inUse('/idle')).toBe(false);
  expect(operation.inUse).toBe(inUse);
});

it('logs one summary for all files cleared from a Room', async () => {
  const runtimeDir = await fs.mkdtemp(resolve(process.env.XDG_STATE_HOME!, 'reclaim-summary-'));
  try {
    const room = resolve(runtimeDir, 'rooms/room');
    await fs.mkdir(room, { recursive: true });
    const old = new Date(Date.now() - 2 * STORAGE_ITEM_UNUSED_MS);
    for (const name of ['old.sql', 'old.log', 'recent']) {
      const path = resolve(room, name);
      await fs.writeFile(path, name);
      if (name !== 'recent') await fs.utimes(path, old, old);
    }
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const options: Parameters<typeof reclaimHelperStorage>[0] = {
      runtimeDir,
      readStates: async () => [{ roomId: 'room', archived: false }],
      withIdleRoom: async (_, task) => { await task(); return true; },
      inUse: async () => false,
    };

    await reclaimHelperStorage({ ...options, dryRun: true });
    expect(log).not.toHaveBeenCalled();
    const entries = await reclaimHelperStorage(options);
    const bytes = entries.reduce((total, entry) => total + entry.freedBytes, 0);
    expect(await fs.readdir(room)).toEqual(['recent']);
    expect(log.mock.calls).toEqual([[`[helper] storage cleared ${room}; deleted 2 files; freed ${bytes} bytes`]]);

    await reclaimHelperStorage(options);
    expect(log).toHaveBeenCalledOnce();
  } finally {
    await fs.rm(runtimeDir, { recursive: true, force: true });
  }
});

it.each([[true, true], [true, false], [false, true]])('reclaims room scratch under the existing storage policy (archived=%s, external=%s)', async (archived, external) => {
  const f = await fixture(true);
  const { runtime, agent, placeId } = f.session.options;
  const runtimeDir = runtimeDirectory(runtime.supervisorRoot, agent.publicKey);
  if (external) execFileSync('git', ['init', '-q', runtime.supervisorRoot]);
  try {
    await f.session.start();
    const scratch = f.spawn.mock.calls[0]![0].agentEnv!.TMPDIR!;
    const marker = resolve(scratch, 'temporary-output');
    await fs.writeFile(marker, 'retained');
    await f.session.stop();
    expect(await fs.readFile(marker, 'utf8')).toBe('retained');
    const options = {
      runtimeDir,
      readStates: async () => [{ roomId: placeId, archived }],
      withIdleRoom: async (_room: string, task: () => Promise<void>) => { await task(); return true; },
      inUse: async () => false,
    };
    const profile = resolve(scratch, 'chrome-profile');
    if (archived) {
      const room = resolve(runtimeDir, 'rooms', placeId);
      const backing = external ? await fs.realpath(scratch) : room;
      await reclaimHelperStorage({ ...options, inUse: async path => path === backing });
      expect(await fs.readFile(marker, 'utf8')).toBe('retained');
      await fs.access(room);
      const ordinary = resolve(room, 'ordinary');
      const protectedDir = resolve(scratch, '.trusty-squire');
      await fs.writeFile(ordinary, 'room output');
      await fs.mkdir(protectedDir);
      await fs.writeFile(resolve(protectedDir, 'marker'), 'protected');
      await reclaimHelperStorage(options);
      await expect(fs.access(ordinary)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await fs.readFile(resolve(protectedDir, 'marker'), 'utf8')).toBe('protected');
      await fs.access(room);
      await fs.rm(protectedDir, { recursive: true });

    } else {
      await fs.mkdir(profile);
      await reclaimHelperStorage(options);
      expect(await fs.readFile(marker, 'utf8')).toBe('retained');
    }
    await reclaimHelperStorage({ ...options, now: Date.now() + (archived ? 0 : STORAGE_ITEM_UNUSED_MS + 1000) });
    await expect(fs.access(marker)).rejects.toMatchObject({ code: 'ENOENT' });
    if (!archived) {
      await fs.access(profile);
      await reclaimHelperStorage({ ...options, readStates: async () => [{ roomId: placeId, archived: true }] });
    }
    await expect(fs.access(scratch)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await f.session.dispose();
  }
});
