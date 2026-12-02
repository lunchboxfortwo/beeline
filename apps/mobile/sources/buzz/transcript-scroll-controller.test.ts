import { expect, it, vi } from 'vitest';
import {
  createTranscriptScrollController,
  desktopTranscriptList,
  phoneTranscriptList,
  type TranscriptScrollList,
} from './transcript-scroll-controller';

function transcript(adapter?: TranscriptScrollList) {
  const rows = ['read', 'unread', 'live'].map((id) => ({ id }));
  const list: TranscriptScrollList & {
    toRow: ReturnType<typeof vi.fn<TranscriptScrollList['toRow']>>;
    toNewest: ReturnType<typeof vi.fn>;
    toOffset: ReturnType<typeof vi.fn>;
    toEstimatedRow: ReturnType<typeof vi.fn>;
  } = {
    ...adapter,
    toRow: vi.fn<TranscriptScrollList['toRow']>(adapter?.toRow ?? (() => true)),
    toNewest: vi.fn(adapter?.toNewest),
    toOffset: vi.fn(adapter?.toOffset),
    toEstimatedRow: vi.fn(adapter?.toEstimatedRow),
  };
  const frames: Array<() => void> = [];
  const controller = createTranscriptScrollController({
    list: () => list,
    rows: () => rows,
    rowIndex: (target, candidates) => candidates.findIndex((row) => row.id === target.messageId),
    schedule: (work) => frames.push(work),
    holdsLanding: () => true,
  });
  return { rows, list, controller, flush: () => frames.splice(0).forEach((work) => work()) };
}

function phone(
  viewport: number,
  content: number,
  offset: { current: number },
  layouts: Record<string, { y: number; height: number }>,
) {
  const native = {
    scrollToIndex: vi.fn(),
    scrollToOffset: vi.fn(),
    scrollToEnd: vi.fn(),
  };
  const adapter = phoneTranscriptList(
    () => native,
    (id) => Boolean(layouts[id]),
    () => offset,
    {
      row: (id) => layouts[id],
      viewportHeight: () => viewport,
      contentHeight: () => content,
    },
  );
  return { adapter, native };
}

it('targets the first unread row directly at top and holds the landing against follow()', () => {
  const { controller, rows, list, flush } = transcript();
  controller.observeVisibleRows(rows);
  controller.request({ kind: 'firstUnread', messageId: 'unread' });
  expect(controller.isLanding()).toBe(true);
  expect(controller.isPinnedToTail()).toBe(false);
  flush();
  expect(list.toRow).toHaveBeenCalledWith(1, 'unread', 'top');
  expect(controller.isLanding()).toBe(true);
  controller.observeVisibleRows(rows);
  controller.observeTailPinned(true);
  controller.follow();
  flush();
  expect(controller.isHoldingLanding()).toBe(true);
  expect(list.toNewest).not.toHaveBeenCalled();
});

it('holds a short unread transcript when a clamped scroll emits no visibility change', () => {
  const { adapter } = phone(600, 300, { current: 0 }, {
    read: { y: 0, height: 100 },
    unread: { y: 100, height: 100 },
    live: { y: 200, height: 100 },
  });
  const { controller, rows, list, flush } = transcript(adapter);
  controller.observeVisibleRows(rows);
  controller.request({ kind: 'firstUnread', messageId: 'unread' });
  flush();
  expect(controller.isLanding()).toBe(true);
  flush();
  expect(controller.isLanding()).toBe(false);
  expect(controller.isHoldingLanding()).toBe(true);
  expect(list.toRow).toHaveBeenCalledTimes(1);
});

it('confirms the desktop landing only once the unread row top edge is aligned', () => {
  const node = {
    scrollTop: 0,
    scrollHeight: 1200,
    clientHeight: 600,
    getBoundingClientRect: () => ({ top: 0, bottom: 600 }),
  };
  const starts: Record<string, number> = { read: 0, unread: 240, live: 480 };
  const adapter = desktopTranscriptList(() => node, (id) => ({
    scrollIntoView() {
      node.scrollTop = starts[id]!;
    },
    getBoundingClientRect() {
      const top = starts[id]! - node.scrollTop;
      return { top, bottom: top + 120 };
    },
  }));
  const { controller, rows, flush } = transcript(adapter);
  controller.observeVisibleRows(rows);
  controller.request({ kind: 'firstUnread', messageId: 'unread' });
  flush();
  expect(node.scrollTop).toBe(240);
  expect(controller.isLanding()).toBe(false);
  expect(controller.isHoldingLanding()).toBe(true);
});

