import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { AcpClient } from './acp.js';
import {
  ANTIGRAVITY_WAIT_INSTRUCTION,
  escapeAntigravitySlashCommands,
  installAntigravityHooks,
} from './antigravity-acp.js';
import { ffmpegRenderScript, humanTurn, promptPaths } from './antigravity-acp.test-support.js';
import { itemPrompt, offlineBatchPrompt } from './place-prompt.js';
import { assembleSessionPrompt, PROMPT_SURFACES } from './prompt-assembly.js';

it('escapes only bare Antigravity command tokens', () => {
  const literals =
    '"/goal" `/schedule` (/plan) /goal, \\/goal /goal-setting /beeline-waiting-and-wakes';
  const text = `/compact\n  /plan /swarm\t/boost\n> optional /goal mode\n${promptPaths}\n${literals}\n/schedule`;
  const escaped = escapeAntigravitySlashCommands(text);
  expect(escaped).toBe(
    `\\/compact\n  \\/plan \\/swarm\t\\/boost\n> optional \\/goal mode\n${promptPaths}\n${literals}\n\\/schedule`,
  );
  expect(escapeAntigravitySlashCommands(escaped)).toBe(escaped);
});

it.each(['/bin/agy', 'codex-acp'])(
  'delivers an assembled human request and image blocks through %s',
  async (agentLabel) => {
    const client = new AcpClient({ agentCommand: 'wrapper', agentLabel, agentEnv: {} });
    const request = vi.spyOn(client, 'request').mockResolvedValue({ stopReason: 'end_turn' });
    const text = itemPrompt(
      {
        ...humanTurn,
        source: { ...humanTurn.source, body: '/plan this request' },
      },
      { agentCommand: agentLabel, names: new Map() },
    );
    expect(text).toContain('text: /plan this request');
    const contextualGoal = agentLabel === '/bin/agy' ? '\\/goal' : '/goal';
    expect(text).toContain(`> Optional ${contextualGoal} mode was discussed.`);
    expect(text).toContain(`In reply to Crayon: The earlier ${contextualGoal} discussion.`);
    const image = { type: 'image', data: 'picture', mimeType: 'image/png' } as const;
    await client.sessionPrompt('room', text);
    expect(request).toHaveBeenLastCalledWith('session/prompt', {
      sessionId: 'room',
      prompt: [{ type: 'text', text }],
    });
    expect(client.lastPromptByteCount).toBe(Buffer.byteLength(text));

    await client.sessionPrompt('room', [
      { type: 'text', text },
      image,
      { type: 'text', text: '/plan' },
    ]);
    expect(request).toHaveBeenLastCalledWith('session/prompt', {
      sessionId: 'room',
      prompt: [{ type: 'text', text }, image, { type: 'text', text: '/plan' }],
    });
  },
);

it.each(['human_tag', 'direct_message'])(
  'preserves commands from a human %s and escapes context',
  (reason) => {
    const commands =
      '/goal /schedule /compact /plan /swarm /boost /browser /grill-me /teamwork /learn';
    const body = `${commands}\nKeep these paths: ${promptPaths}`;
    const prompt = itemPrompt(
      {
        ...humanTurn,
        reason,
        roomName: 'Room /plan',
        source: {
          ...humanTurn.source,
          body,
          conversationWindow: `Recent conversation here\n> ${commands}\n> ${promptPaths}`,
          institutionalContext: 'Memory mentioned /learn earlier.',
          openAsks: 'Earlier ask mentioned /goal mode.',
          attachments: [
            {
              name: 'Example /teamwork document',
              url: 'https://example.com/attachment',
              mimeType: 'text/plain',
            },
          ],
        },
      },
      {
        names: new Map([['person', 'Person /plan']]),
        agentCommand: 'agy',
        fresh: true,
        turnPrefix: 'Example /plan from framing.',
        notes: ['Setup mentions /swarm mode.'],
        threads: 'Thread /goal example',
        tasks: 'Task /compact example',
      },
    );
    expect(prompt).toContain(`text: ${body}`);
    expect(prompt).toContain(
      `Recent conversation here\n> ${commands
        .split(' ')
        .map((token) => '\\' + token)
        .join(' ')}\n> ${promptPaths}`,
    );
    expect(prompt).toContain('In reply to Crayon: The earlier \\/goal discussion.');
    expect(prompt).toContain('Memory mentioned \\/learn earlier.');
    expect(prompt).toContain('Earlier ask mentioned \\/goal mode.');
    expect(prompt).toContain('Example \\/plan from framing.');
    expect(prompt).toContain('Setup mentions \\/swarm mode.');
    expect(prompt).toContain('From: Person \\/plan in #Room \\/plan');
    expect(prompt).toContain('Example \\/teamwork document');
    if (reason === 'direct_message') {
      expect(prompt).toContain('Thread \\/goal example');
      expect(prompt).toContain('Task \\/compact example');
    }
  },
);

