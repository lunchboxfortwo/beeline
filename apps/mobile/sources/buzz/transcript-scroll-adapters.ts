import type { RoomSendListRef } from './room-send-list';
import type { TranscriptScrollList } from './transcript-navigation';

const ALIGN_TOLERANCE = 2;

type DesktopNode = {
  scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight?: number;
  getBoundingClientRect?(): { top: number; bottom: number };
};

type DesktopRowNode = {
  scrollIntoView(options: { block: 'start' | 'center'; behavior: 'instant' }): void;
  getBoundingClientRect?(): { top: number; bottom?: number };
};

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

/** The desktop transcript: a plain scrollable DOM node with one node per row. */
export function desktopTranscriptList(
  getScrollNode: () => DesktopNode | null,
  getRowNode: (rowId: string) => DesktopRowNode | undefined,
): TranscriptScrollList {
  return {
    isRowAligned(rowId, align) {
      const node = getScrollNode();
      const viewport = node?.getBoundingClientRect?.();
      const row = getRowNode(rowId)?.getBoundingClientRect?.();
      if (!node || !viewport || !row || viewport.bottom <= viewport.top) return null;
      const viewportHeight = node.clientHeight ?? viewport.bottom - viewport.top;
      if (viewportHeight <= 0) return null;
      if (node.scrollHeight <= viewportHeight) return true;
      const maxScrollTop = Math.max(0, node.scrollHeight - viewportHeight);
      const rowContentTop = node.scrollTop + (row.top - viewport.top);
      let targetScrollTop: number;
      if (align === 'top') {
        targetScrollTop = Math.max(0, Math.min(rowContentTop, maxScrollTop));
      } else {
        if (row.bottom === undefined) return null;
        const rowHeight = row.bottom - row.top;
        targetScrollTop = Math.max(
          0,
          Math.min(rowContentTop - (viewportHeight - rowHeight) / 2, maxScrollTop),
        );
      }
      return Math.abs(node.scrollTop - targetScrollTop) <= ALIGN_TOLERANCE;
    },
    toNewest() {
      const node = getScrollNode();
      if (node) node.scrollTop = node.scrollHeight;
    },
    toRow(_index, rowId, align) {
      const row = getRowNode(rowId);
      if (!row) return false;
      const node = getScrollNode();
      const before = node?.scrollTop;
      row.scrollIntoView({ block: align === 'top' ? 'start' : 'center', behavior: 'instant' });
      return node && node.scrollTop === before ? 'no-op' : 'synced';
    },
    toOffset(offset) {
      const node = getScrollNode();
      if (node) node.scrollTop = offset;
    },
  };
}