it('refuses partial visibility and settles phone unread landing only when top-aligned', () => {
  const offset = { current: 600 };
  const { adapter, native } = phone(600, 1800, offset, {
    read: { y: 0, height: 300 },
    unread: { y: 300, height: 900 },
    live: { y: 1200, height: 600 },
  });
  const { controller, rows, flush } = transcript(adapter);
  controller.observeVisibleRows(rows);
  controller.request({ kind: 'firstUnread', messageId: 'unread' });
  flush();
  // Targets chronological top edge of `unread` (y = 300), not offset 600 where
  // only the lower half of the tall unread message was visible.
  expect(native.scrollToOffset).toHaveBeenLastCalledWith({ offset: 300, animated: false, landingRowId: 'unread' });
  expect(controller.isLanding()).toBe(true);

  // Queued event still at old offset 600 (where unread is visible, but top edge
  // is scrolled 300 px above viewport) must NOT settle the landing.
  controller.observeScroll();
  controller.observeVisibleRows([rows[1]!]);
  expect(controller.isLanding()).toBe(true);

  // Once the viewport delivers offset 300 (top edge aligned), landing settles.
  offset.current = 300;
  controller.observeScroll();
  expect(controller.isLanding()).toBe(false);
  expect(controller.isHoldingLanding()).toBe(true);
});

it('clamps chronological top and center targets cleanly at the scroll bounds', () => {
  const offset = { current: 0 };
  const { adapter, native } = phone(600, 1800, offset, {
    unread: { y: 800, height: 100 },
    tailUnread: { y: 1500, height: 100 },
  });
  // Top alignment: chronological y = 800.
  expect(adapter.toRow(1, 'unread', 'top')).toBe(true);
  expect(native.scrollToOffset).toHaveBeenLastCalledWith({ offset: 800, animated: false, landingRowId: 'unread' });
  expect(native.scrollToIndex).not.toHaveBeenCalled();

  // Center alignment: 800 - (600 - 100) / 2 = 550.
  expect(adapter.toRow(1, 'unread', 'center')).toBe(true);
  expect(native.scrollToOffset).toHaveBeenLastCalledWith({ offset: 550, animated: false });
  offset.current = 550;
  expect(adapter.toRow(1, 'unread', 'center')).toBe('no-op');

  // Unread row near the bottom clamps cleanly to maxOffset = 1800 - 600 = 1200.
  expect(adapter.toRow(2, 'tailUnread', 'top')).toBe(true);
  expect(native.scrollToOffset).toHaveBeenLastCalledWith({ offset: 1200, animated: false, landingRowId: 'tailUnread' });
  offset.current = 1200;
  expect(adapter.toRow(2, 'tailUnread', 'top')).toBe('no-op');
});

it.each(['drag', 'userScrolled'] as const)(
  'cancels an unmeasured unread landing on %s and issues no later scroll commands when queued work flushes',
  (interrupt) => {
    const offset = { current: 1200 };
    const layouts: Record<string, { y: number; height: number }> = {};
    const { adapter, native } = phone(600, 1800, offset, layouts);
    const { controller, rows, flush } = transcript(adapter);

    // Start landing on an unmeasured unread row: issues one estimate scroll.
    controller.request({ kind: 'firstUnread', messageId: 'unread' });
    flush();
    expect(controller.isLanding()).toBe(true);
    expect(native.scrollToIndex).toHaveBeenCalledTimes(1);
    expect(native.scrollToIndex).toHaveBeenCalledWith({
      index: 1,
      viewPosition: 0,
      animated: false,
      landingRowId: 'unread',
    });
    expect(native.scrollToOffset).not.toHaveBeenCalled();

    // Reader grabs or wheels the transcript before the row finishes measuring.
    native.scrollToIndex.mockClear();
    native.scrollToOffset.mockClear();
    if (interrupt === 'drag') controller.dragStarted();
    else controller.userScrolled();
    expect(controller.isLanding()).toBe(false);

    // Later measurement arrives and queued layout/visibility/scroll work flushes.
    layouts.unread = { y: 400, height: 120 };
    controller.observeLayout();
    controller.observeScroll();
    controller.observeVisibleRows(rows);
    flush();

    expect(native.scrollToIndex).not.toHaveBeenCalled();
    expect(native.scrollToOffset).not.toHaveBeenCalled();
    expect(controller.isLanding()).toBe(false);
    expect(controller.isHoldingLanding()).toBe(false);
  },
);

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

