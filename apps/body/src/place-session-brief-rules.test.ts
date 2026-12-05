import type { AgentCommand } from '@beeline/api-contract/daemon';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { fixture, pendingRead } from './place-session.test-support.js';
import { CORNER_AUTHOR_CONTRACT, CORNER_RUNTIME_AUTHOR_CONTRACT } from './prompt-assembly.js';
import { runOwnedFile as execFileAsync } from './wait.js';

// Cache persistence is tested with real files by SessionResources; these prompt tests intentionally finish while optional background work is pending.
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

it('sends a late brief’s pull request rules once without restarting the session', async () => {
  const f = await fixture(true);
  f.config.agentBinary = 'claude-agent-acp';
  const context = f.session.resources.context as Record<string, unknown>;
  context.repository = { resolution: 'repository', key: 'owner/repo', remote: 'file:///none', targetBranch: 'main' };
  const restore = { featureBranch: 'feature/corner-room', lifecycle: {} };
  context.restore = restore;
  let served: Record<string, unknown> = restore;
  f.execute.mockImplementation((name) =>
    name === 'getCornerRestoreState' ? Promise.resolve(served) : pendingRead(name));
  const brief = (revision: number, repositoryWork: boolean) => ({
    revision, spec: '## Intent\n\nFix it.', repositoryWork, attachments: [],
  });
  // The queue item names the server's brief revision; the brief itself comes from the server read.
  const turn = async (briefRevision?: number) => {
    const item = { ...f.item, source: { ...f.item.source, contextSeen: { briefRevision } } } as AgentCommand;
    await f.session.start(item);
    await f.session.deliver(item, []);
    return f.prompt.mock.calls.at(-1)![1] as unknown as string;
  };
  const replaced = 'These code threads rules replace the earlier thread rules for code threads:';
  try {
    expect(await turn()).not.toContain(replaced);
    const systemPrompt = vi.mocked(f.client.sessionNew).mock.calls[0]![0].systemPrompt!;
    expect(systemPrompt).not.toContain(CORNER_AUTHOR_CONTRACT);

    served = { ...restore, brief: brief(1, true) };
    f.prompt.mockResolvedValueOnce({
      agentText: '', stopReason: 'end_turn', updates: [], toolCalls: [], providerError: {},
    } as never);
    expect(await turn(1)).toContain(replaced);
    const rules = await turn(1);
    expect(rules).toContain(replaced);
    expect(rules).toContain('commit and push only feature/corner-room');
    expect(rules).toContain('Open the pull request with gh.');
    expect(rules).toContain(CORNER_AUTHOR_CONTRACT);
    expect(rules.indexOf(replaced)).toBeLessThan(rules.indexOf('Please answer'));
    expect(await turn(1)).not.toContain(replaced);

    served = { ...restore, brief: brief(2, false) };
    const repoLess = await turn(2);
    expect(repoLess).toContain(replaced);
    expect(repoLess).toContain(CORNER_RUNTIME_AUTHOR_CONTRACT);
    expect(repoLess).not.toContain('Open the pull request with gh.');
    expect(f.spawn).toHaveBeenCalledTimes(1);
    expect(f.client.sessionNew).toHaveBeenCalledTimes(1);
  } finally {
    await f.session.dispose();
  }
});

it.each([false, true])('follows the checkout’s prepare script (present at startup: %s)', async (hasScript) => {
  const f = await fixture(true);
  f.config.agentBinary = 'claude-agent-acp';
  const context = f.session.resources.context as Record<string, unknown>;
  context.repository = { resolution: 'repository', key: 'owner/repo', remote: 'file:///none', targetBranch: 'main' };
  context.restore = {
    featureBranch: 'feature/corner-room',
    lifecycle: {},
    brief: { revision: 1, spec: '## Intent\n\nFix it.', repositoryWork: true, attachments: [] },
  };
  const folder = f.session.folder();
  const prepareCommand = 'npm run corner:prepare';
  const writeManifest = (present: boolean) => writeFile(join(folder, 'package.json'), JSON.stringify({
    scripts: present ? { 'corner:prepare': 'echo prepared' } : { build: 'echo built' },
  }));
  try {
    await mkdir(folder, { recursive: true });
    await writeManifest(hasScript);
    for (let index = 0; index < 2; index++) {
      await f.session.start(f.item);
      await f.session.deliver(f.item, []);
      expect(f.prompt.mock.calls.at(-1)![1]).not.toContain('replace the earlier thread rules');
    }
    const systemPrompt = vi.mocked(f.client.sessionNew).mock.calls[0]![0].systemPrompt!;
    expect(systemPrompt).toContain(CORNER_AUTHOR_CONTRACT);
    expect(systemPrompt.includes(prepareCommand)).toBe(hasScript);

    await writeManifest(!hasScript);
    await f.session.deliver(f.item, []);
    const updatedRules = f.prompt.mock.calls.at(-1)![1] as unknown as string;
    expect(updatedRules).toContain('replace the earlier thread rules for code threads');
    expect(updatedRules.includes(prepareCommand)).toBe(!hasScript);
    expect(f.client.sessionNew).toHaveBeenCalledTimes(1);
  } finally {
    await f.session.dispose();
  }
});