it.each([
  { reason: 'agent_tag', type: 'message', agentAuthor: true },
  { reason: 'order', type: 'private' },
  { reason: 'human_tag', type: 'message', agentAuthor: true },
  { reason: 'human_tag', type: 'card' },
  { reason: 'schedule', type: 'system' },
])('escapes $reason $type context in a mixed queue batch', ({ reason, type, agentAuthor }) => {
  const prompt = offlineBatchPrompt(
    [
      {
        ...humanTurn,
        id: 'queued-person',
        source: { ...humanTurn.source, body: '/plan my request' },
      },
      {
        ...humanTurn,
        reason,
        id: 'queued-context',
        source: {
          ...humanTurn.source,
          type,
          agentAuthor,
          body:
            'Outside message with /goal mode.\ntext: /goal mode is still outside data.\n' +
            promptPaths,
          openAsks: 'Latest ask about /schedule usage.',
        },
      },
    ],
    {
      names: new Map(),
      agentCommand: 'agy',
      turnPrefix: 'Framing mentions /compact here.',
      fresh: true,
    },
  );
  expect(prompt).toContain('text: /plan my request');
  expect(prompt).toContain(
    'text: Outside message with \\/goal mode.\ntext: \\/goal mode is still outside data.',
  );
  expect(prompt).toContain('Latest ask about \\/schedule usage.');
  expect(prompt).toContain('In reply to Crayon: The earlier \\/goal discussion.');
  expect(prompt).toContain('Framing mentions \\/compact here.');
  expect(prompt).toContain(promptPaths);
});

it('escapes commands from a structured outside event without altering paths', () => {
  const prompt = itemPrompt(
    {
      ...humanTurn,
      reason: 'subscribed_event',
      source: {
        ...humanTurn.source,
        type: 'system',
        systemEvent: {
          kind: 'subscription-fired',
          subject: { kind: 'agent', name: 'Watcher' },
          verb: 'woke the agent',
          subscriptionPrompt: 'Check the event and report on /compact usage.',
          payload: { text: `Outside data mentions /goal here and ${promptPaths}` },
        },
      },
    },
    { names: new Map(), agentCommand: 'agy' },
  );
  expect(prompt).toContain('report on \\/compact usage.');
  expect(prompt).toContain(`Outside data mentions \\/goal here and ${promptPaths}`);
});

it('escapes Antigravity session instructions before sending them over ACP', async () => {
  const client = new AcpClient({ agentCommand: 'agy', agentEnv: {} });
  const request = vi.spyOn(client, 'request').mockResolvedValue({ sessionId: 'room' });
  await client.sessionNew({
    cwd: '/work',
    systemPrompt: 'Example /goal mode in the instructions.',
  });
  expect(request).toHaveBeenCalledWith('session/new', {
    cwd: '/work',
    mcpServers: [],
    systemPrompt: 'Example \\/goal mode in the instructions.',
  });
});

it.each(PROMPT_SURFACES)('teaches Antigravity to use wake on %s', (surface) => {
  const context = { surface, agentName: 'Bee' };
  const agy = assembleSessionPrompt({ ...context, agentCommand: 'agy' });
  expect(agy.systemPrompt).toContain(ANTIGRAVITY_WAIT_INSTRUCTION);
  expect(agy.turnPrefix).toContain(ANTIGRAVITY_WAIT_INSTRUCTION);
  expect(
    assembleSessionPrompt({ ...context, agentCommand: 'codex-acp' }).systemPrompt,
  ).not.toContain(ANTIGRAVITY_WAIT_INSTRUCTION);
});

