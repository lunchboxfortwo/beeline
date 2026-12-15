import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { Platform, type NativeScrollEvent } from 'react-native';
import { hostRowIndex } from './room-message-store';
import { transcriptBodyIndex, transcriptListIndex } from './transcript-row-part';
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
  /** The list has reported this message body as viewable. */
  isRowViewable?: (rowId: string) => boolean;
  tailPinThreshold: number;
  /** The reader reached or left the newest row; `caughtUp` when they scrolled back to it. */
  observeTailPinned: (pinned: boolean, caughtUp: boolean) => void;
};

/** The next drawn frame where the host has one. */
function nextFrame(): Promise<void> {
  return new Promise(resolve => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve());
    else resolve();
  });
}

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
  const pendingJump = useRef<string | null>(null);
  const pendingFlash = useRef<((viewport?: ScrollShape) => void) | null>(null);
  const loadedRef = useRef(false);
  const lastViewport = useRef<ScrollShape | null>(null);
  const lastAndroidContentHeightRef = useRef<number | null>(null);
  const tailPinnedListenersRef = useRef(new Set<(pinned: boolean) => void>());
  const tailGrowthListenersRef = useRef(new Set<(delta: number) => void>());
  const latest = useRef(opts);
  latest.current = opts;

  const notifyTailPinned = useCallback((pinned: boolean) => {
    for (const listener of tailPinnedListenersRef.current) listener(pinned);
  }, []);

  useLayoutEffect(() => {
    pinnedRef.current = !latest.current.messageAnchorId;
    notifyTailPinned(pinnedRef.current);
    jumpingRef.current = false;
    handledRef.current = null;
    pendingJump.current = null;
    pendingFlash.current = null;
    loadedRef.current = false;
    lastViewport.current = null;
    lastAndroidContentHeightRef.current = null;
    jumpRef.current += 1;
  }, [opts.decodedId, notifyTailPinned]);

  const setPinned = useCallback((pinned: boolean, caughtUp = false) => {
    const wasPinned = pinnedRef.current;
    pinnedRef.current = pinned;
    if (!pinned) lastAndroidContentHeightRef.current = null;
    else if (!wasPinned) lastAndroidContentHeightRef.current = listRef.current?.getChildContainerDimensions?.().height ?? null;
    notifyTailPinned(pinned);
    latest.current.observeTailPinned(pinned, caughtUp);
  }, [notifyTailPinned]);

  const subscribeTailPinned = useCallback((listener: (pinned: boolean) => void) => {
    tailPinnedListenersRef.current.add(listener);
    listener(pinnedRef.current);
    return () => {
      tailPinnedListenersRef.current.delete(listener);
    };
  }, []);

  const subscribeTailGrowth = useCallback((listener: (delta: number) => void) => {
    tailGrowthListenersRef.current.add(listener);
    return () => {
      tailGrowthListenersRef.current.delete(listener);
    };
  }, []);

  /** Bring `index` into view; flash it when it is a jump the reader asked for. */
  const scrollToRow = useCallback((index: number, viewPosition: number, flash: boolean, initial = false) => {
    const list = listRef.current;
    const id = latest.current.rowsRef.current[index]?.id;
    if (!list || !id) return;
    const jump = ++jumpRef.current;
    jumpingRef.current = true;
    // A jump shows the message's head row, so the day caption and byline
    // come into view with the text.
    const head = transcriptListIndex(index);
    const bodyIndex = transcriptBodyIndex(index);
    // The jump is done when the message itself shows, not its byline alone:
    // by the list's measured layout where it has one, else its visible rows.
    const visible = (viewport?: ScrollShape) => {
      if (latest.current.rowsRef.current[index]?.id !== id) return false;
      const { startIndex, endIndex } = list.computeVisibleIndices();
      if (bodyIndex < startIndex || bodyIndex > endIndex) return false;
      const box = list.getLayout?.(bodyIndex);
      if (!box) return viewport === undefined;
      const top = list.getFirstItemOffset() + box.y;
      const offset = viewport?.contentOffset.y ?? list.getAbsoluteLastScrollOffset();
      const height = viewport?.layoutMeasurement.height ?? list.getWindowSize().height;
      // Its top edge on screen: a jump that stops short leaves it half under the edge.
      return top >= offset - 1 && top < offset + height;
    };
    const flashIfVisible = (viewport?: ScrollShape) => {
      if (pendingFlash.current !== flashIfVisible || !visible(viewport)) return;
      pendingFlash.current = null;
      latest.current.flash(id);
    };
    pendingFlash.current = flash ? flashIfVisible : null;
    const body = initial ? list.getLayout?.(bodyIndex) : undefined;
    const measuredBody = body?.isHeightMeasured && body.isWidthMeasured;
    if (Platform.OS === 'android' && measuredBody && index === latest.current.rowsRef.current.length - 1 &&
        body.height < list.getWindowSize().height) {
      // The recycler's projected offset can already include the newest body
      // while Android is still showing its predecessor. Verify the native
      // viewport or let the list place its end, including cells it has yet to engage.
      jumpingRef.current = false;
      setPinned(true);
      const viewport = lastViewport.current;
      if (viewport && tailDistance(viewport) <= latest.current.tailPinThreshold && visible(viewport)) flashIfVisible(viewport);
      else void list.scrollToEnd({ animated: false });
      return;
    }
    setPinned(false);
    if (initial && body && list.computeVisibleIndices().startIndex <= head && visible() &&
        (measuredBody || latest.current.isRowViewable?.(id))) {
      // Near the tail, FlashList can clamp the offset and still show both parts of the target row.
      jumpingRef.current = false;
      flashIfVisible();
      return;
    }
    // Measuring the target does not measure the rows before it. Resolve its
    // index directly so FlashList can correct the offset as those rows lay out.
    const attempt = async (left: number): Promise<void> => {
      await list.scrollToIndex({ index: head, viewPosition, animated: false });
      if (jump !== jumpRef.current || left === 0) return;
      await nextFrame();
      if (jump === jumpRef.current && !visible()) await attempt(left - 1);
    };
    void attempt(2)
      .catch(() => undefined)
      .then(() => {
        if (jump !== jumpRef.current) return;
        jumpingRef.current = false;
        // Retries can run out with only the byline on screen: flash the
        // message only when its body is actually showing.
        flashIfVisible();
        pendingFlash.current = null;
      });
  }, [setPinned]);

  const { notificationMessageId, notificationResponseId, rows, openingReady, surfaceReady, decodedId } = opts;
  const targetKey = useMemo(() => {
    const messageId = notificationMessageId?.trim();
    return messageId ? `${notificationResponseId ?? messageId}:${messageId}` : null;
  }, [notificationMessageId, notificationResponseId]);
  /** The row a fresh list opens on: the jump target when it is already loaded. */
  const initialRowId = useMemo(() => {
    const messageId = opts.messageAnchorId;
    if (!messageId) return undefined;
    return rows[hostRowIndex(rows, opts.hostIdsRef.current, messageId)]?.id;
  }, [opts.messageAnchorId, opts.hostIdsRef, rows]);
  const initialRowIdRef = useRef(initialRowId);
  initialRowIdRef.current = initialRowId;
  if (rows.length === 0) {
    loadedRef.current = false;
    lastViewport.current = null;
  }

  useLayoutEffect(() => {
    const messageId = notificationMessageId?.trim();
    if (!surfaceReady || !targetKey || !messageId || handledRef.current === targetKey) return;
    const index = hostRowIndex(rows, latest.current.hostIdsRef.current, messageId);
    if (index < 0 && !openingReady) return;
    handledRef.current = targetKey;
    if (index < 0) {
      pendingJump.current = null;
      // Too old to be loaded: the list stays on the newest rows it opened on.
      latest.current.finishTargetJump();
      if (!initialRowIdRef.current) {
        pinnedRef.current = true;
        notifyTailPinned(true);
      }
      return;
    }
    if (loadedRef.current) scrollToRow(index, 0, true);
    else pendingJump.current = messageId;
  }, [targetKey, notificationMessageId, rows, openingReady, surfaceReady, decodedId, scrollToRow]);

  const onLoad = useCallback(() => {
    loadedRef.current = true;
    const messageId = pendingJump.current;
    pendingJump.current = null;
    if (!messageId) return;
    // A Room read can move the target while the list is still measuring.
    const { rowsRef, hostIdsRef, openingReady, finishTargetJump } = latest.current;
    const index = hostRowIndex(rowsRef.current, hostIdsRef.current, messageId);
    if (index >= 0) scrollToRow(index, 0, true, initialRowIdRef.current === rowsRef.current[index]?.id);
    else if (openingReady) finishTargetJump();
    else handledRef.current = null;
  }, [scrollToRow]);

  const observeScroll = useCallback((event: ScrollShape) => {
    const previous = lastViewport.current;
    lastViewport.current = event;
    // A native viewport can confirm the measured jump after the JavaScript
    // frame that issued it, or before FlashList resolves an index scroll.
    if (Platform.OS !== 'web') pendingFlash.current?.(event);
    if (jumpingRef.current) return;
    const pinned = tailDistance(event) <= latest.current.tailPinThreshold;
    // In-place content growth (for example a streaming draft expanding above
    // the newest reply) or a shrinking viewport can temporarily widen the gap
    // to the tail before the scroll offset catches up. Keep a pinned reader
    // anchored unless they are scrolling or the offset actually moved upward.
    if (!pinned && pinnedRef.current && !draggingRef.current && previous !== null &&
        event.contentOffset.y >= previous.contentOffset.y - 1) {
      return;
    }
    if (pinned !== pinnedRef.current) setPinned(pinned, pinned && draggingRef.current);
  }, [setPinned]);

  /** A real drag or wheel: the reader owns the list, any jump in flight stops. */
  const readerScrolled = useCallback((dragging: boolean) => {
    draggingRef.current = dragging;
    if (!dragging || (!jumpingRef.current && !pendingFlash.current)) return;
    jumpRef.current += 1;
    jumpingRef.current = false;
    pendingFlash.current = null;
    latest.current.finishTargetJump();
  }, []);

  const scrollAndroidTailDirectly = (list: RoomSendListRef): boolean => {
    // When the reader is already at the tail on Android, call the native
    // ScrollView's scrollToEnd directly instead of FlashList's scrollToEnd.
    // A multi-paragraph growth (> drawDistance) can temporarily push lastIndex
    // outside FlashList's engagedIndices before native onScroll reaches JS;
    // FlashList's scrollToEnd then runs scrollToIndex, which clamps to
    // getMaxScrollOffset() (omitting contentContainerStyle.paddingBottom, 8 dp)
    // and holds the viewport 8 dp (~21 px) short of the true bottom for 200 ms.
    const nativeScroll = list.getNativeScrollRef?.() as {
      scrollToEnd?: (options?: { animated?: boolean }) => void;
    } | null | undefined;
    if (typeof nativeScroll?.scrollToEnd !== 'function') return false;
    nativeScroll.scrollToEnd({ animated: false });
    return true;
  };

  const toNewest = useCallback(() => {
    const wasPinned = pinnedRef.current;
    jumpRef.current += 1;
    jumpingRef.current = false;
    pendingFlash.current = null;
    setPinned(true);
    const list = listRef.current;
    if (!list) return;
    if (Platform.OS === 'android' && wasPinned && scrollAndroidTailDirectly(list)) return;
    list.scrollToEnd({ animated: false });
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

  const syncWebScrollToBottom = (list: RoomSendListRef): boolean => {
    const nativeRef = list.getNativeScrollRef?.() as { getScrollableNode?: () => unknown } | null | undefined;
    const node = (list.getScrollableNode?.() ?? nativeRef?.getScrollableNode?.()) as {
      scrollTop?: number;
      scrollHeight?: number;
      clientHeight?: number;
    } | null | undefined;
    if (!node || typeof node.scrollHeight !== 'number' || typeof node.clientHeight !== 'number') {
      return false;
    }
    const targetTop = Math.max(0, node.scrollHeight - node.clientHeight);
    if (Math.abs((node.scrollTop ?? 0) - targetTop) > 0.5) {
      node.scrollTop = targetTop;
    }
    return true;
  };

  /** Keep a pinned reader aligned to the tail on the same layout commit as a growing cell. */
  const syncTailLayout = useCallback(() => {
    const list = listRef.current;
    if (!list) return;
    if (Platform.OS === 'android') {
      const nextHeight = list.getChildContainerDimensions?.().height;
      if (typeof nextHeight !== 'number' || nextHeight <= 0) return;
      const prevHeight = lastAndroidContentHeightRef.current;
      if (prevHeight === null || !loadedRef.current || !pinnedRef.current || jumpingRef.current || draggingRef.current) {
        lastAndroidContentHeightRef.current = nextHeight;
        return;
      }
      const delta = nextHeight - prevHeight;
      if (delta < 0) {
        lastAndroidContentHeightRef.current = nextHeight;
        return;
      }
      // Keep the prior baseline across sub-threshold positive deltas so
      // fractional growth accumulates instead of drifting short.
      if (delta > 0.5) {
        lastAndroidContentHeightRef.current = nextHeight;
        for (const listener of tailGrowthListenersRef.current) listener(delta);
      }
      return;
    }
    if (Platform.OS !== 'web') return;
    if (!loadedRef.current || !pinnedRef.current || jumpingRef.current || draggingRef.current) return;
    if (latest.current.rowsRef.current.length === 0) return;
    syncWebScrollToBottom(list);
  }, []);

  const followTail = useCallback(() => {
    const list = listRef.current;
    if (!list || !loadedRef.current || !pinnedRef.current || jumpingRef.current || draggingRef.current) return;
    if (Platform.OS === 'web' && syncWebScrollToBottom(list)) return;
    if (Platform.OS === 'android' && scrollAndroidTailDirectly(list)) return;
    list.scrollToEnd({ animated: false });
  }, []);

  // One object per opening row, so the list and its callers keep stable inputs.
  return useMemo(() => ({
    listRef, initialRowId, onLoad, observeScroll, readerScrolled, scrollToRow, toNewest, toNewestWhenShown, followTail, syncTailLayout, subscribeTailPinned, subscribeTailGrowth,
    isPinnedToTail: () => pinnedRef.current,
    isJumping: () => jumpingRef.current,
    isReaderScrolling: () => draggingRef.current,
  }), [initialRowId, onLoad, observeScroll, readerScrolled, scrollToRow, toNewest, toNewestWhenShown, followTail, syncTailLayout, subscribeTailPinned, subscribeTailGrowth]);
}
