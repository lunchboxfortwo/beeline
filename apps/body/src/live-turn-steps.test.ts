import { expect, it, vi } from 'vitest';
import { agentTurnSteps, asyncTaskCall, finalAgentMessageText, toolCallEntries } from './acp.js';
import { LiveTurnSteps } from './live-turn-steps.js';
import type { DaemonApiClient } from './daemon-api-client.js';
import { ActiveToolSteps } from './active-tool-step.js';

it('tracks overlapping calls in one generation and emits only the selected room-safe step', () => {
  const turn = { agentId: 'agent', roomId: 'room', requestId: 'turn', activityGeneration: 'first' };
  const publish = vi.fn();
  const tracker = new ActiveToolSteps(turn, publish);
  const build = { id: 'build', kind: 'build', status: 'in_progress', rawInput: { secret: 'planted' } };
  const read = { id: 'read', kind: 'read', status: 'in_progress' };
  tracker.accept(build);
  tracker.accept(read);
  tracker.accept({ ...read, status: 'completed' });
  expect(publish).toHaveBeenCalledTimes(1);
  const id = publish.mock.calls[0]![0].id;
  expect(publish).toHaveBeenLastCalledWith({ id, kind: 'build' });
  tracker.accept({ ...build, rawOutput: 'planted' });
  expect(publish).toHaveBeenCalledTimes(1);
  tracker.accept(build, 50);
  expect(publish).toHaveBeenLastCalledWith({ id, kind: 'build', progress: 50 });
  tracker.accept({ ...build, status: 'completed', rawOutput: { exitCode: 1 } });
  expect(publish).toHaveBeenLastCalledWith({ id, kind: 'build', outcome: 'failure' });
  tracker.accept(build);
  expect(publish).toHaveBeenCalledTimes(3);
  const next = new ActiveToolSteps({ ...turn, activityGeneration: 'second' }, publish);
  next.accept(build);
  expect(publish.mock.calls.at(-1)![0].id).not.toBe(id);
  expect(JSON.stringify(publish.mock.calls)).not.toContain('planted');
});

it('publishes each completed step before the prompt returns and omits it from the final history', async () => {
  const execute = vi.fn().mockResolvedValue({});
  const stream = new LiveTurnSteps({ execute } as unknown as DaemonApiClient, {
    agentId: 'agent',
    roomId: 'room',
    requestId: 'turn',
    invocationId: 'run',
  });
  const first = { id: 'one', title: 'Read source', status: 'in_progress' };
  stream.onToolCalls([first]);
  await Promise.resolve();
  expect(execute).not.toHaveBeenCalled();
  const done = { ...first, status: 'completed', content: 'source text' };
  stream.onToolCalls([done]);
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  expect(execute).toHaveBeenCalledWith(
    'postAgentActivity',
    expect.objectContaining({
      cornerActivityKey: expect.stringMatching(/^[a-f0-9]{64}$/),
      activity: [expect.objectContaining({ title: 'Read source', status: 'completed' })],
    }),
  );
  stream.onToolCalls([done, { id: 'two', title: 'Run checks', status: 'failed' }]);
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
  stream.onToolCalls([done]);
  expect(
    await stream.remaining([
      { kind: 'tool', call: done },
      { kind: 'note', text: 'Summary' },
    ]),
  ).toEqual([{ kind: 'note', text: 'Summary' }]);
  expect(execute).toHaveBeenCalledTimes(2);
});

it('carries the redacted command of a running command step, and withholds it on credential paths', () => {
  const turn = { agentId: 'agent', roomId: 'room', requestId: 'turn', activityGeneration: 'first' };
  const publish = vi.fn();
  const tracker = new ActiveToolSteps(turn, publish);
  const bash = { id: 'bash', kind: 'execute', status: 'in_progress', rawInput: { command: 'npm test -- --run' } };
  tracker.accept(bash);
  const id = publish.mock.calls[0]![0].id;
  expect(publish).toHaveBeenLastCalledWith({ id, kind: 'command', command: 'npm test -- --run' });
  tracker.accept({ ...bash, status: 'completed' });
  expect(publish).toHaveBeenLastCalledWith({ id, kind: 'command', command: 'npm test -- --run', outcome: 'success' });
  const secret = new ActiveToolSteps({ ...turn, activityGeneration: 'second' }, publish);
  secret.accept({ id: 'cat', kind: 'execute', status: 'in_progress', rawInput: { command: 'cat ~/.aws/credentials' } });
  expect(publish.mock.calls.at(-1)![0]).not.toHaveProperty('command');
  const token = new ActiveToolSteps({ ...turn, activityGeneration: 'third' }, publish);
  token.accept({ id: 'curl', kind: 'execute', status: 'in_progress', rawInput: { command: 'curl -H "Authorization: Bearer sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789"' } });
  expect(JSON.stringify(publish.mock.calls.at(-1))).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789');
});

