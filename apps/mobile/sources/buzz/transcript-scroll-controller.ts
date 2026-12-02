import { useRef, useState } from 'react';

import { scheduleAnimationFrame } from './host-scheduler';

/**
 * The one owner of transcript list movement. Features ask for a destination
 * and never call a list's scroll methods; `transcript-scroll.boundary.test.ts`
 * fails if any other file does.
 *
 * One request runs at a time. A new request replaces the active one, and a
 * user drag cancels it. A row request stays active across layout and
 * visibility passes until a visibility report shows its row, so a scroll made
 * with stale row measurements is made again on the next pass.
 *
 * - `newest`: the newest end. Runs on the next frame. `untilRowId` keeps it
 *   armed until that row is drawn, then lands once more (a desktop send).
 * - `message`: the row that shows a message, at the top or the center. With
 *   `jump`, a reader reaching for that message (a notification, a quote, a
 *   forward source): the feature may open a store window around it and
 *   flashes it on landing. Without, a row that is already shown (the code
 *   reader's return).
 * - `firstUnread`: the row that holds the unread boundary, aligned to the top
 *   so its "New" hairline sits cleanly at the top of the viewport. Alignment
 *   verification confirms the scroll before settling.
 * - `offset`: a raw chronological list offset (the scrubber). Runs at once.
 *   During momentum the list may coast past it, so it stays active and runs
 *   again when momentum ends. A drag on the list cancels it.
 *
 * A landed row request the feature holds (`holdsLanding`) prevents tail-follow
 * and detached newer-page loading from pulling the reader away until the next
 * request, a drag, a cancel, or a reset. On a list that keeps held rows
 * (`keepsHeldRow`), the held row is found again by its message id on every
 * layout and scroll pass and put back in place, so rows that load, measure or
 * arrive above it never move the reader.
 */
export type TranscriptScrollDestination =
  | { kind: 'newest'; untilRowId?: string }
  | { kind: 'message'; messageId: string; align: TranscriptRowAlign; jump: boolean }
  | { kind: 'firstUnread'; messageId: string }
  | { kind: 'offset'; offset: number };

export type TranscriptRowAlign = 'top' | 'center';

export type TranscriptRowDestination = Extract<
  TranscriptScrollDestination,
  { kind: 'message' | 'firstUnread' }
>;

export type TranscriptScrollCancelReason = 'replaced' | 'drag' | 'cancelled';

/** The calls a platform list answers. Only the adapters below implement it. */
export type TranscriptScrollList = {
  /** Re-place a held landing's row after layout or stray scrolls (the phone list). */
  keepsHeldRow?: boolean;
  currentOffset?(): number | undefined;
  /** Whether `rowId` is measured and positioned at `align` (clamped at scroll bounds),
   * or null when the adapter cannot verify geometry. */
  isRowAligned?(rowId: string, align: TranscriptRowAlign): boolean | null;
  toNewest(): void;
  /** False if unreachable/unmeasured, true for a native request, synced after a DOM move,
   * or no-op when the requested alignment cannot move the viewport. */
  toRow(index: number, rowId: string, align: TranscriptRowAlign): boolean | 'no-op' | 'synced';
  /** Cancellable one-shot scroll near an unmeasured row so its neighbours measure. */
  toEstimatedRow(index: number, align?: TranscriptRowAlign, rowId?: string): void;
  toOffset(offset: number): void;
};

export type TranscriptScrollRow = { readonly id: string };

export type TranscriptScrollControllerOptions<Row extends TranscriptScrollRow> = {
  list(): TranscriptScrollList | null;
  /** Rows in chronological list index order (`[oldest, ..., newest]`). */
  rows(): readonly Row[];
  /** Index in `rows` of the row that shows the destination, or -1. */
  rowIndex(destination: TranscriptRowDestination, rows: readonly Row[]): number;
  /**
   * Whether a row request may scroll to `index` before its first scroll. Lets
   * a feature fetch a better window first. Later passes always may.
   */
  canScrollTo?(destination: TranscriptRowDestination, index: number): boolean;
  /** A row request cannot scroll yet: the feature reveals or fetches its row. */
  onUnreachable?(destination: TranscriptRowDestination): void;
  /** First successful scroll of a row request. */
  onScrolled?(destination: TranscriptRowDestination, rowId: string): void;
  /** A visibility or alignment report confirms the row; the request is done. */
  onLanded?(destination: TranscriptRowDestination, rowId: string): void;
  /** Whether a row that lands now stays held in place. */
  holdsLanding?(destination: TranscriptRowDestination): boolean;
  /** The request ended before it landed. */
  onCancelled?(
    destination: TranscriptScrollDestination,
    reason: TranscriptScrollCancelReason,
  ): void;
  schedule?(callback: () => void): void;
};

