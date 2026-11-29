import { describe, expect, it } from 'vitest';
import type { WorkItemView } from '@beeline/api-contract/phone';
import {
  IDLE,
  applyPendingMoves,
  dragReducer,
  dropTarget,
  edgeAutoScrollDelta,
  grabOffset,
  hitSection,
  landingIndex,
  measureWindowRect,
  prunePendingMoves,
  shouldPinSlot,
  type DragState,
} from './work-board-dnd';

const viewport = { x: 0, y: 100, width: 390, height: 600 };

describe('drag state machine', () => {
  it('picks up, follows the section under the card, and drops only on another section', () => {
    let state: DragState = dragReducer(IDLE, { type: 'pick', id: 't1', from: 'backlog', source: 'touch' });
    expect(state).toEqual({ phase: 'dragging', id: 't1', from: 'backlog', over: null, source: 'touch' });
    expect(dropTarget(state)).toBeNull();
    state = dragReducer(state, { type: 'over', section: 'backlog' });
    expect(dropTarget(state)).toBeNull();
    state = dragReducer(state, { type: 'over', section: 'done' });
    expect(dropTarget(state)).toBe('done');
    // A second pick while one is held is ignored.
    expect(dragReducer(state, { type: 'pick', id: 't2', from: 'done', source: 'mouse' })).toBe(state);
    // Unchanged hover keeps the same object, so the board does not re-render.
    expect(dragReducer(state, { type: 'over', section: 'done' })).toBe(state);
    expect(dragReducer(state, { type: 'end' })).toBe(IDLE);
  });

  it('steps through sections with the keyboard and stops at either end', () => {
    let state = dragReducer(IDLE, { type: 'pick', id: 't1', from: 'progress', source: 'keyboard' });
    expect(state).toMatchObject({ over: 'progress' });
    state = dragReducer(state, { type: 'step', delta: -1 });
    expect(state).toMatchObject({ over: 'progress' });
    state = dragReducer(state, { type: 'step', delta: 1 });
    state = dragReducer(state, { type: 'step', delta: 1 });
    expect(dropTarget(state)).toBe('done');
    expect(dragReducer(state, { type: 'step', delta: 1 })).toBe(state);
    expect(dragReducer(IDLE, { type: 'step', delta: 1 })).toBe(IDLE);
  });
});

