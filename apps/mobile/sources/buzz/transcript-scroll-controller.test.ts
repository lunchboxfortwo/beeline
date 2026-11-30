import { expect, it, vi } from 'vitest';
import { createTranscriptScrollController, desktopTranscriptList, phoneTranscriptList, type TranscriptScrollList } from './transcript-scroll-controller';

function transcript(order: 'newest-first' | 'oldest-first' = 'newest-first', adapter?: TranscriptScrollList) {
  const rows = ['live', 'unread', 'read'].map(id => ({ id }));
  if (order === 'oldest-first') rows.reverse();
  const list = { ...adapter, toRow: vi.fn<TranscriptScrollList['toRow']>(adapter?.toRow ?? (() => true)),
    toNewest: vi.fn(), toOffset: vi.fn(), toEstimatedRow: vi.fn(), shiftBy: vi.fn() };
  const frames: Array<() => void> = [];
  const controller = createTranscriptScrollController({
    list: () => list, rows: () => rows,
    rowIndex: (target, candidates) => candidates.findIndex(row => row.id === target.messageId),
    schedule: work => frames.push(work), holdsLanding: () => true,
  });
  return { rows, list, controller, flush: () => frames.splice(0).forEach(work => work()) };
}

it.each(['newest-first', 'oldest-first'] as const)('aligns the first unread boundary row directly at top without detouring to the preceding read row (%s)', order => {
  const { controller, rows, list, flush } = transcript(order);
  controller.observeVisibleRows(rows);
  controller.request({ kind: 'firstUnread', messageId: 'unread' });
  expect(controller.isLanding()).toBe(true);
  expect(controller.isPinnedToTail()).toBe(false);
  flush();
  expect(list.toRow).toHaveBeenCalledExactlyOnceWith(1, 'unread', 'top');
  expect(controller.isLanding()).toBe(true);
  controller.observeVisibleRows(rows);
  controller.observeTailPinned(true);
  controller.follow();
  flush();
  expect(controller.isHoldingLanding()).toBe(true);
  expect(list.toNewest).not.toHaveBeenCalled();
});

function phone(viewport: number, content: number, offset: { current: number },
  layouts: Record<string, { y: number; height: number }>) {
  const native = { scrollToIndex: vi.fn(), scrollToOffset: vi.fn() };
  return {
    native,
    adapter: phoneTranscriptList(() => native, id => Boolean(layouts[id]), () => offset, {
      row: id => layouts[id], viewportHeight: () => viewport, contentHeight: () => content,
    }),
  };
}

it('holds a short unread transcript when a clamped scroll emits no visibility change', () => {
  const { adapter } = phone(600, 300, { current: 0 }, {
    unread: { y: 100, height: 100 }, read: { y: 200, height: 100 },
  });
  const { controller, rows, list, flush } = transcript('newest-first', adapter);
  controller.observeVisibleRows(rows);
  controller.request({ kind: 'firstUnread', messageId: 'unread' });
  flush();
  expect(controller.isLanding()).toBe(true);
  flush();
  expect(controller.isLanding()).toBe(false);
  expect(controller.isHoldingLanding()).toBe(true);
  expect(list.toRow).toHaveBeenCalledTimes(1);
});

it('confirms the desktop landing directly at the first unread row top after scrolling', () => {
  const node = { scrollTop: 0, scrollHeight: 1200, clientHeight: 600,
    getBoundingClientRect: () => ({ top: 0, bottom: 600 }) };
  const starts: Record<string, number> = { read: 120, unread: 240, live: 480 };
  const adapter = desktopTranscriptList(() => node, id => ({
    scrollIntoView() { node.scrollTop = starts[id]!; },
    getBoundingClientRect() {
      const top = starts[id]! - node.scrollTop;
      return { top, bottom: top + 120 };
    },
  }));
  const { controller, rows, flush } = transcript('oldest-first', adapter);
  controller.observeVisibleRows(rows);
  controller.request({ kind: 'firstUnread', messageId: 'unread' });
  flush();
  expect(node.scrollTop).toBe(240);
  expect(controller.isLanding()).toBe(false);
  expect(controller.isHoldingLanding()).toBe(true);
});

it('confirms the phone landing from the delivered top-edge offset when the visible rows stay the same', () => {
  const offset = { current: 0 };
  const { adapter } = phone(600, 1200, offset, {
    live: { y: 0, height: 240 }, unread: { y: 480, height: 240 }, read: { y: 720, height: 240 },
  });
  const { controller, rows, flush } = transcript('newest-first', adapter);
  controller.observeVisibleRows(rows);
  controller.request({ kind: 'firstUnread', messageId: 'unread' });
  flush();
  flush();
  expect(controller.isLanding()).toBe(true);
  controller.observeScroll(); // A queued event still at the old offset.
  expect(controller.isLanding()).toBe(true);
  offset.current = 120;
  controller.observeScroll();
  expect(controller.isLanding()).toBe(false);
  expect(controller.isHoldingLanding()).toBe(true);
});