it('keeps a held phone landing on its message id when rows are inserted above it, until the reader drags', () => {
  // Reproduction R3 (unit): the cache paints, the unread row lands, then the
  // server read and older history put rows above it.
  let rows = ['read', 'unread', 'live'].map((id) => ({ id }));
  const layouts: Record<string, { y: number; height: number }> = {
    read: { y: 0, height: 400 },
    unread: { y: 400, height: 400 },
    live: { y: 800, height: 1000 },
  };
  const offset = { current: 0 };
  const { adapter, native } = phone(600, 1800, offset, layouts);
  native.scrollToOffset.mockImplementation(({ offset: next }: { offset: number }) => {
    offset.current = next;
  });
  const frames: Array<() => void> = [];
  const controller = createTranscriptScrollController({
    list: () => adapter,
    rows: () => rows,
    rowIndex: (target, candidates) => candidates.findIndex((row) => row.id === target.messageId),
    schedule: (work) => frames.push(work),
    holdsLanding: () => true,
  });
  const flush = () => frames.splice(0).forEach((work) => work());
  controller.observeVisibleRows(rows);
  controller.request({ kind: 'firstUnread', messageId: 'unread' });
  flush();
  expect(offset.current).toBe(400);
  controller.observeScroll();
  expect(controller.isHoldingLanding()).toBe(true);

  // Two older rows (500 px) arrive above the landed row.
  rows = [{ id: 'older-1' }, { id: 'older-2' }, ...rows];
  layouts['older-1'] = { y: 0, height: 250 };
  layouts['older-2'] = { y: 250, height: 250 };
  layouts.read = { y: 500, height: 400 };
  layouts.unread = { y: 900, height: 400 };
  layouts.live = { y: 1300, height: 1000 };
  controller.observeLayout();
  expect(offset.current).toBe(900);

  // A stray scroll that is not the reader is put back on the same message.
  offset.current = 1700;
  controller.observeScroll();
  expect(offset.current).toBe(900);

  // The reader takes the list: nothing moves them afterwards.
  controller.dragStarted();
  offset.current = 200;
  layouts.unread = { y: 1000, height: 400 };
  controller.observeLayout();
  controller.observeScroll();
  flush();
  expect(offset.current).toBe(200);
});

it.each([-528, 348])('re-aligns a displaced short phone transcript back to 0 when content <= viewport (offset %i)', (displacedOffset) => {
  const offset = { current: displacedOffset };
  const { adapter, native } = phone(640, 382, offset, {
    read: { y: 0, height: 272 },
    unread: { y: 272, height: 110 },
  });
  native.scrollToOffset.mockImplementation(({ offset: next }: { offset: number }) => {
    offset.current = next;
  });
  expect(adapter.isRowAligned?.('unread', 'top')).toBe(false);

  const { controller, rows, flush } = transcript(adapter);
  controller.observeVisibleRows(rows);
  controller.request({ kind: 'firstUnread', messageId: 'unread' });
  flush();
  expect(native.scrollToOffset).toHaveBeenLastCalledWith({ offset: 0, animated: false, landingRowId: 'unread' });
  expect(offset.current).toBe(0);
  expect(controller.isLanding()).toBe(true);

  controller.observeScroll();
  expect(controller.isLanding()).toBe(false);
  expect(controller.isHoldingLanding()).toBe(true);

  // A later stray displacement on the held short transcript also snaps back to 0.
  native.scrollToOffset.mockClear();
  offset.current = displacedOffset;
  controller.observeScroll();
  expect(native.scrollToOffset).toHaveBeenLastCalledWith({ offset: 0, animated: false, landingRowId: 'unread' });
  expect(offset.current).toBe(0);
});