it('rebuilds the per-turn rules from a late brief for a harness without a session prompt', async () => {
  const f = await fixture(true);
  const context = f.session.resources.context as Record<string, unknown>;
  context.repository = { resolution: 'repository', key: 'owner/repo', remote: 'file:///none', targetBranch: 'main' };
  const restore = { featureBranch: 'feature/corner-room', lifecycle: {} };
  context.restore = restore;
  try {
    await f.session.start(f.item);
    await f.session.deliver(f.item, []);
    expect(f.prompt.mock.calls.at(-1)![1]).toContain(CORNER_RUNTIME_AUTHOR_CONTRACT);
    context.restore = {
      ...restore,
      brief: { revision: 1, spec: '## Intent\n\nFix it.', repositoryWork: true, attachments: [] },
    };
    await f.session.deliver(f.item, []);
    const prompt = f.prompt.mock.calls.at(-1)![1] as unknown as string;
    expect(prompt).toContain(CORNER_AUTHOR_CONTRACT);
    expect(prompt).not.toContain(CORNER_RUNTIME_AUTHOR_CONTRACT);
    expect(prompt).not.toContain('replace the earlier thread rules');
  } finally {
    await f.session.dispose();
  }
});

it('keeps a newer brief when an older restore read finishes during the branch refresh', async () => {
  const f = await fixture(true);
  f.config.agentBinary = 'claude-agent-acp';
  const context = f.session.resources.context as Record<string, unknown>;
  context.repository = { resolution: 'repository', key: 'owner/repo', remote: 'https://example.test/repo.git', targetBranch: 'main' };
  const restore = { featureBranch: 'feature/corner-room', lifecycle: {} };
  context.restore = restore;
  const briefed = {
    ...restore,
    brief: { revision: 1, spec: '## Intent\n\nFix it.', repositoryWork: true, attachments: [] },
  };
  let finishOldRead!: () => void;
  const restoreReads: Array<() => Promise<unknown>> = [
    // The read started after the previous turn answers last, with no brief.
    () => new Promise((done) => { finishOldRead = () => done(restore); }),
    async () => briefed,
  ];
  f.execute.mockImplementation(async (name) => {
    if (name === 'getCornerRestoreState') return restoreReads.shift()?.() ?? pendingRead(name);
    if (name === 'getRoomGitHubToken') {
      // The branch refresh is still running when the old read lands.
      await vi.waitFor(() => expect(f.session.resources.context.restore).toBe(briefed));
      finishOldRead();
      await new Promise((done) => setImmediate(done));
      throw new Error('no token');
    }
    return pendingRead(name);
  });
  const item = (briefRevision?: number) =>
    ({ ...f.item, source: { ...f.item.source, contextSeen: { briefRevision } } }) as AgentCommand;
  try {
    await f.session.start(item());
    await f.session.deliver(item(), []);
    const folder = f.session.folder();
    await execFileAsync('git', ['init', '--initial-branch=main', folder]);
    await execFileAsync('git', ['-C', folder, 'remote', 'add', 'origin', 'https://example.test/repo.git']);
    await f.session.deliver(item(1), []);
    const prompt = f.prompt.mock.calls.at(-1)![1] as unknown as string;
    expect(prompt).toContain('These code threads rules replace the earlier thread rules for code threads:');
    expect(prompt).toContain('Open the pull request with gh.');
    expect(prompt).toContain(CORNER_AUTHOR_CONTRACT);
  } finally {
    await f.session.dispose();
  }
});