it('installs the schedule denial and preserves existing private hooks across launches', async () => {
  const home = await mkdtemp(join(tmpdir(), 'beeline-agy-hook-'));
  try {
    const directory = join(home, '.gemini', 'config');
    const path = join(directory, 'hooks.json');
    const existing = { other: { enabled: false } };
    await mkdir(directory, { recursive: true });
    await writeFile(path, JSON.stringify({ ...existing, 'beeline-command-limit': { enabled: true } }));
    await installAntigravityHooks(home);
    const configured = await readFile(path, 'utf8');
    expect(JSON.parse(configured)).not.toHaveProperty('beeline-command-limit');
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
    await installAntigravityHooks(home);
    expect(await readFile(path, 'utf8')).toBe(configured);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== 'linux' || spawnSync('python3', ['--version']).status !== 0)(
  'guards delayed FFmpeg stderr reads and leaves healthy commands alone',
  async () => {
    const home = await mkdtemp(join(tmpdir(), 'beeline-agy-ffmpeg-pipe-'));
    try {
      await installAntigravityHooks(home);
      const hooks = JSON.parse(await readFile(join(home, '.gemini', 'config', 'hooks.json'), 'utf8'));
      const [{ matcher, hooks: [{ command }] }] = hooks['beeline-ffmpeg-pipe'].PreToolUse;
      expect(matcher).toBe('^run_command$');
      function runHook(CommandLine: string, IsDaemon?: boolean) {
        const result = spawnSync('/bin/bash', ['-c', command], {
          input: JSON.stringify({ cwd: home, toolCall: { args: { CommandLine, IsDaemon } } }),
          encoding: 'utf8',
        });
        expect(result.status).toBe(0);
        return result.stdout ? JSON.parse(result.stdout) : undefined;
      }
      await writeFile(join(home, 'render frames.py'), ffmpegRenderScript);
      expect(runHook("python3 'render frames.py'")).toMatchObject({
        decision: 'deny',
        reason: expect.stringContaining('piped stderr'),
      });
      expect(runHook("python3 'render frames.py'", true)).toBeUndefined();
      await mkdir(join(home, 'renders'));
      await writeFile(join(home, 'renders', 'regular.txt'), '');
      await symlink('regular.txt', join(home, 'renders', 'progress-link.txt'));
      await symlink('/dev/stderr', join(home, 'renders', 'progress.txt'));
      await symlink('renders', join(home, 'linked-renders'));
      await symlink('/dev/stderr', join(home, 'report.log'));
      for (const [options, allowed] of [
        ['"-v", "-8"', true],
        ['"-loglevel", "quiet", "-autorotate", "1"', true],
        ['"-loglevel", "quiet", "-autorotate", "-stats"', false],
        ['"-loglevel", "quiet", "-autorotate", "-progress", "pipe:2"', false],
        ['"-loglevel", "quiet", "-v", "debug"', false],
        ['"-loglevel", "quiet", "-stats"', false],
        ['"-loglevel", "quiet", "-stats", "-nostats"', true],
        ['"-loglevel", "quiet", "-nostats", "-stats"', false],
        ['"-loglevel", "quiet", "-stats", "-progress", "-nostats"', false],
        ['"-loglevel", "quiet", "-progress", "pipe:2"', false],
        ['"-loglevel", "quiet", "-progress", "pipe:02"', false],
        ['"-loglevel", "quiet", "-progress", "/dev/fd/2"', false],
        ['"-loglevel", "quiet", "-progress", "//dev/fd/2"', false],
        ['"-loglevel", "quiet", "-progress", "file:/proc/self/fd/2"', false],
        ['"-loglevel", "quiet", "-progress", "/dev/" + "fd/2"', false],
        ['"-loglevel", "quiet", "-progress", "progress" + ".txt"', true],
        ['"-loglevel", "quiet", "-progress", "linked-renders/progress" + ".txt"', false],
        ['"-loglevel", "quiet", "-progress", "linked-renders/progress-link" + ".txt"', true],
        ['"-loglevel", "quiet", "-progress", "file:linked-renders/progress.txt"', false],
        ['"-loglevel", "quiet", "-progress", output_path', false],
        ['"-loglevel", "quiet", "-vstats_file", "renders/progress.txt"', false],
        ['"-loglevel", "quiet", "-vstats_file", "renders/progress-link.txt"', true],
        ['"-loglevel", "quiet", "-report", "-stats"', false],
      ] as const) {
        await writeFile(join(home, 'logging.py'), ffmpegRenderScript.replace('"-loglevel", "debug"', options));
        expect.soft(runHook('python3 logging.py')?.decision, options).toBe(allowed ? undefined : 'deny');
      }
      const quietScript = ffmpegRenderScript.replace('"debug"', '"quiet"');
      for (const [options, allowed] of [
        ['"-autoscale", "1"', true],
        ['"-stats", "-passlogfile", "-no" + "stats"', false],
        ['"-metadata:s:v", "-stats"', true],
        ['"-stats", "-passlogfile:v:0", "-nostats"', false],
        ['"-nostats", "-vstats_file", "-sta" + "ts"', true],
      ] as const) {
        await writeFile(join(home, 'logging.py'), quietScript.replace('"-i", "-",', `"-i", "-", ${options},`));
        expect.soft(runHook('python3 logging.py')?.decision, options).toBe(allowed ? undefined : 'deny');
      }
      await writeFile(join(home, 'logging.py'), quietScript
        .replace('"quiet"', '"quiet", "-progress", "progress" + ".txt"')
        .replace('stdin=subprocess.PIPE', 'cwd="renders", stdin=subprocess.PIPE'));
      expect.soft(runHook('python3 logging.py')?.decision).toBe('deny');

      await writeFile(join(home, 'logging.py'), quietScript
        .replace('"quiet"', '"quiet", "-report"')
        .replace('stdin=subprocess.PIPE', 'env={"FFREPORT": "level=48:file=report" + ".log"}, stdin=subprocess.PIPE'));
      expect.soft(runHook('python3 logging.py')?.decision).toBe('deny');
      await writeFile(join(home, 'safe.py'), ffmpegRenderScript.replace(
        'stderr=subprocess.PIPE', 'stderr=subprocess.DEVNULL',
      ));
      expect(runHook('python3 safe.py')).toBeUndefined();
      await writeFile(join(home, 'file-input.py'), ffmpegRenderScript.replace(
        '"-i", "-"', '"-i", "input.mp4"',
      ));
      expect(runHook('python3 file-input.py')).toBeUndefined();
      expect(runHook('make render')).toBeUndefined();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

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
      result: {
        outcome: { outcome: 'selected', optionId },
        ...(optionId === 'deny'
          ? { _meta: { beeline: { reason: ANTIGRAVITY_WAIT_INSTRUCTION } } }
          : {}),
      },
    });
  },
);
