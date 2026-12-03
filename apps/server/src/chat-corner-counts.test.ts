import { describe, it, expect } from 'vitest';
import { chatCornerCounts } from './chat-corner-counts.js';
import { threadWorkState, type CornerLifecycleView } from '@beeline/api-contract/phone';
import type { CornerMachine } from './corner-machine.js';
/** A corner row as the read selects it; its state is the stored machine. */
const row = (
  lifecycle: Partial<CornerLifecycleView> = {},
  machine: CornerMachine = { state: 'idle' },
) => ({
  id: 'corner',
  name: 'Corner',
  parent_id: 'room',
  archived_at: null,
  machine,
  lifecycle: { lifecycle: 'open', checks: 'unknown', ...lifecycle } as CornerLifecycleView,
  running_turn_at: machine.state === 'working' ? new Date() : null,
});
const working: CornerMachine = { state: 'working' };
const waiting: CornerMachine = { state: 'waiting' };
describe('chat corner counts', () => {
  it('marks a waiting corner Needs you only for the person it waits on', () => {
    const waitingOn = (personId: string) => ({
      ...row({ reason: 'question' }, waiting),
      id: personId,
      blocking: true,
      waiting_item_id: 'question',
      waiting_reason: 'question' as const,
      waiting_kind: 'message' as const,
      waiting_person_id: personId,
    });
    const result = chatCornerCounts([waitingOn('viewer'), waitingOn('someone-else')], 'viewer');
    expect(
      result.get('room')?.openCorners.map((corner) => [corner.id, corner.state, threadWorkState(corner, 'viewer')]),
    ).toEqual([
      ['viewer', 'waiting', 'needs-you'],
      ['someone-else', 'waiting', 'in-progress'],
    ]);
  });
  it('counts canonical waiting separately from working and review', () => {
    const result = chatCornerCounts(
      [
        {
          ...row({ reason: 'question' }, waiting),
          blocking: true,
          waiting_item_id: 'question',
          waiting_reason: 'question' as const,
          waiting_kind: 'message' as const,
        },
        {
          ...row({ reason: 'failed' }, waiting),
          blocking: true,
          waiting_item_id: 'question',
          waiting_reason: 'question' as const,
          waiting_kind: 'message' as const,
        },
        row({}, working),
        {
          ...row({
            checks: 'pending',
            pr: { url: 'https://github.com/example/repo/pull/1', number: 1 },
          } as any, { state: 'review', phase: 'checks' }),
        },
      ],
      'viewer',
    );
    expect(result.get('room')).toMatchObject({ cornerCount: 4, waitingCornerCount: 2 });
    expect(result.get('room')?.openCorners.map((corner) => corner.state)).toEqual([
      'waiting',
      'waiting',
      'working',
      'review',
    ]);
  });
  it('projects only active corner machine rows: excludes Backlog threads and ignores planted stored state', () => {
    const result = chatCornerCounts(
      [
        row({}, { state: 'idle', reason: 'backlog', backlog: true }),
        // The retired second store, planted: it cannot move the row.
        { ...row({}, working), work_state: 'done' } as ReturnType<typeof row>,
        row(),
      ],
      'viewer',
    );
    const summary = result.get('room');
    const corners = summary?.openCorners ?? [];
    expect(summary?.cornerCount).toBe(2);
    expect(corners.map((corner) => [corner.state, corner.reason])).toEqual([
      ['working', undefined],
      ['idle', undefined],
    ]);
    expect(corners.some((corner) => 'workState' in corner)).toBe(false);
  });
  it('marks corners the viewer follows or that owe them something', () => {
    const result = chatCornerCounts(
      [
        { ...row(), follows_viewer: true },
        { ...row({}, working), follows_viewer: true },
        {
          ...row({}, waiting),
          blocking: true,
          waiting_item_id: 'question',
          waiting_reason: 'question' as const,
          waiting_kind: 'message' as const,
          owed_viewer: true,
        },
        row({ reason: 'question' }),
      ],
      'viewer',
    );
    expect(result.get('room')?.openCorners.map((corner) => corner.mine)).toEqual([
      true,
      true,
      true,
      undefined,
    ]);
  });
  it('marks a corner the viewer commissioned as Mine through its follow row', () => {
    const result = chatCornerCounts([{ ...row(), follows_viewer: true }, row()], 'viewer');
    expect(result.get('room')?.openCorners.map((corner) => corner.mine)).toEqual([true, undefined]);
    expect(result.get('room')?.mineCornerCount).toBe(1);
  });
  it('lists every Mine corner, fills to eight with the newest others, and counts exactly', () => {
    const corners = (prefix: string, length: number, mine: boolean) =>
      Array.from({ length }, (_, index) => ({
        ...row(),
        id: `${prefix}-${index}`,
        follows_viewer: mine,
      }));
    const few = chatCornerCounts(
      [...corners('other', 10, false), ...corners('mine', 3, true)],
      'viewer',
    ).get('room');
    expect(few?.openCorners.map((corner) => corner.id)).toEqual([
      'other-0',
      'other-1',
      'other-2',
      'other-3',
      'other-4',
      'mine-0',
      'mine-1',
      'mine-2',
    ]);
    expect(few).toMatchObject({ cornerCount: 13, mineCornerCount: 3 });
    const many = chatCornerCounts(
      [...corners('other', 2, false), ...corners('mine', 9, true)],
      'viewer',
    ).get('room');
    expect(many?.openCorners.map((corner) => corner.id)).toEqual(
      Array.from({ length: 9 }, (_, index) => `mine-${index}`),
    );
    expect(many).toMatchObject({ cornerCount: 11, mineCornerCount: 9 });
  });
  it('retains every blocked thread even beyond the normal preview and without Mine', () => {
    const blocked = Array.from({ length: 12 }, (_, i) => ({
      ...row({}, waiting),
      id: `blocked-${i}`,
      blocking: true,
      waiting_item_id: `question-${i}`,
      waiting_reason: 'question' as const,
      waiting_kind: 'message' as const,
    }));
    const result = chatCornerCounts(
      [
        ...Array.from({ length: 10 }, (_, i) => ({ ...row({}, working), id: `working-${i}` })),
        ...blocked,
      ],
      'viewer',
    ).get('room');
    expect(result?.cornerCount).toBe(22);
    expect(result?.openCorners.filter((c) => c.state === 'waiting').map((c) => c.id)).toEqual(
      blocked.map((c) => c.id),
    );
  });
  it('reads idle with nothing owed and flags only unseen asks for the viewer', () => {
    const result = chatCornerCounts(
      [
        { ...row(), follows_viewer: true, owed_viewer: false, attention: false },
        {
          ...row({}, waiting),
          blocking: true,
          waiting_item_id: 'question',
          waiting_reason: 'question' as const,
          waiting_kind: 'message' as const,
          owed_viewer: true,
          attention: true,
        },
        {
          ...row({}, waiting),
          blocking: true,
          waiting_item_id: 'question',
          waiting_reason: 'question' as const,
          waiting_kind: 'message' as const,
          owed_viewer: true,
          attention: false,
        },
        {
          ...row({}, working),
          blocking: true,
          waiting_item_id: 'question',
          waiting_reason: 'question' as const,
          waiting_kind: 'message' as const,
          owed_viewer: true,
          attention: true,
        },
      ],
      'viewer',
    );
    expect(result.get('room')).toMatchObject({ cornerCount: 4, waitingCornerCount: 2 });
    expect(
      result.get('room')?.openCorners.map(({ state, mine, attention }) => [state, mine, attention]),
    ).toEqual([
      ['idle', true, undefined],
      ['waiting', true, true],
      ['waiting', true, undefined],
      ['working', true, undefined],
    ]);
  });
  it("stamps only the viewer's waiting corners with when they handed back", () => {
    const at = new Date('2026-09-29T12:00:00Z');
    const result = chatCornerCounts(
      [
        {
          ...row({}, waiting),
          blocking: true,
          waiting_item_id: 'question',
          waiting_reason: 'question' as const,
          waiting_kind: 'message' as const,
          follows_viewer: true,
          latest_created_at: at,
        },
        { ...row({}, working), follows_viewer: true, latest_created_at: at },
        { ...row(), latest_created_at: at },
      ],
      'viewer',
    );
    expect(result.get('room')?.openCorners.map((corner) => corner.waitingSince)).toEqual([
      at.getTime() / 1000,
      undefined,
      undefined,
    ]);
  });
  it('stamps every corner with when it last spoke', () => {
    const at = new Date('2026-09-29T12:00:00Z');
    const result = chatCornerCounts(
      [
        {
          ...row({}, waiting),
          blocking: true,
          waiting_item_id: 'question',
          waiting_reason: 'question' as const,
          waiting_kind: 'message' as const,
          follows_viewer: true,
          latest_created_at: at,
        },
        { ...row({}, working), latest_created_at: at },
        { ...row(), latest_created_at: null },
      ],
      'viewer',
    );
    expect(result.get('room')?.openCorners.map((corner) => corner.lastActivityAt)).toEqual([
      at.getTime() / 1000,
      at.getTime() / 1000,
      undefined,
    ]);
  });
  it('lists only corners whose machine is open', () => {
    expect(
      chatCornerCounts(
        [
          row({ lifecycle: 'done' }, { state: 'archived', outcome: 'closed' }),
          row({ outcome: 'landed' }, { state: 'archived', outcome: 'landed' }),
          { ...row(), parent_id: 'another' },
        ],
        'viewer',
      ),
    ).toEqual(
      new Map([
        [
          'another',
          {
            cornerCount: 1,
            waitingCornerCount: 0,
            mineCornerCount: 0,
            openCorners: [
              {
                id: 'corner',
                name: 'Corner',
                state: 'idle',
              },
            ],
          },
        ],
      ]),
    );
  });
});

it.each([false, true])('projects a working machine when running is %s', (running) => {
  const counts = chatCornerCounts([{
    ...row({}, working),
    running_turn_at: running ? new Date() : null,
    working_agent_name: running ? 'Ruby' : null,
  }], 'viewer');
  const corner = counts.get('room')?.openCorners[0];
  expect(corner?.state).toBe(running ? 'working' : 'idle');
  expect(corner?.workingAgentName).toBe(running ? 'Ruby' : undefined);
});
