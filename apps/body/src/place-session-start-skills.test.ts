import type { AgentCommand } from '@beeline/api-contract/daemon';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { AcpClient } from './acp.js';
import { agentSkillDir } from './agent-home.js';
import type { BodyConfig } from './config.js';
import type { DaemonApiClient } from './daemon-api-client.js';
import { PlaceSession } from './place-session.js';
import type { AgentRuntimeRecord } from './runtime.js';

// The optional prepare never finishes: only the session-start home step can write skills.
vi.mock('./agent-home.js', async (original) => ({
  ...(await original<typeof import('./agent-home.js')>()),
  prepareRoomAgentHome: vi.fn(() => new Promise(() => {})),
}));

const roots: string[] = [];
afterEach(async () => {
  for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true, maxRetries: 5 });
});

it.each(['pi', 'antigravity', 'goose', 'cursor'] as const)(
  'host-skills-startup: a new Room starts its %s harness with Beeline and host skills before spawn, without prepare',
  async (agentKind) => {
    const root = await mkdtemp(join(tmpdir(), 'session-start-skills-'));
    roots.push(root);
    const agentHomeRoot = join(root, 'agent-home');
    const hostSkillDir = join(root, '.agents', 'skills', 'trusty-squire');
    await mkdir(hostSkillDir, { recursive: true });
    await writeFile(
      join(hostSkillDir, 'SKILL.md'),
      '---\nname: trusty-squire\ndescription: Browser automation\n---\n',
    );
    const maskedSkillDir = join(root, '.agents', 'skills', 'masked-by-owner');
    await mkdir(maskedSkillDir, { recursive: true });
    await writeFile(
      join(maskedSkillDir, 'SKILL.md'),
      '---\nname: masked-by-owner\ndescription: Masked secret\n---\n',
    );
    const expectedSkillsDir = join(agentHomeRoot, agentSkillDir(agentKind), 'skills');
    let atStart: string[] = [];
    const client = Object.assign(new EventEmitter(), {
      isAlive: true,
      startProcess: vi.fn(async () => {
        atStart = await readdir(expectedSkillsDir);
      }),
      stopProcess: vi.fn(async () => {}),
      sessionNew: vi.fn(async () => ({ sessionId: 'live', raw: {} })),
      sessionPrompt: vi.fn(async () => ({
        agentText: 'The answer',
        stopReason: 'end_turn',
        updates: [],
        toolCalls: [],
      })),
      canLoadSession: () => false,
      canPromptWithImages: () => false,
      promptDelivery: () => undefined,
    });
    const spawn = vi.fn(
      (_options: { agentEnv?: Record<string, string> }) => client as unknown as AcpClient,
    );
    const session = new PlaceSession({
      agent: { publicKey: 'a'.repeat(64), name: 'Agent' },
      runtime: { supervisorRoot: root, agent: { publicKey: 'a'.repeat(64) } } as AgentRuntimeRecord,
      config: {
        workspaceRoot: root,
        agentHomeRoot,
        operatorHome: root,
        agentKind,
        agentBinary: 'fixture',
        agentEnv: {},
        sandboxMaskPaths: [relative(process.cwd(), maskedSkillDir)],
        readonlyMcpCommand: 'fixture',
        mcpBinary: 'fixture',
      } as BodyConfig,
      api: {
        baseUrl: 'https://synthetic.test',
        execute: vi.fn(() => new Promise(() => {})),
        refreshMachineVault: async () => {},
        connection: () => ({
          baseUrl: 'http://localhost',
          daemonToken: 'fixture',
          agentId: 'a'.repeat(64),
          helperVersion: 'test',
        }),
      } as unknown as DaemonApiClient,
      placeId: 'room',
      workspaceId: 'workspace',
      onExit() {},
      createAcpClient: spawn,
    });
    await session.start();
    const env = spawn.mock.calls[0]![0].agentEnv!;
    roots.push(env.TMPDIR!);
    expect(atStart).toEqual(
      expect.arrayContaining([
        'beeline-triage',
        'beeline-spec',
        'beeline-onboarding',
        'draw-avatar',
        'trusty-squire',
      ]),
    );
    expect(atStart).not.toContain('masked-by-owner');
    const item = {
      id: 'item',
      rootCommandId: 'task',
      roomId: 'room',
      returnRoomId: 'room',
      turnRequestId: 'item',
      reason: 'human_tag',
      agentId: 'a'.repeat(64),
      source: {
        id: 'message',
        authorId: 'human',
        body: 'Please answer',
        attachments: [],
        type: 'message',
      },
    } as AgentCommand;
    expect(await session.deliver(item, [])).toMatchObject({ text: 'The answer' });
    const { prepareRoomAgentHome } = await import('./agent-home.js');
    expect(prepareRoomAgentHome).not.toHaveBeenCalled();
    await session.dispose();
  },
);