export type TranscriptScrollController<Row extends TranscriptScrollRow> = {
  request(destination: TranscriptScrollDestination): void;
  /** Follow new content to the newest end, unless a drag, a row request or a held landing owns the list. */
  follow(): void;
  /** Keep a pinned tail through the next native content layout, after React commits growing rows. */
  followAfterLayout(): void;
  /** Enter a live call at its tail unless the reader deliberately chose history. */
  enterCall(): boolean;
  /** Same as `follow`, without waiting a frame (a measured desktop resize). */
  followNow(): void;
  cancel(): void;
  /** The room changed: drop the request and the visible rows, no callbacks. */
  reset(): void;
  /** Re-attempt the active request after a layout change. */
  observeLayout(): void;
  /** A scroll event delivered the current viewport offset. */
  observeScroll(): void;
  observeVisibleRows(rows: readonly Row[]): void;
  observeTailPinned(pinned: boolean): void;
  /** A touch drag began. Cancels the active request. */
  dragStarted(): void;
  /**
   * Momentum began. After a drag it cancels the active request; a later
   * offset waits for its end. Without one (Android can start momentum after a
   * layout change) it is not the reader, and the request stays.
   */
  momentumStarted(): void;
  /** The finger lifted. With `momentumMayFollow`, wait a frame for momentum to claim it. */
  dragEnded(momentumMayFollow: boolean): void;
  momentumEnded(): void;
  /** A wheel or touch scroll with no drag lifecycle (web). Cancels the active request. */
  userScrolled(): void;
  active(): TranscriptScrollDestination | null;
  /** A row request owns the list. */
  isLanding(): boolean;
  /** A landed row is held in place (`holdsLanding`). */
  isHoldingLanding(): boolean;
  isPinnedToTail(): boolean;
  isUserDragging(): boolean;
  /** True when idle (no drag, momentum, landing, or held landing) and pinned at the tail. */
  isIdleAtTail?(): boolean;
  /** Subscribe to transitions in `isIdleAtTail()` readiness (for idle compaction). */
  subscribeState?(listener: () => void): () => void;
};

type Active = {
  readonly destination: TranscriptScrollDestination;
  scrolled: boolean;
  following: boolean;
  verifyScroll?: () => void;
  scrollAttempt: number;
  lastScrollVisibilitySeq: number;
};

const ALIGN_TOLERANCE = 2;

function isRowDestination(
  destination: TranscriptScrollDestination,
): destination is TranscriptRowDestination {
  return destination.kind === 'message' || destination.kind === 'firstUnread';
}

const defaultSchedule = (callback: () => void) => {
  if (scheduleAnimationFrame(() => callback()) === false) callback();
};

