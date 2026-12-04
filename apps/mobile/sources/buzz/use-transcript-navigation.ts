import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import type { NativeScrollEvent } from 'react-native';
import { hostRowIndex } from './room-message-store';
import type { ChatDisplayMessage } from './room-view-presentation';
import type { RoomSendListRef } from './room-send-list';

export type TranscriptNavigationOptions = {
  decodedId: string;
  rows: readonly ChatDisplayMessage[];
  rowsRef: { current: readonly ChatDisplayMessage[] };
  hostIdsRef: { current: ReadonlyMap<string, string> };
  /** This Room's surface is loaded for a known viewer. */
  surfaceReady: boolean;
  /** The opening read has settled for this Room, so a missing target is really missing. */
  openingReady: boolean;
  messageAnchorId: string;
  notificationMessageId?: string;
  notificationResponseId?: string;
  finishTargetJump: () => void;
  /** Flash the row a jump landed on. */
  flash: (rowId: string) => void;
  tailPinThreshold: number;
  /** The reader reached or left the newest row; `caughtUp` when they scrolled back to it. */
  observeTailPinned: (pinned: boolean, caughtUp: boolean) => void;
};

type ScrollShape = Pick<NativeScrollEvent, 'contentOffset' | 'contentSize' | 'layoutMeasurement'>;

/** Distance from the viewport's bottom edge to the end of the content. */
export function tailDistance({ contentOffset, contentSize, layoutMeasurement }: ScrollShape): number {
  return Math.max(0, contentSize.height - layoutMeasurement.height - contentOffset.y);
}

/**
 * Jumps and the reader's tail state for the plain transcript list. The list
 * owns landing, following and anchoring; this only asks it to show one row.
 */
