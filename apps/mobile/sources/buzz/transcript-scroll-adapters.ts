import type { TranscriptRowAlign, TranscriptScrollList } from './transcript-scroll-controller';

const ALIGN_TOLERANCE = 2;

type PhoneList = {
  scrollToIndex(params: { index: number; viewPosition: number; animated: boolean; landingRowId?: string }): void;
  scrollToOffset(params: { offset: number; animated: boolean; landingRowId?: string }): void;
  scrollToEnd?(params?: { animated?: boolean }): void;
};

type PhoneRowLayout = { y: number; height: number };
type PhoneListGeometry = {
  row(id: string): PhoneRowLayout | undefined;
  viewportHeight(): number;
  contentHeight(): number;
};

function phoneTargetOffset(
  row: PhoneRowLayout,
  viewport: number,
  content: number,
  align: TranscriptRowAlign,
) {
  const maxOffset = Math.max(0, content - viewport);
  const raw = align === 'top' ? row.y : row.y - (viewport - row.height) / 2;
  return Math.max(0, Math.min(raw, maxOffset));
}

/**
 * The phone transcript list (`RoomSendList` over chronological FlashList v2).
 * Coordinates are chronological end-to-end: offset 0 is the oldest end (visual
 * top), `contentHeight - viewportHeight` is the newest end (visual bottom), and
 * viewPosition 0 puts a row's start at the top of the viewport. `isMeasured`
 * reports whether the list has measured a row's real height; unmeasured rows
 * use a single cancellable estimate scroll until layout settles and confirms
 * measured alignment.
 */
export function phoneTranscriptList(
  getList: () => PhoneList | null,
  isMeasured: (rowId: string) => boolean,
  getOffsetRef?: () => { current: number },
  geometry?: PhoneListGeometry,
): TranscriptScrollList {
  return {
    keepsHeldRow: true,
    currentOffset: () => getOffsetRef?.().current,
    isRowAligned(rowId, align) {
      if (!geometry) return null;
      const viewport = geometry.viewportHeight();
      const content = geometry.contentHeight();
      if (viewport <= 0 || content <= 0 || !isMeasured(rowId)) return false;
      const row = geometry.row(rowId);
      if (!row) return false;
      const offset = getOffsetRef?.().current;
      if (content <= viewport) return offset === undefined ? true : Math.abs(offset) <= ALIGN_TOLERANCE;
      if (offset === undefined) return null;
      const target = phoneTargetOffset(row, viewport, content, align);
      return Math.abs(target - offset) <= ALIGN_TOLERANCE;
    },
    toNewest() {
      const list = getList();
      if (!list) return;
      if (list.scrollToEnd) {
        list.scrollToEnd({ animated: false });
        return;
      }
      const maxOffset = Math.max(
        0,
        (geometry?.contentHeight() ?? 0) - (geometry?.viewportHeight() ?? 0),
      );
      list.scrollToOffset({ offset: maxOffset, animated: false });
    },
    toRow(_index, rowId, align) {
      const list = getList();
      if (!list) return false;
      const row = geometry?.row(rowId);
      const viewport = geometry?.viewportHeight() ?? 0;
      const content = geometry?.contentHeight() ?? 0;
      const offset = getOffsetRef?.().current;
      // A row this window has laid out lands at its exact chronological offset
      // in one scroll. Unmeasured rows return false so the controller issues a
      // single cancellable estimate scroll via `toEstimatedRow`.
      if (!row || viewport <= 0 || content <= 0 || !isMeasured(rowId)) return false;
      if (content <= viewport && offset === undefined) return 'no-op';
      const target = phoneTargetOffset(row, viewport, content, align);
      if (offset !== undefined && Math.abs(target - offset) <= ALIGN_TOLERANCE) return 'no-op';
      list.scrollToOffset({
        offset: target,
        animated: false,
        ...(align === 'top' ? { landingRowId: rowId } : null),
      });
      return true;
    },
    toEstimatedRow(index, align = 'top', rowId) {
      getList()?.scrollToIndex({
        index,
        viewPosition: align === 'top' ? 0 : 0.5,
        animated: false,
        ...(align === 'top' && rowId ? { landingRowId: rowId } : null),
      });
    },
    toOffset(offset) {
      getList()?.scrollToOffset({ offset, animated: false });
    },
  };
}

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
    toEstimatedRow() {},
    toOffset(offset) {
      const node = getScrollNode();
      if (node) node.scrollTop = offset;
    },
  };
}