it('retains a failed live write in the final history', async () => {
  const execute = vi.fn().mockRejectedValue(new Error('disconnected'));
  const stream = new LiveTurnSteps({ execute } as unknown as DaemonApiClient, {
    agentId: 'agent',
    roomId: 'room',
    requestId: 'turn',
    invocationId: 'run',
  });
  const call = { id: 'one', title: 'Read', status: 'completed' };
  stream.onToolCalls([call]);
  expect(await stream.remaining([{ kind: 'tool', call }])).toEqual([{ kind: 'tool', call }]);
});


it('keeps a background completion and a later tool visible when their snapshot positions overlap', async () => {
  const ledger = new Map<string, unknown>();
  const execute = vi.fn(async (_name, input) => {
    if (ledger.has(input.cornerActivityKey)) throw new Error('activity key already exists');
    ledger.set(input.cornerActivityKey, input.activity);
    return {};
  });
  const stream = new LiveTurnSteps({ execute } as unknown as DaemonApiClient, {
    agentId: 'agent', roomId: 'room', requestId: 'turn', invocationId: 'run',
  });
  const first = { id: 'first', title: 'Start build', status: 'completed' };
  const background = asyncTaskCall({ sessionUpdate: 'async_task_state_update',
    asyncTaskId: 'build', name: 'Build finished', state: 'completed' })!;
  stream.onToolCalls([first, background]);
  await stream.remaining([]);
  const later = { id: 'later', title: 'Read build output', status: 'completed' };
  // ACP lists ordinary calls before background tasks, so the task moves right.
  stream.onToolCalls([first, later, background]);
  await stream.remaining([]);
  expect([...ledger.values()]).toEqual([
    [expect.objectContaining({ title: 'Start build', status: 'completed' })],
    [expect.objectContaining({ title: 'Build finished', status: 'completed' })],
    [expect.objectContaining({ title: 'Read build output', status: 'completed' })],
  ]);
  expect(await stream.remaining([{ kind: 'tool', call: later }])).toEqual([]);
  expect(execute).toHaveBeenCalledTimes(3);
});

it('publishes a result without terminal status as completed and deduplicates its later completed update', async () => {
  const execute = vi.fn().mockResolvedValue({});
  const stream = new LiveTurnSteps({ execute } as unknown as DaemonApiClient, {
    agentId: 'agent', roomId: 'room', requestId: 'turn', invocationId: 'run',
  });
  const updates = [
    { sessionId: 'session', update: { sessionUpdate: 'tool_call', toolCallId: 'read', title: 'Read', status: 'in_progress' } },
    { sessionId: 'session', update: { sessionUpdate: 'tool_result', toolCallId: 'read', content: 'File contents' } },
  ];
  stream.onToolCalls(toolCallEntries(updates));
  await stream.remaining([]);
  expect(execute).toHaveBeenCalledWith('postAgentActivity', expect.objectContaining({
    activity: [expect.objectContaining({ status: 'completed', output: 'File contents' })],
  }));
  const done = toolCallEntries([...updates, { sessionId: 'session', update: {
    sessionUpdate: 'tool_call_update', toolCallId: 'read', status: 'completed',
  } }]);
  stream.onToolCalls(done);
  expect(await stream.remaining(done.map(call => ({ kind: 'tool', call })))).toEqual([]);
  expect(execute).toHaveBeenCalledTimes(1);
});