it('does not settle a tall phone unread message mid-row and lands only once measured at its top edge', () => {
  const offset = { current: 0 };
  // Viewport 600, content 3000. Tall unread row is 1200px tall (visual top at 2000 -> target offset 1400).
  const layouts: Record<string, { y: number; height: number }> = {
    live: { y: 0, height: 800 },
  };
  const { adapter, native } = phone(600, 3000, offset, layouts);
  const { controller, rows, flush } = transcript('newest-first', adapter);
  controller.request({ kind: 'firstUnread', messageId: 'unread' });
  flush();
  // Unmeasured row triggers scrollToIndex and stays landing.
  expect(native.scrollToIndex).toHaveBeenCalledWith({ index: 1, viewPosition: 1, animated: false });
  expect(controller.isLanding()).toBe(true);

  // Even if a visibility report includes the unmeasured row, it cannot settle yet.
  controller.observeVisibleRows([rows[1]!]);
  expect(controller.isLanding()).toBe(true);

  // Row measures at 1200px tall; bottom slice is already near viewport (offset = 900 -> intersecting [900, 1500]).
  layouts.unread = { y: 800, height: 1200 };
  offset.current = 900;
  controller.observeLayout();
  expect(native.scrollToOffset).toHaveBeenLastCalledWith({ offset: 1400, animated: false });
  expect(controller.isLanding()).toBe(true);

  // Visibility and intermediate scroll events mid-message must NOT settle the landing.
  controller.observeVisibleRows([rows[1]!]);
  expect(controller.isLanding()).toBe(true);
  offset.current = 1100;
  controller.observeScroll();
  expect(controller.isLanding()).toBe(true);

  // Only once the scroll arrives at the top edge (1400) does it settle and hold.
  offset.current = 1400;
  controller.observeScroll();
  expect(controller.isLanding()).toBe(false);
  expect(controller.isHoldingLanding()).toBe(true);
});

it('settles a clamped near-tail phone unread row at offset 0 without looping', () => {
  const offset = { current: 0 };
  // Short unread row near the bottom of a long chat: target = 40 - (600 - 160) = -400 -> clamped to 0.
  const { adapter, native } = phone(600, 3000, offset, {
    live: { y: 0, height: 40 }, unread: { y: 40, height: 160 }, read: { y: 200, height: 800 },
  });
  const { controller, rows, flush } = transcript('newest-first', adapter);
  controller.observeVisibleRows(rows);
  controller.request({ kind: 'firstUnread', messageId: 'unread' });
  flush();
  flush();
  expect(controller.isLanding()).toBe(false);
  expect(controller.isHoldingLanding()).toBe(true);
  expect(native.scrollToOffset).not.toHaveBeenCalled();
});

it('does not settle a tall desktop unread message mid-row and verifies clamped top alignment', () => {
  const node = {
    scrollTop: 2000, scrollHeight: 3000, clientHeight: 600,
    getBoundingClientRect: () => ({ top: 0, bottom: 600 }),
  };
  const rows = [{ id: 'read' }, { id: 'unread' }, { id: 'live' }];
  // Unread row starts at 1000 and is 1200px tall (so at scrollTop 2000, bottom 200px intersects viewport).
  let applyScroll = false;
  const adapter = desktopTranscriptList(() => node, id => ({
    scrollIntoView() { if (applyScroll) node.scrollTop = id === 'unread' ? 1000 : 2400; },
    getBoundingClientRect() {
      const top = (id === 'read' ? 0 : id === 'unread' ? 1000 : 2200) - node.scrollTop;
      const height = id === 'unread' ? 1200 : 800;
      return { top, bottom: top + height };
    },
  }));
  const frames: Array<() => void> = [];
  const controller = createTranscriptScrollController({
    list: () => adapter, rows: () => rows,
    rowIndex: (target, candidates) => candidates.findIndex(row => row.id === target.messageId),
    schedule: work => frames.push(work), holdsLanding: () => true,
  });
  controller.request({ kind: 'firstUnread', messageId: 'unread' });
  frames.splice(0).forEach(work => work());
  // scrollTop stayed 2000 (mid-message): even though unread intersects viewport, must stay landing.
  controller.observeVisibleRows([rows[1]!]);
  expect(controller.isLanding()).toBe(true);

  // Now scrollIntoView aligns top edge to 1000 -> settles immediately.
  applyScroll = true;
  controller.observeLayout();
  expect(node.scrollTop).toBe(1000);
  expect(controller.isLanding()).toBe(false);
  expect(controller.isHoldingLanding()).toBe(true);

  // Near-tail unread row clamps cleanly at maxScrollTop (2400).
  const tailNode = {
    scrollTop: 2400, scrollHeight: 3000, clientHeight: 600,
    getBoundingClientRect: () => ({ top: 0, bottom: 600 }),
  };
  const tailAdapter = desktopTranscriptList(() => tailNode, () => ({
    scrollIntoView() { tailNode.scrollTop = 2400; },
    getBoundingClientRect: () => ({ top: 2800 - tailNode.scrollTop, bottom: 2960 - tailNode.scrollTop }),
  }));
  expect(tailAdapter.isRowAligned?.('unread', 'top')).toBe(true);
});