export function createTranscriptScrollController<Row extends TranscriptScrollRow>(
  options: TranscriptScrollControllerOptions<Row>,
): TranscriptScrollController<Row> {
  const schedule = options.schedule ?? defaultSchedule;
  let active: Active | null = null;
  let visibilitySeq = 0;
  let visibleRows: readonly Row[] = [];
  // The rows the last visibility report described. A report about other rows
  // (a window opened since) cannot settle a request.
  let visibleRowsOf: readonly Row[] | null = null;
  let pinned = true;
  let dragging = false;
  let momentum = false;
  let dragSequence = 0;
  // A drag ended with momentum still to come.
  let momentumOwed = false;
  let held = false;
  // The landed row request `held` keeps in place.
  let heldDestination: TranscriptRowDestination | null = null;
  let readerMoved = false;
  let followPendingLayout = false;
  const stateListeners = new Set<() => void>();

  const canCompactAtTail = () =>
    pinned && !dragging && !momentum && !held && !(active && isRowDestination(active.destination));
  let lastCanCompact = canCompactAtTail();
  const notifyState = () => {
    const next = canCompactAtTail();
    if (next === lastCanCompact) return;
    lastCanCompact = next;
    for (const listener of stateListeners) listener();
  };

  const end = (reason: TranscriptScrollCancelReason) => {
    followPendingLayout = false;
    held = false;
    heldDestination = null;
    const ended = active;
    if (!ended) {
      notifyState();
      return;
    }
    active = null;
    notifyState();
    options.onCancelled?.(ended.destination, reason);
  };

  const land = (current: Active, rowId: string) => {
    if (active !== current) return;
    active = null;
    const destination = current.destination as TranscriptRowDestination;
    held = options.holdsLanding?.(destination) ?? false;
    heldDestination = held ? destination : null;
    notifyState();
    options.onLanded?.(destination, rowId);
  };

  /** The visible row that settles a row request, or null. */
  const settledRow = (current: Active): Row | null => {
    const destination = current.destination;
    if (!isRowDestination(destination)) return null;
    if (!current.scrolled || visibilitySeq <= current.lastScrollVisibilitySeq) return null;
    if (visibleRowsOf !== options.rows()) return null;
    const index = options.rowIndex(destination, visibleRows);
    if (index < 0) return null;
    const row = visibleRows[index]!;
    const align = destination.kind === 'message' ? destination.align : 'top';
    const aligned = options.list()?.isRowAligned?.(row.id, align) ?? null;
    return aligned === false ? null : row;
  };

  const attempt = (current: Active) => {
    if (active !== current) return;
    const list = options.list();
    const destination = current.destination;
    if (destination.kind === 'newest') {
      const waiting = Boolean(
        destination.untilRowId && !options.rows().some((row) => row.id === destination.untilRowId),
      );
      if (current.scrolled && waiting) return;
      current.scrolled = true;
      if (!waiting) active = null;
      list?.toNewest();
      pinned = true;
      notifyState();
      return;
    }
    if (destination.kind === 'offset') {
      if (!momentum) active = null;
      list?.toOffset(destination.offset);
      return;
    }
    const settled = settledRow(current);
    if (settled) {
      land(current, settled.id);
      return;
    }
    const rows = options.rows();
    const index = options.rowIndex(destination, rows);
    if (
      index < 0 ||
      !list ||
      (!current.scrolled && options.canScrollTo && !options.canScrollTo(destination, index))
    ) {
      options.onUnreachable?.(destination);
      return;
    }
    const rowId = rows[index]!.id;
    const align = destination.kind === 'message' ? destination.align : 'top';
    const scrollVisibilitySeq = visibilitySeq;
    const scrollAttempt = ++current.scrollAttempt;
    current.verifyScroll = undefined;
    const beforeOffset = list.currentOffset?.();
    current.lastScrollVisibilitySeq = scrollVisibilitySeq;
    const result = list.toRow(index, rowId, align);
    if (!result) {
      // Scroll near the unmeasured row with one cancellable estimate so the
      // list draws and measures it; the next layout commit refines to exact
      // measured alignment unless a reader gesture cancels first.
      list.toEstimatedRow(index, align, rowId);
      return;
    }
    if (!current.scrolled) {
      current.scrolled = true;
      options.onScrolled?.(destination, rowId);
    }
    const verify = () => {
      if (active !== current || current.scrollAttempt !== scrollAttempt ||
          visibilitySeq !== scrollVisibilitySeq || rows !== options.rows()) return;
      let aligned = list.isRowAligned?.(rowId, align) ?? null;
      // Only an unchanged viewport can reuse its pre-scroll visibility report
      // when the adapter does not supply geometry verification.
      if (aligned === null && result === 'no-op' && visibleRowsOf === rows) {
        aligned = options.rowIndex(destination, visibleRows) >= 0;
      }
      if (aligned) land(current, rowId);
    };
    current.verifyScroll = () => {
      // A queued native scroll event can still carry the pre-command offset.
      if (result === true && beforeOffset !== undefined && list.currentOffset?.() === beforeOffset) return;
      verify();
    };
    if (result === 'synced') verify();
    else if (result === 'no-op') schedule(verify);
  };

  /** Put a held row back where it landed, resolving its index from the current rows. */
  const keepHeldRow = () => {
    const destination = heldDestination;
    if (!held || active || dragging || !destination) return;
    const list = options.list();
    if (!list?.keepsHeldRow) return;
    const rows = options.rows();
    const index = options.rowIndex(destination, rows);
    if (index < 0) return;
    const rowId = rows[index]!.id;
    const align = destination.kind === 'message' ? destination.align : 'top';
    if (list.isRowAligned?.(rowId, align) !== false) return;
    if (!list.toRow(index, rowId, align)) list.toEstimatedRow(index, align, rowId);
  };

  const request = (destination: TranscriptScrollDestination, following = false) => {
    if (destination.kind === 'message' || destination.kind === 'offset') readerMoved = true;
    end('replaced');
    const current: Active = {
      destination, scrolled: false, following,
      scrollAttempt: 0, lastScrollVisibilitySeq: visibilitySeq,
    };
    active = current;
    if (destination.kind === 'offset') {
      attempt(current);
      return;
    }
    // The viewer asked for the newest end; an arrival in the meantime follows.
    if (destination.kind === 'newest') pinned = true;
    if (isRowDestination(destination)) pinned = false;
    notifyState();
    schedule(() => attempt(current));
  };

  const followAllowed = () =>
    !dragging && !held && !(active && isRowDestination(active.destination));

  return {
    request,
    enterCall() {
      if (dragging || (!pinned && readerMoved)) return false;
      request({ kind: 'newest' });
      return true;
    },
    follow() {
      if (!followAllowed()) return;
      if (active?.destination.kind === 'newest') return;
      request({ kind: 'newest' }, true);
    },
    followAfterLayout() {
      // Like follow(), the caller has already decided against the pre-commit
      // tail pin. Native anchoring may have moved it before this effect runs.
      if (!followAllowed()) return;
      if (active?.destination.kind !== 'newest') request({ kind: 'newest' }, true);
      followPendingLayout = true;
    },
    followNow() {
      if (!followAllowed()) return;
      options.list()?.toNewest();
    },
    cancel() {
      end('cancelled');
    },
    reset() {
      pinned = true;
      followPendingLayout = false;
      active = null;
      held = false;
      heldDestination = null;
      momentumOwed = false;
      readerMoved = false;
      visibleRows = [];
      visibleRowsOf = null;
      notifyState();
    },
    observeLayout() {
      if (active) attempt(active);
      else keepHeldRow();
      if (followPendingLayout && followAllowed()) {
        followPendingLayout = false;
        options.list()?.toNewest();
        pinned = true;
        notifyState();
      }
    },
    observeScroll() {
      if (active) active.verifyScroll?.();
      else keepHeldRow();
    },
    observeVisibleRows(rows) {
      visibilitySeq += 1;
      visibleRows = rows;
      visibleRowsOf = options.rows();
      if (active) attempt(active);
    },
    observeTailPinned(next) {
      if (held || (active && isRowDestination(active.destination))) return;
      // A native anchor can move while a pinned draft commit is laying out.
      // Its one pending layout completes the follow; later offsets stand.
      if (!next && followPendingLayout) return;
      if (!next && active?.following) active = null;
      pinned = next;
      notifyState();
    },
    dragStarted() {
      readerMoved = true;
      dragSequence += 1;
      dragging = true;
      momentum = false;
      momentumOwed = false;
      end('drag');
      notifyState();
    },
    momentumStarted() {
      dragSequence += 1;
      momentum = true;
      const fromDrag = dragging || momentumOwed;
      momentumOwed = false;
      if (!fromDrag) {
        notifyState();
        return;
      }
      dragging = true;
      end('drag');
      notifyState();
    },
    dragEnded(momentumMayFollow) {
      const current = ++dragSequence;
      if (!momentumMayFollow) {
        dragging = false;
        notifyState();
        return;
      }
      momentumOwed = true;
      schedule(() => {
        if (dragSequence === current) {
          dragging = false;
          notifyState();
        }
      });
    },
    momentumEnded() {
      dragSequence += 1;
      dragging = false;
      momentum = false;
      momentumOwed = false;
      notifyState();
      if (active?.destination.kind === 'offset') attempt(active);
    },
    userScrolled() {
      readerMoved = true;
      end('drag');
    },
    active: () => active?.destination ?? null,
    isLanding: () => Boolean(active && isRowDestination(active.destination)),
    isHoldingLanding: () => held && !active,
    isPinnedToTail: () => pinned,
    isUserDragging: () => dragging,
    isIdleAtTail: canCompactAtTail,
    subscribeState(listener) {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
  };
}

/**
 * Land a message jump (a notification, a quote, a retry) at the top of the
 * screen, reading its row into the window first when `read` is given. The
 * request goes first: it cancels the request it replaces, and that request's
 * cancellation drops its own read. Reading first would let that cancellation
 * drop the new read instead.
 */
export function requestMessageJump(
  controller: Pick<TranscriptScrollController<TranscriptScrollRow>, 'request'>,
  messageId: string,
  read: ((messageId: string) => void) | null,
): void {
  controller.request({ kind: 'message', messageId, align: 'top', jump: true });
  read?.(messageId);
}

/** One controller per transcript surface; option callbacks always read the latest render. */
export function useTranscriptScrollController<Row extends TranscriptScrollRow>(
  options: TranscriptScrollControllerOptions<Row>,
): TranscriptScrollController<Row> {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const [controller] = useState(() =>
    createTranscriptScrollController<Row>({
      list: () => optionsRef.current.list(),
      rows: () => optionsRef.current.rows(),
      rowIndex: (destination, rows) => optionsRef.current.rowIndex(destination, rows),
      canScrollTo: (destination, index) =>
        optionsRef.current.canScrollTo?.(destination, index) ?? true,
      onUnreachable: (destination) => optionsRef.current.onUnreachable?.(destination),
      onScrolled: (destination, rowId) => optionsRef.current.onScrolled?.(destination, rowId),
      onLanded: (destination, rowId) => optionsRef.current.onLanded?.(destination, rowId),
      holdsLanding: (destination) => optionsRef.current.holdsLanding?.(destination) ?? false,
      onCancelled: (destination, reason) => optionsRef.current.onCancelled?.(destination, reason),
      schedule: (callback) => (optionsRef.current.schedule ?? defaultSchedule)(callback),
    }),
  );
  return controller;
}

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
