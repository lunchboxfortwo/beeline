import { describe, expect, it } from 'vitest';
import {
  ACTIVE_TOOL_COMMAND_MAX,
  applyLiveOverlay,
  readActiveToolStep,
  visibleLiveOverlays,
  type LiveOverlay,
} from './helper-overlay.js';
import type { RoomViewAgentTurn, RoomViewMessage } from './phone-types.js';

describe('readActiveToolStep', () => {
  const id = 'a'.repeat(64);
  it('keeps a bounded command and drops other extra fields', () => {
    expect(readActiveToolStep({ id, kind: 'command', command: 'npm test', stdout: 'planted' }))
      .toEqual({ id, kind: 'command', command: 'npm test' });
  });
  it.each([['', 'empty'], [' ', 'blank'], ['x'.repeat(ACTIVE_TOOL_COMMAND_MAX + 1), 'too long'], [7, 'not text']])(
    'rejects a %s command (%s)',
    (command) => expect(readActiveToolStep({ id, kind: 'command', command })).toBeUndefined(),
  );
});

describe('live overlay helpers', () => {
  const agent = 'a'.repeat(64);
  const draft = (overrides: Partial<Extract<LiveOverlay, { kind: 'draft' }>> = {}): Extract<LiveOverlay, { kind: 'draft' }> => ({
    kind: 'draft',
    key: `draft:${agent}:turn`,
    stableId: `live-turn:${agent}:turn`,
    agentPubkey: agent,
    requestId: 'turn',
    text: 'The command is finished.',
    closed: false,
    createdAt: 1,
    ...overrides,
  });

  it('THREAD-DRAFT-1: a saved tool row does not settle the viewer’s public draft', () => {
    const active = draft();
    const tool = { author: { pubkey: agent }, requestId: 'turn', presentation: 'activity' } as RoomViewMessage;
    expect(visibleLiveOverlays([active], [tool])).toEqual([active]);
    expect(visibleLiveOverlays([active], [tool, { ...tool, presentation: 'message' }])).toEqual([]);
  });

  it('hides drafts whose turn completed without a message, while keeping failed turns visible', () => {
    const active = draft();
    const failed = { agentPubkey: agent, requestId: 'turn', status: 'failed' } as RoomViewAgentTurn;
    const complete = { agentPubkey: agent, requestId: 'turn', status: 'complete' } as RoomViewAgentTurn;
    expect(visibleLiveOverlays([active], [], [failed])).toEqual([active]);
    expect(visibleLiveOverlays([active], [], [complete])).toEqual([]);
  });

  it('updates a draft in place, preserves its start timestamp, and keeps settled text on retract', () => {
    const first = applyLiveOverlay([], draft({ text: 'First', createdAt: 10 }));
    const updated = applyLiveOverlay(first, draft({ text: 'First second', createdAt: 15 }));
    expect(updated).toEqual([draft({ text: 'First second', createdAt: 10 })]);
    const retracted = applyLiveOverlay(updated, draft({ text: undefined, closed: true, createdAt: 20 }));
    expect(retracted).toEqual([draft({ text: 'First second', closed: true, createdAt: 10 })]);
    const emptyRetract = applyLiveOverlay([], draft({ text: undefined, closed: true, createdAt: 20 }));
    expect(emptyRetract).toEqual([]);
  });
});
