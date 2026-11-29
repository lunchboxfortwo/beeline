import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { AcpClient } from './acp.js';
import {
  ANTIGRAVITY_WAIT_INSTRUCTION,
  escapeAntigravitySlashCommands,
  installAntigravityScheduleGuard,
} from './antigravity-acp.js';
import { assembleSessionPrompt, PROMPT_SURFACES } from './prompt-assembly.js';

it('escapes only bare Antigravity command tokens', () => {
  const paths = 'https://example.com/goal /tmp/goal /goal/file /goal.txt /goal?x /goal#anchor';
  const literals =
    '"/goal" `/schedule` (/plan) /goal, \\/goal /goal-setting /beeline-waiting-and-wakes';
  const text = `/compact\n  /plan /swarm\t/boost\n> optional /goal mode\n${paths}\n${literals}\n/schedule`;
  const escaped = escapeAntigravitySlashCommands(text);
  expect(escaped).toBe(
    `\\/compact\n  \\/plan \\/swarm\t\\/boost\n> optional \\/goal mode\n${paths}\n${literals}\n\\/schedule`,
  );
  expect(escapeAntigravitySlashCommands(escaped)).toBe(escaped);
});

it.each(['/bin/agy', 'codex-acp'])(
  'delivers text and image blocks through %s',
  async (agentLabel) => {
    const client = new AcpClient({ agentCommand: 'wrapper', agentLabel, agentEnv: {} });
    const request = vi.spyOn(client, 'request').mockResolvedValue({ stopReason: 'end_turn' });
    const text = 'Recent conversation here\n> optional /goal mode';
    const expected = agentLabel === '/bin/agy' ? text.replace('/goal', '\\/goal') : text;
    const image = { type: 'image', data: 'picture', mimeType: 'image/png' } as const;
    await client.sessionPrompt('room', text);
    expect(request).toHaveBeenLastCalledWith('session/prompt', {
      sessionId: 'room',
      prompt: [{ type: 'text', text: expected }],
    });
    expect(client.lastPromptByteCount).toBe(Buffer.byteLength(expected));

    await client.sessionPrompt('room', [
      { type: 'text', text },
      image,
      { type: 'text', text: '/plan' },
    ]);
    expect(request).toHaveBeenLastCalledWith('session/prompt', {
      sessionId: 'room',
      prompt: [
        { type: 'text', text: expected },
        image,
        { type: 'text', text: agentLabel === '/bin/agy' ? '\\/plan' : '/plan' },
      ],
    });
  },
);

it.each(PROMPT_SURFACES)('teaches Antigravity to use wake on %s', (surface) => {
  const context = { surface, agentName: 'Bee' };
  const agy = assembleSessionPrompt({ ...context, agentCommand: 'agy' });
  expect(agy.systemPrompt).toContain(ANTIGRAVITY_WAIT_INSTRUCTION);
  expect(agy.turnPrefix).toContain(ANTIGRAVITY_WAIT_INSTRUCTION);
  expect(
    assembleSessionPrompt({ ...context, agentCommand: 'codex-acp' }).systemPrompt,
  ).not.toContain(ANTIGRAVITY_WAIT_INSTRUCTION);
});

it('installs the schedule-only denial and preserves existing private hooks across launches', async () => {
  const home = await mkdtemp(join(tmpdir(), 'beeline-agy-hook-'));
  try {
    const directory = join(home, '.gemini', 'config');
    const path = join(directory, 'hooks.json');
    const existing = { other: { enabled: false } };
    await mkdir(directory, { recursive: true });
    await writeFile(path, JSON.stringify(existing));
    await installAntigravityScheduleGuard(home);
    const configured = await readFile(path, 'utf8');
    expect(JSON.parse(configured)).toMatchObject({
      ...existing,
      'beeline-wake': {
        enabled: true,
        PreToolUse: [
          {
            matcher: '^schedule$',
            hooks: [
              {
                type: 'command',
                command: expect.stringContaining(ANTIGRAVITY_WAIT_INSTRUCTION),
              },
            ],
          },
        ],
      },
    });
    await installAntigravityScheduleGuard(home);
    expect(await readFile(path, 'utf8')).toBe(configured);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it.each([
  { agentLabel: 'agy', name: 'schedule', optionId: 'deny' },
  { agentLabel: 'agy', name: 'mcp_beeline-agent_wake', optionId: 'allow' },
  { agentLabel: 'agy', name: 'mcp_example_schedule', optionId: 'allow' },
  { agentLabel: 'codex-acp', name: 'schedule', optionId: 'allow' },
])(
  'handles $agentLabel permission for $name with $optionId',
  async ({ agentLabel, name, optionId }) => {
    const client = new AcpClient({ agentLabel, agentCommand: 'wrapper', agentEnv: {} });
    const write = vi.spyOn(client, 'write');
    await client.handlePermission(1, {
      sessionId: 'room',
      toolCall: { name },
      options: [
        { optionId: 'allow', kind: 'allow_once' },
        { optionId: 'deny', kind: 'reject_once' },
      ],
    });
    expect(write).toHaveBeenCalledWith({
      jsonrpc: '2.0',
      id: 1,
      result: { outcome: { outcome: 'selected', optionId } },
    });
  },
);