it('keeps interleaved call openings and notes in order when a result follows the reply', () => {
  const updates = [
    { sessionUpdate: 'agent_message_chunk', content: 'Checking the inputs.' },
    { sessionUpdate: 'tool_call', name: 'fetch_credential' },
    { sessionUpdate: 'tool_result', content: 'synthetic credential output' },
    { sessionUpdate: 'tool_call', toolCallId: 'read', title: 'Read' },
    { sessionUpdate: 'agent_message_chunk', content: 'Checking the build.' },
    { sessionUpdate: 'tool_call_update', title: 'Build', status: 'in_progress' },
    { sessionUpdate: 'tool_result', content: 'Build passed' },
    { sessionUpdate: 'agent_message_chunk', content: 'The build passed.' },
    { sessionUpdate: 'tool_result', toolCallId: 'read', content: 'Inputs read' },
  ].map(update => ({ sessionId: 'session', update }));

  expect(finalAgentMessageText(updates)).toBe('The build passed.');
  expect(agentTurnSteps(updates)).toEqual([
    { kind: 'note', text: 'Checking the inputs.' },
    { kind: 'tool', call: { id: 'anonymous-0', name: 'fetch_credential', content: '[REDACTED]', resultReceived: true } },
    { kind: 'tool', call: { id: 'read', title: 'Read', content: 'Inputs read', resultReceived: true } },
    { kind: 'note', text: 'Checking the build.' },
    { kind: 'tool', call: { id: 'anonymous-1', title: 'Build', status: 'in_progress', content: 'Build passed', resultReceived: true } },
  ]);

  const readPayload = vi.fn(() => 'Unseen tool output');
  expect(finalAgentMessageText([...updates, { sessionId: 'session', update: {
    sessionUpdate: 'tool_result',
    toolCallId: 'unseen',
    get rawOutput() { return readPayload(); },
  } }])).toBe('');
  expect(readPayload).not.toHaveBeenCalled();
});

it('defaults async_task_progress without state to in_progress and preserves stopped reason', () => {
  expect(
    asyncTaskCall({
      sessionUpdate: 'async_task_progress',
      asyncTaskId: 'bg-1',
      description: 'Run integration suite',
      output: 'Running 4 of 12',
    }),
  ).toEqual({
    id: 'async:bg-1',
    title: 'Run integration suite',
    status: 'in_progress',
    rawOutput: { output: 'Running 4 of 12' },
  });

  expect(
    asyncTaskCall({
      sessionUpdate: 'async_task_state_update',
      asyncTaskId: 'bg-1',
      state: 'stopped',
    }),
  ).toEqual({
    id: 'async:bg-1',
    status: 'failed',
    rawOutput: { error: 'Stopped (background task)' },
  });
});

it('projects ACP plan session updates into agentTurnSteps', () => {
  const steps = agentTurnSteps([
    {
      sessionUpdate: 'plan',
      entries: [],
      items: [{ step: 'Ignored fallback' }],
    },
    { sessionUpdate: 'tool_call', toolCallId: 'read', title: 'Read' },
    { sessionUpdate: 'plan', entries: [{ content: 'Draft plan' }] },
    { sessionUpdate: 'tool_call', toolCallId: 'check', title: 'Check' },
    {
      sessionUpdate: 'plan',
      objective: '  Ship checklist  ',
      items: [
        null,
        'invalid',
        { status: 'done' },
        { content: ' Audit wire guards ', step: 'Ignored step', status: 'COMPLETED' },
        { content: ' ', step: ' Update ToolOutputSheet ', title: 'Ignored title', status: 'IN_PROGRESS' },
        { step: '', title: ' Review ', status: 'In-Progress' },
        { title: 'Run checks', status: 'Working' },
        { title: 'Build', status: 'DONE' },
        { title: 'Ship', status: 'blocked' },
      ],
    },
    { sessionUpdate: 'plan', entries: [{ content: '  ' }] },
  ].map(update => ({ sessionId: 's1', update })));
  expect(steps).toEqual([
    { kind: 'tool', call: { id: 'read', title: 'Read' } },
    {
      kind: 'tool',
      call: {
        id: 'acp-plan',
        name: 'plan',
        title: 'Updated plan',
        kind: 'plan',
        status: 'completed',
        rawInput: {
          objective: 'Ship checklist',
          items: [
            { step: 'Audit wire guards', status: 'completed' },
            { step: 'Update ToolOutputSheet', status: 'in_progress' },
            { step: 'Review', status: 'in_progress' },
            { step: 'Run checks', status: 'in_progress' },
            { step: 'Build', status: 'completed' },
            { step: 'Ship', status: 'pending' },
          ],
        },
      },
    },
    { kind: 'tool', call: { id: 'check', title: 'Check' } },
  ]);
});