describe('hit testing', () => {
  const rows = {
    progress: { x: 0, y: 120, width: 390, height: 100 },
    backlog: { x: 0, y: 220, width: 390, height: 900 },
    done: { x: 0, y: 1120, width: 390, height: 56 },
  };

  it('finds the section under a phone finger, and nothing outside the visible list', () => {
    expect(hitSection(rows, viewport, { x: 200, y: 150 }, false)).toBe('progress');
    expect(hitSection(rows, viewport, { x: 200, y: 600 }, false)).toBe('backlog');
    // Backlog continues below the visible list, but a point there is off the list.
    expect(hitSection(rows, viewport, { x: 200, y: 800 }, false)).toBeNull();
    expect(hitSection(rows, null, { x: 200, y: 150 }, false)).toBeNull();
  });

  it('matches desktop columns by their horizontal band', () => {
    const columns = {
      progress: { x: 320, y: 120, width: 260, height: 80 },
      backlog: { x: 596, y: 120, width: 260, height: 400 },
      done: { x: 872, y: 120, width: 260, height: 40 },
    };
    const desk = { x: 0, y: 60, width: 1440, height: 840 };
    expect(hitSection(columns, desk, { x: 400, y: 700 }, true)).toBe('progress');
    expect(hitSection(columns, desk, { x: 900, y: 300 }, true)).toBe('done');
    expect(hitSection(columns, desk, { x: 100, y: 300 }, true)).toBeNull();
  });

  it('pins the slot only while the name is above the list and the section still fills the pin', () => {
    const head = { x: 0, y: -380, width: 390, height: 44 };
    expect(shouldPinSlot(head, { x: 0, y: -392, width: 390, height: 1200 }, viewport)).toBe(true);
    expect(shouldPinSlot({ ...head, y: 140 }, { x: 0, y: 128, width: 390, height: 600 }, viewport)).toBe(false);
    // The section's end is about to leave the top: no pin over the next section.
    expect(shouldPinSlot(head, { x: 0, y: -392, width: 390, height: 540 }, viewport)).toBe(false);
  });

  it('holds the lifted copy at the grab point for a mouse and above the finger for touch', () => {
    const row = { x: 0, y: 300, width: 390, height: 44 };
    expect(grabOffset('mouse', { x: 30, y: 310 }, row)).toEqual({ x: 30, y: 10 });
    expect(grabOffset('touch', { x: 30, y: 310 }, row)).toEqual({ x: 30, y: 56 });
  });

  it('auto-scrolls near either edge only', () => {
    expect(edgeAutoScrollDelta({ pageY: 690, viewport })).toBeGreaterThan(0);
    expect(edgeAutoScrollDelta({ pageY: 105, viewport })).toBeLessThan(0);
    expect(edgeAutoScrollDelta({ pageY: 400, viewport })).toBe(0);
  });

  it('measures web elements and native views alike', () => {
    const seen: unknown[] = [];
    measureWindowRect({ getBoundingClientRect: () => ({ left: 1, top: 2, width: 3, height: 4 }) }, (r) => seen.push(r));
    measureWindowRect({ measureInWindow: (cb: any) => cb(5, 6, 7, 8) }, (r) => seen.push(r));
    measureWindowRect({ measureInWindow: (cb: any) => cb(0, 0, 0, 0) }, (r) => seen.push(r));
    measureWindowRect(null, (r) => seen.push(r));
    expect(seen).toEqual([{ x: 1, y: 2, width: 3, height: 4 }, { x: 5, y: 6, width: 7, height: 8 }]);
  });

  it('measures native views in page coordinates, the frame of the gesture pointer', () => {
    // Android measureInWindow omits the status bar; page coordinates include it, like absoluteY.
    const seen: unknown[] = [];
    const view = {
      measure: (cb: any) => cb(0, 10, 390, 44, 0, 188),
      measureInWindow: (cb: any) => cb(0, 52, 390, 44),
    };
    measureWindowRect(view, (r) => seen.push(r));
    expect(seen).toEqual([{ x: 0, y: 188, width: 390, height: 44 }]);
  });
});

describe('landing place', () => {
  const task = (id: string, state: WorkItemView['state'], updatedAt: number, idle = false) =>
    ({ id, state, updatedAt, idle, title: id }) as unknown as WorkItemView;

  it('lands a moved task first among live tasks, as the server lists the newest change first', () => {
    const list = [task('a', 'backlog', 50), task('b', 'backlog', 40)];
    expect(landingIndex(list, task('m', 'in-progress', 1), 100)).toBe(0);
    const progress = [task('live', 'in-progress', 50), task('quiet', 'in-progress', 60, true)];
    expect(landingIndex(progress, task('m', 'backlog', 1, true), 100)).toBe(1);
  });

  it('shows a pending move in its new section at once, then defers to the board', () => {
    const ask = { ...task('ask', 'needs-you', 10), ask: { messageId: 'ask' } } as unknown as WorkItemView;
    const items = [ask, task('a', 'backlog', 50), task('b', 'backlog', 40), task('m', 'in-progress', 1)];
    const pending = { m: { to: 'backlog' as const, at: 100, settled: false } };
    const shown = applyPendingMoves(items, pending);
    expect(shown.map((item) => item.id)).toEqual(['ask', 'm', 'a', 'b']);
    expect(shown[1]).toMatchObject({ state: 'backlog', updatedAt: 100 });
    expect(applyPendingMoves(items, {})).toBe(items);
    // Still pending until the board shows it.
    expect(prunePendingMoves(items, pending, true)).toEqual(pending);
    expect(prunePendingMoves([task('m', 'backlog', 100)], pending, false)).toEqual({});
    // A settled move ends with the next board, whatever it shows.
    expect(prunePendingMoves(items, { m: { ...pending.m, settled: true } }, true)).toEqual({});
    expect(prunePendingMoves(items, { m: { ...pending.m, settled: true } }, false)).toEqual({ m: { ...pending.m, settled: true } });
    expect(prunePendingMoves([], pending, false)).toEqual({});
  });
});
