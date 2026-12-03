import type { AgentCommand } from '@beeline/api-contract/daemon';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { fixture, pendingRead } from './place-session.test-support.js';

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

it('wires cold corner reviewer skills, MCP env, and rules from item.threadRole without configuration', async () => {
  const f = await fixture(true);
  f.config.agentKind = 'pi';
  const reviewItem: AgentCommand = {
    ...f.item,
    parentRoomId: 'parent',
    threadRole: { role: 'reviewer', reviewerHandle: 'crayon' },
  };
  try {
    expect(f.session.resources.context.configuration).toBeUndefined();
    await f.session.start(reviewItem);
    const { mcpServers, systemPrompt } = vi.mocked(f.session.client!.sessionNew).mock.calls[0]![0];
    const agentTools = mcpServers?.find(({ name }) => name === 'beeline-agent');
    expect(agentTools?.env).toContainEqual({ name: 'BEELINE_CORNER_REVIEWER', value: '1' });
    expect(systemPrompt).toContain('Reviewer rules:');
    expect(await readdir(join(f.config.agentHomeRoot!, 'pi', 'skills'))).toContain('beeline-review');
  } finally {
    await f.session.dispose();
  }
});

it('restarts a warm corner session when item.threadRole flips between implementer and reviewer', async () => {
  const f = await fixture(true);
  f.config.agentKind = 'pi';
  f.session.resources.context.configuration = {
    commands: [],
    yoloMode: false,
    isReviewer: false,
  };
  const implItem: AgentCommand = {
    ...f.item,
    parentRoomId: 'parent',
    threadRole: { role: 'implementer', reviewerHandle: 'speedy' },
  };
  const reviewItem: AgentCommand = {
    ...f.item,
    id: 'item-review',
    turnRequestId: 'item-review',
    parentRoomId: 'parent',
    threadRole: { role: 'reviewer', reviewerHandle: 'crayon' },
  };
  const backToImplItem: AgentCommand = {
    ...f.item,
    id: 'item-impl-2',
    turnRequestId: 'item-impl-2',
    parentRoomId: 'parent',
    threadRole: { role: 'implementer', reviewerHandle: 'speedy' },
  };
  try {
    await f.session.start(implItem);
    expect(f.spawn).toHaveBeenCalledTimes(1);
    const call1 = vi.mocked(f.client.sessionNew).mock.calls[0]![0];
    expect(call1.mcpServers?.find(({ name }) => name === 'beeline-agent')?.env).not.toContainEqual({
      name: 'BEELINE_CORNER_REVIEWER',
      value: '1',
    });
    expect(call1.systemPrompt).not.toContain('Reviewer rules:');

    // Warm flip: corner -> reviewer via per-thread reviewer override while configuration.isReviewer stays false.
    await f.session.start(reviewItem);
    expect(f.spawn).toHaveBeenCalledTimes(2);
    const call2 = vi.mocked(f.client.sessionNew).mock.calls[1]![0];
    expect(call2.mcpServers?.find(({ name }) => name === 'beeline-agent')?.env).toContainEqual({
      name: 'BEELINE_CORNER_REVIEWER',
      value: '1',
    });
    expect(call2.systemPrompt).toContain('Reviewer rules:');
    expect(await readdir(join(f.config.agentHomeRoot!, 'pi', 'skills'))).toContain('beeline-review');

    // Warm flip back: reviewer -> corner.
    await f.session.start(backToImplItem);
    expect(f.spawn).toHaveBeenCalledTimes(3);
    const call3 = vi.mocked(f.client.sessionNew).mock.calls[2]![0];
    expect(call3.mcpServers?.find(({ name }) => name === 'beeline-agent')?.env).not.toContainEqual({
      name: 'BEELINE_CORNER_REVIEWER',
      value: '1',
    });
    expect(call3.systemPrompt).not.toContain('Reviewer rules:');
  } finally {
    await f.session.dispose();
  }
});

it.each([
  { role: 'reviewer' as const, configIsReviewer: false, expected: true },
  { role: 'implementer' as const, configIsReviewer: true, expected: false },
])(
  'prepareOptionalHome respects corner threadRole=$role over configuration.isReviewer=$configIsReviewer',
  async ({ role, configIsReviewer, expected }) => {
    const f = await fixture(true);
    const { prepareRoomAgentHome } = await import('./agent-home.js');
    vi.mocked(prepareRoomAgentHome).mockClear();
    vi.mocked(prepareRoomAgentHome).mockResolvedValueOnce({});
    f.execute.mockImplementation((name) =>
      name === 'getAgentConfiguration'
        ? Promise.resolve({ commands: [], yoloMode: false, isReviewer: configIsReviewer })
        : name === 'listRoomCorners'
          ? Promise.resolve({ corners: [] })
          : pendingRead(name),
    );
    try {
      await f.session.start({
        ...f.item,
        parentRoomId: 'parent',
        threadRole: { role, reviewerHandle: 'reviewer-handle' },
      });
      await f.session.deliver(f.item, []);
      void f.session.resources.prepare();
      await vi.waitFor(() =>
        expect(prepareRoomAgentHome).toHaveBeenCalledWith(
          expect.objectContaining({ isReviewer: expected }),
        ),
      );
    } finally {
      await f.session.dispose();
    }
  },
);
