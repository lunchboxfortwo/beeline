import type { Virtualizer } from '@tanstack/react-virtual';
import type { RoomSendListRef } from './room-send-list';
import type { TranscriptScrollList } from './transcript-navigation';

/** The phone controller confirms a jump against the row displayed after FlashList settles. */
export function phoneTranscriptList(
  list: RoomSendListRef | null,
  rowIdAt: (index: number) => string | undefined,
): TranscriptScrollList {
  return {
    toNewest: () => list?.scrollToEnd({ animated: false }),
    toOffset: offset => list?.scrollToOffset({ offset, animated: false }),
    toRow(index, rowId, align) {
      if (!list) return false;
      return list.scrollToIndex({ index, viewPosition: align === 'top' ? 0 : 0.5, animated: false }).then(() => {
        const { startIndex, endIndex } = list.computeVisibleIndices();
        return index >= startIndex && index <= endIndex && rowIdAt(index) === rowId;
      });
    },
  };
}

export function desktopTranscriptList(virtual: Virtualizer<HTMLElement, Element>): TranscriptScrollList {
  let requestedIndex = -1;
  return {
    isRowAligned(_id, align) {
      const target = virtual.getOffsetForIndex(requestedIndex, align === 'top' ? 'start' : 'center');
      return target !== undefined && Math.abs((virtual.scrollElement?.scrollTop ?? 0) - target[0]) < 2;
    },
    toNewest: () => virtual.scrollToEnd(),
    toOffset: offset => virtual.scrollToOffset(offset),
    toRow(index, _id, align) {
      requestedIndex = index;
      virtual.scrollToIndex(requestedIndex, { align: align === 'top' ? 'start' : 'center' });
      return true;
    },
  };
}

/** Keep visible transcript rows stationary when the header above them changes height. */
export function adjustDesktopScrollForHeaderResize(
  scroller: HTMLElement | null,
  virtual: Virtualizer<HTMLElement, Element>,
  delta: number,
  lastScrollTop: number,
  onProgrammaticScroll?: (target: number) => void,
): boolean {
  if (!scroller || !delta) return false;
  const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  // On shrink, the browser may already clamp scrollTop to the new maxScroll before we run.
  const base = delta < 0 && scroller.scrollTop >= maxScroll - 0.5
    ? Math.max(scroller.scrollTop, lastScrollTop)
    : scroller.scrollTop;
  if (base <= 0) return false;
  const next = Math.max(0, Math.min(maxScroll, base + delta));
  onProgrammaticScroll?.(next);
  if (Math.abs(scroller.scrollTop - next) > 0.5) scroller.scrollTop = next;
  virtual.scrollOffset = scroller.scrollTop;
  return true;
}

/** The browser handles the drag. Its mouse press lands outside the scrollport's content box. */
export function beginDesktopScrollbarDrag(
  event: { currentTarget: HTMLElement; target: EventTarget; button: number; clientX: number },
  controller: { dragStarted(): void; dragEnded(momentumMayFollow: boolean): void },
) {
  const node = event.currentTarget;
  if (event.button !== 0 || event.target !== node || node.scrollHeight <= node.clientHeight) return;
  const x = event.clientX - node.getBoundingClientRect().left;
  if (x >= node.clientLeft && x < node.clientLeft + node.clientWidth) return;
  const owner = node.ownerDocument.defaultView;
  if (!owner) return;
  controller.dragStarted();
  const listeners = new AbortController();
  const finish = () => {
    listeners.abort();
    controller.dragEnded(false);
  };
  owner.addEventListener('mouseup', finish, { capture: true, signal: listeners.signal });
  owner.addEventListener('blur', finish, { signal: listeners.signal });
}
