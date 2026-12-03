import { scheduleAnimationFrame } from './host-scheduler';
export { desktopTranscriptList } from './transcript-scroll-adapters';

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

/** The calls a platform list answers. Implemented by the phone and desktop list adapters. */
export type TranscriptScrollList = {
  /** Whether `rowId` is measured and positioned at `align` (clamped at scroll bounds),
   * or null when the adapter cannot verify geometry. */
  isRowAligned?(rowId: string, align: TranscriptRowAlign): boolean | null;
  toNewest(): void;
  /** False if unreachable/unmeasured, true for a native request, synced after a DOM move,
   * or no-op when the requested alignment cannot move the viewport. */
  toRow(index: number, rowId: string, align: TranscriptRowAlign): boolean | 'no-op' | 'synced' | Promise<boolean>;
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
  /** Programmatic requests can change the pin before the first scroll frame. */
  onTailPinnedChange?(pinned: boolean): void;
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
  /** Enter a live call at its tail unless the reader deliberately chose history. */
  enterCall(): boolean;
  /** Follow a measured DOM resize while pinned. */
  followNow(): void;
  cancel(): void;
  /** The room changed: drop the request and the visible rows, no callbacks. */
  reset(): void;
  /** Re-attempt the active request after a layout change. */
  observeLayout(): void;
  observeVisibleRows(rows: readonly Row[]): void;
  /** Returns true when a reader scroll crosses from history to the live tail. */
  observeTailPinned(pinned: boolean): boolean;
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
  userScrollEnded(): void;
  active(): TranscriptScrollDestination | null;
  /** A row request owns the list. */
  isLanding(): boolean;
  /** A landed row is held in place (`holdsLanding`). */
  isHoldingLanding(): boolean;
  isPinnedToTail(): boolean;
  isUserDragging(): boolean;
  isUserScrolling(): boolean;
};

/** Explicit jumps wait for the matching visible row. The list owns anchoring between requests. */
export function createTranscriptScrollController<Row extends TranscriptScrollRow>(
  options: TranscriptScrollControllerOptions<Row>,
): TranscriptScrollController<Row> {
  const schedule = options.schedule ?? scheduleAnimationFrame;
  let pending: TranscriptScrollDestination | null = null;
  let requestedRow: string | null = null;
  let pinned = true;
  let settling = false;
  const setPinned = (next: boolean) => {
    if (next === pinned) return;
    pinned = next;
    options.onTailPinnedChange?.(next);
  };
  let dragging = false;
  let wheel = false;
  let held = false;
  let gesture = 0;
  const cancel = (reason: TranscriptScrollCancelReason) => {
    if (pending) options.onCancelled?.(pending, reason);
    pending = null;
    requestedRow = null;
    settling = false;
    held = false;
  };
  const land = (destination: TranscriptRowDestination, rowId: string) => {
    pending = null;
    requestedRow = null;
    settling = false;
    held = Boolean(options.holdsLanding?.(destination));
    options.onLanded?.(destination, rowId);
  };
  const perform = () => {
    const target = pending;
    const list = options.list();
    if (!target || !list) return;
    if (target.kind === 'newest') {
      if (target.untilRowId && !options.rows().some(row => row.id === target.untilRowId)) return;
      list.toNewest();
      pending = null;
    } else if (target.kind === 'offset') {
      list.toOffset(target.offset);
      pending = null;
    } else {
      const rows = options.rows();
      const index = options.rowIndex(target, rows);
      const row = rows[index];
      if (!row || options.canScrollTo?.(target, index) === false) {
        options.onUnreachable?.(target);
        return;
      }
      if (requestedRow === row.id) return;
      const align = target.kind === 'message' ? target.align : 'top';
      const result = list.toRow(index, row.id, align);
      if (!result) return;
      requestedRow = row.id;
      options.onScrolled?.(target, row.id);
      if (typeof result === 'object') {
        settling = true;
        void result.then(visible => {
          if (pending !== target || requestedRow !== row.id) return;
          settling = false;
          if (visible) land(target, row.id);
          else requestedRow = null;
        }).catch(() => { if (pending === target) cancel('cancelled'); });
      } else if (list.isRowAligned?.(row.id, align)) land(target, row.id);
    }
  };
  const request = (target: TranscriptScrollDestination) => {
    cancel('replaced');
    setPinned(target.kind === 'newest');
    pending = target;
    if (target.kind === 'offset') perform();
    else schedule(() => { if (target === pending) perform(); });
  };
  const follow = () => { if (pinned && !dragging && !held && !pending) options.list()?.toNewest(); };
  return {
    request, followNow: follow,
    enterCall() {
      if (!pinned || dragging) return false;
      request({ kind: 'newest' });
      return true;
    },
    reset() {
      cancel('cancelled');
      setPinned(true);
      dragging = false;
      wheel = false;
    },
    cancel: () => cancel('cancelled'),
    observeLayout: perform,
    observeVisibleRows(rows) {
      if (!settling && pending && (pending.kind === 'message' || pending.kind === 'firstUnread') &&
          requestedRow && rows.some(row => row.id === requestedRow)) land(pending, requestedRow);
    },
    observeTailPinned(next) {
      if (pending?.kind === 'message' || held) return false;
      const caughtUp = next && !pinned && (dragging || wheel);
      pinned = next;
      return caughtUp;
    },
    dragStarted() {
      ++gesture;
      dragging = true;
      cancel('drag');
    },
    dragEnded(momentumMayFollow) {
      const current = ++gesture;
      if (!momentumMayFollow) dragging = false;
      else schedule(() => { if (gesture === current) dragging = false; });
    },
    momentumStarted() { ++gesture; },
    momentumEnded() { dragging = false; },
    userScrolled() {
      wheel = true;
      cancel('drag');
    },
    userScrollEnded() { wheel = false; },
    active: () => pending,
    isLanding: () => pending?.kind === 'message' || pending?.kind === 'firstUnread',
    isHoldingLanding: () => held,
    isPinnedToTail: () => pinned,
    isUserDragging: () => dragging,
    isUserScrolling: () => dragging || wheel,
  };
}