it('cancels an in-progress unread landing immediately on reader drag or wheel scroll', () => {
  const onCancelled = vi.fn();
  const list: TranscriptScrollList = {
    toRow: vi.fn(() => true), toNewest: vi.fn(), toOffset: vi.fn(), toEstimatedRow: vi.fn(), shiftBy: vi.fn(),
  };
  const rows = [{ id: 'live' }, { id: 'unread' }];
  const frames: Array<() => void> = [];
  const controller = createTranscriptScrollController({
    list: () => list, rows: () => rows,
    rowIndex: (target, candidates) => candidates.findIndex(row => row.id === target.messageId),
    schedule: work => frames.push(work), onCancelled,
  });
  controller.request({ kind: 'firstUnread', messageId: 'unread' });
  controller.dragStarted();
  expect(controller.isLanding()).toBe(false);
  expect(onCancelled).toHaveBeenCalledExactlyOnceWith({ kind: 'firstUnread', messageId: 'unread' }, 'drag');

  onCancelled.mockClear();
  controller.request({ kind: 'firstUnread', messageId: 'unread' });
  controller.userScrolled();
  expect(controller.isLanding()).toBe(false);
  expect(onCancelled).toHaveBeenCalledExactlyOnceWith({ kind: 'firstUnread', messageId: 'unread' }, 'drag');
});

it('uses the clamped top or center target to identify an already aligned phone row', () => {
  const offset = { current: 200 };
  const { adapter } = phone(600, 1500, offset, { unread: { y: 700, height: 100 } });
  expect(adapter.toRow(1, 'unread', 'top')).toBe('no-op');
  expect(adapter.toRow(1, 'unread', 'center')).toBe(true);
  offset.current = 450;
  expect(adapter.toRow(1, 'unread', 'center')).toBe('no-op');
});

it('compensates streaming growth and collapse only while the live row owns the viewport', () => {
  const { controller, rows, list } = transcript();
  controller.observeVisibleRows(rows.slice(0, 1));
  controller.holdReadingPosition(30, 'live');
  controller.observeTailPinned(false);
  controller.holdReadingPosition(28, 'live');
  controller.holdReadingPosition(-16, 'live');
  controller.observeVisibleRows(rows);
  controller.holdReadingPosition(20, 'live');
  expect(list.shiftBy.mock.calls).toEqual([[28], [-16]]);
});

it('accumulates phone corrections between scroll events and clamps at the tail', () => {
  const offset = { current: 25 };
  const list = { scrollToIndex: vi.fn(), scrollToOffset: vi.fn() };
  const adapter = phoneTranscriptList(() => list, () => true, () => offset);
  for (const delta of [12, 7, -60]) adapter.shiftBy(delta);
  expect(list.scrollToOffset.mock.calls.map(([request]) => request.offset)).toEqual([37, 44, 0]);
});

it('respects an off-tail observation after layout and native momentum', () => {
  const { controller, list, flush } = transcript();
  controller.followAfterLayout();
  flush();
  controller.observeLayout();
  list.toNewest.mockClear();
  controller.observeTailPinned(false);
  controller.momentumStarted();
  controller.momentumEnded();
  expect(controller.isPinnedToTail()).toBe(false);
  expect(list.toNewest).not.toHaveBeenCalled();
});

it('lands a measured phone row at its exact clamped offset without an index scroll first', () => {
  const offset = { current: 0 };
  const layouts: Record<string, { y: number; height: number }> = { unread: { y: 900, height: 100 }, top: { y: 1700, height: 100 } };
  const native = { scrollToIndex: vi.fn(), scrollToOffset: vi.fn() };
  const adapter = phoneTranscriptList(() => native, id => Boolean(layouts[id]), () => offset, {
    row: id => layouts[id], viewportHeight: () => 600, contentHeight: () => 1800,
  });
  // View position 1 puts the row's start at the viewport top: 900 - (600 - 100).
  expect(adapter.toRow(4, 'unread', 'top')).toBe(true);
  expect(native.scrollToOffset).toHaveBeenCalledWith({ offset: 400, animated: false });
  expect(native.scrollToIndex).not.toHaveBeenCalled();
  // Centered, and clamped at the oldest end.
  adapter.toRow(4, 'unread', 'center');
  expect(native.scrollToOffset).toHaveBeenLastCalledWith({ offset: 650, animated: false });
  adapter.toRow(9, 'top', 'top');
  expect(native.scrollToOffset).toHaveBeenLastCalledWith({ offset: 1200, animated: false });
  offset.current = 1200;
  expect(adapter.toRow(9, 'top', 'top')).toBe('no-op');
  expect(native.scrollToIndex).not.toHaveBeenCalled();
  // A row this window has not laid out keeps the estimate path.
  expect(adapter.toRow(20, 'unmeasured', 'top')).toBe(false);
  expect(native.scrollToIndex).toHaveBeenCalledWith({ index: 20, viewPosition: 1, animated: false });
});
