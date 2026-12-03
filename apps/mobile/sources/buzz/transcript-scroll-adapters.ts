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
      requestedIndex = index + 1;
      virtual.scrollToIndex(requestedIndex, { align: align === 'top' ? 'start' : 'center' });
      return true;
    },
  };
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