export function useTranscriptNavigation(opts: TranscriptNavigationOptions) {
  const listRef = useRef<RoomSendListRef>(null);
  // A list that opens on a jump target is not at the newest row.
  const pinnedRef = useRef(!opts.messageAnchorId);
  const draggingRef = useRef(false);
  // A jump in flight owns the list until it lands or the reader takes over.
  const jumpRef = useRef(0);
  const jumpingRef = useRef(false);
  const handledRef = useRef<string | null>(null);
  const latest = useRef(opts);
  latest.current = opts;

  useLayoutEffect(() => {
    pinnedRef.current = !latest.current.messageAnchorId;
    jumpingRef.current = false;
    handledRef.current = null;
    jumpRef.current += 1;
  }, [opts.decodedId]);

  const setPinned = useCallback((pinned: boolean, caughtUp = false) => {
    pinnedRef.current = pinned;
    latest.current.observeTailPinned(pinned, caughtUp);
  }, []);

  /** Bring `index` into view; flash it when it is a jump the reader asked for. */
  const scrollToRow = useCallback((index: number, viewPosition: number, flash: boolean) => {
    const list = listRef.current;
    const id = latest.current.rowsRef.current[index]?.id;
    if (!list || !id) return;
    const jump = ++jumpRef.current;
    jumpingRef.current = true;
    setPinned(false);
    // The list draws each message as a head row and a body row; a jump shows
    // the head, so the day caption and byline come into view with the text.
    const head = 2 * index;
    const visible = () => {
      const { startIndex, endIndex } = list.computeVisibleIndices();
      // The jump is done when the message itself shows, not its byline alone.
      return head + 1 >= startIndex && head + 1 <= endIndex;
    };
    void list.scrollToIndex({ index: head, viewPosition, animated: false })
      // Rows above can still be estimated: one more pass after they measure.
      .then(() => (jump === jumpRef.current && !visible() ? list.scrollToIndex({ index: head, viewPosition, animated: false }) : undefined))
      .catch(() => undefined)
      .then(() => {
        if (jump !== jumpRef.current) return;
        jumpingRef.current = false;
        if (flash) latest.current.flash(id);
      });
  }, [setPinned]);

  const { notificationMessageId, notificationResponseId, rows, openingReady, surfaceReady, decodedId } = opts;
  const targetKey = useMemo(() => {
    const messageId = notificationMessageId?.trim();
    return messageId ? `${notificationResponseId ?? messageId}:${messageId}` : null;
  }, [notificationMessageId, notificationResponseId]);
  const pendingJump = useRef<number | null>(null);
  /** The row a fresh list opens on: the jump target when it is already loaded. */
  const initialRowId = useMemo(() => {
    const messageId = opts.messageAnchorId;
    if (!messageId) return undefined;
    return rows[hostRowIndex(rows, opts.hostIdsRef.current, messageId)]?.id;
  }, [opts.messageAnchorId, opts.hostIdsRef, rows]);
  const initialRowIdRef = useRef(initialRowId);
  initialRowIdRef.current = initialRowId;
  // Set once the list has laid out its rows; a jump before that waits for it.
  const loadedRef = useRef(false);
  if (rows.length === 0) loadedRef.current = false;

  useLayoutEffect(() => {
    const messageId = notificationMessageId?.trim();
    if (!surfaceReady || !targetKey || !messageId || handledRef.current === targetKey) return;
    const index = hostRowIndex(rows, latest.current.hostIdsRef.current, messageId);
    if (index < 0 && !openingReady) return;
    handledRef.current = targetKey;
    if (index < 0) {
      // Too old to be loaded: the list stays on the newest rows it opened on.
      latest.current.finishTargetJump();
      if (!initialRowIdRef.current) pinnedRef.current = true;
      return;
    }
    if (loadedRef.current) scrollToRow(index, 0, true);
    else pendingJump.current = index;
  }, [targetKey, notificationMessageId, rows, openingReady, surfaceReady, decodedId, scrollToRow]);

  const onLoad = useCallback(() => {
    loadedRef.current = true;
    const index = pendingJump.current;
    pendingJump.current = null;
    if (index !== null) scrollToRow(index, 0, true);
  }, [scrollToRow]);

  const observeScroll = useCallback((event: ScrollShape) => {
    if (jumpingRef.current) return;
    const pinned = tailDistance(event) <= latest.current.tailPinThreshold;
    if (pinned !== pinnedRef.current) setPinned(pinned, pinned && draggingRef.current);
  }, [setPinned]);

  /** A real drag or wheel: the reader owns the list, any jump in flight stops. */
  const readerScrolled = useCallback((dragging: boolean) => {
    draggingRef.current = dragging;
    if (!dragging || !jumpingRef.current) return;
    jumpRef.current += 1;
    jumpingRef.current = false;
    latest.current.finishTargetJump();
  }, []);

  const toNewest = useCallback(() => {
    jumpRef.current += 1;
    jumpingRef.current = false;
    setPinned(true);
    listRef.current?.scrollToEnd({ animated: false });
  }, [setPinned]);

  // Your own send shows at the newest row once the list has it.
  const ownSendRef = useRef<string | null>(null);
  const toNewestWhenShown = useCallback((rowId: string) => {
    ownSendRef.current = rowId;
    if (!latest.current.rowsRef.current.some(row => row.id === rowId)) return;
    ownSendRef.current = null;
    toNewest();
  }, [toNewest]);
  useLayoutEffect(() => {
    const id = ownSendRef.current;
    if (!id || !rows.some(row => row.id === id)) return;
    ownSendRef.current = null;
    toNewest();
  }, [rows, toNewest]);

  const followTail = useCallback(() => {
    if (pinnedRef.current && !jumpingRef.current) listRef.current?.scrollToEnd({ animated: false });
  }, []);

  // One object per opening row, so the list and its callers keep stable inputs.
  return useMemo(() => ({
    listRef, initialRowId, onLoad, observeScroll, readerScrolled, scrollToRow, toNewest, toNewestWhenShown, followTail,
    isPinnedToTail: () => pinnedRef.current,
    isJumping: () => jumpingRef.current,
    isReaderScrolling: () => draggingRef.current,
  }), [initialRowId, onLoad, observeScroll, readerScrolled, scrollToRow, toNewest, toNewestWhenShown, followTail]);
}
