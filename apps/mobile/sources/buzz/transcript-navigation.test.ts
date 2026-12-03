import { expect, it, vi } from 'vitest';
import {
  createTranscriptScrollController,
  desktopTranscriptList,
  type TranscriptScrollList,
} from './transcript-navigation';

function transcript(adapter?: TranscriptScrollList) {
  const rows = ['read', 'unread', 'live'].map((id) => ({ id }));
  const list: TranscriptScrollList & {
    toRow: ReturnType<typeof vi.fn<TranscriptScrollList['toRow']>>;
    toNewest: ReturnType<typeof vi.fn>;
    toOffset: ReturnType<typeof vi.fn>;
  } = {
    ...adapter,
    toRow: vi.fn<TranscriptScrollList['toRow']>(adapter?.toRow ?? (() => true)),
    toNewest: vi.fn(adapter?.toNewest),
    toOffset: vi.fn(adapter?.toOffset),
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
  controller.followNow();
  flush();
  expect(controller.isHoldingLanding()).toBe(true);
  expect(list.toNewest).not.toHaveBeenCalled();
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

it('respects an off-tail observation after layout and native momentum', () => {
  const { controller, list, flush } = transcript();
  controller.followNow();
  flush();
  controller.observeLayout();
  list.toNewest.mockClear();
  controller.observeTailPinned(false);
  controller.momentumStarted();
  controller.momentumEnded();
  expect(controller.isPinnedToTail()).toBe(false);
  expect(list.toNewest).not.toHaveBeenCalled();
});

it('retries an unconfirmed native jump after layout and settles the visible target', async () => {
  const { controller, list, flush } = transcript();
  list.toRow.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  controller.request({ kind: 'message', messageId: 'unread', align: 'center', jump: true });
  flush();
  controller.observeVisibleRows([{ id: 'unread' }]);
  expect(controller.isLanding()).toBe(true);
  await Promise.resolve();
  controller.observeLayout();
  await Promise.resolve();
  expect(list.toRow).toHaveBeenCalledTimes(2);
  expect(controller.isLanding()).toBe(false);
});
