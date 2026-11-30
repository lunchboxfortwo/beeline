import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  useState,
} from 'react';
import {
  Platform,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type StyleProp,
  type ViewStyle,
  type ViewToken,
} from 'react-native';
import { KeyboardChatScrollView } from 'react-native-keyboard-controller';
import type { SharedValue } from 'react-native-reanimated';
import { FlashList, type FlashListProps, type FlashListRef } from '@shopify/flash-list';
import { YStack } from 'tamagui';
import { AndroidChatScrollView, IOSChatScrollView, hasAndroidChatChrome } from '@/ui/grammar-chat-keyboard';
import { ContainedList } from '@/ui/grammar';
import { OpeningScrollGuard } from './opening-scroll-guard';
import { normalizeContentContainerStyle } from './room-send-list-layout';
import type { ChatDisplayMessage } from './room-view-presentation';
import { hasCardBody, isPillMessage } from './transcript-pills';

type PendingSend = { message: ChatDisplayMessage; key: string };

/** Coarse immutable recycling buckets for FlashList cell reuse. */
export type TranscriptItemType = 'prose' | 'pill' | 'activity' | 'card';

/** Classify a transcript row into one of four stable recycling buckets. */
export function transcriptItemType(item: ChatDisplayMessage): TranscriptItemType {
  if (item.pillRun || isPillMessage(item)) return 'pill';
  if (item.isAgentActivity) return 'activity';
  if (hasCardBody(item) && (!item.choice || item.choice.mode === 'poll' || item.choice.runId)) {
    return 'card';
  }
  return 'prose';
}

/**
 * Ephemeral single-pass optimistic send holder. The provisional message appends
 * directly into the chronological transcript data under a stable key; when the
 * signed outbox/server row arrives it inherits that exact key in-place without
 * mounting a separate header preview cell or waiting on a two-step handoff.
 */
export class RoomSendPreview {
  private value: PendingSend | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly keys = new Map<string, string>();
  private disposed = false;

  activate(): void {
    this.disposed = false;
  }

  snapshot = () => this.value;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private publish() {
    for (const listener of this.listeners) listener();
  }

  show(message: ChatDisplayMessage): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.keys.set(message.id, message.id);
    this.value = {
      message: { ...message, isPendingSend: true, isNew: false },
      key: message.id,
    };
    this.publish();
    return Promise.resolve();
  }

  reconcile(from: string, to: string): void {
    if (this.value?.message.id !== from) return;
    this.keys.set(to, this.value.key);
    this.value = { ...this.value, message: { ...this.value.message, id: to } };
    this.publish();
  }

  key(id: string): string {
    return this.keys.get(id) ?? id;
  }

  retainKeys(ids: ReadonlySet<string>): void {
    for (const id of this.keys.keys()) {
      if (!ids.has(id) && this.value?.message.id !== id) this.keys.delete(id);
    }
  }

  remove(id: string): void {
    if (this.value?.message.id !== id) return;
    this.value = null;
    this.publish();
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    this.value = null;
    this.keys.clear();
  }
}

export type RoomSendListRowLayout = { y: number; height: number };

export type RoomSendListScrollMeta = {
  /** True when the reported tail gap comes from content growth, viewport shrink,
   * or IME/MVCP settlement while pinned rather than a reader upward scroll. */
  layoutLag: boolean;
};

export type RoomSendListRef = {
  /** Scroll to a chronological offset (`0` = oldest/top, `maxOffset` = newest/bottom). */
  scrollToOffset(params: { offset: number; animated?: boolean }): void;
  /** Cancellable one-shot scroll to a chronological `data` index (`0` = oldest, viewPosition `0` = top, `0.5` = center). */
  scrollToIndex(params: { index: number; viewPosition?: number; animated?: boolean }): void;
  /** Scroll synchronously to the newest/bottom end of the transcript. */
  scrollToEnd(params?: { animated?: boolean }): void;
  /** Measured layout of `rowId` in chronological coordinates (`y = 0` at top), or undefined if unmeasured. */
  getRowLayout(rowId: string): RoomSendListRowLayout | undefined;
  /** Whether FlashList has measured the row's real height. */
  isRowMeasured(rowId: string): boolean;
  /** Current list viewport height (excluding native floating chrome inset). */
  getViewportHeight(): number;
  /** Current total scrollable content height (including any active collapse slack). */
  getContentHeight(): number;
};

type ListScrollEvent = NativeSyntheticEvent<NativeScrollEvent>;

type RenderItemFn = (info: {
  item: ChatDisplayMessage;
  index: number;
  separators: { highlight(): void; unhighlight(): void; updateProps(): void };
}) => React.ReactElement | null;

type Props = Omit<
  FlashListProps<ChatDisplayMessage>,
  | 'data'
  | 'renderItem'
  | 'inverted'
  | 'maintainVisibleContentPosition'
  | 'onViewableItemsChanged'
  | 'onScroll'
  | 'onStartReached'
  | 'onEndReached'
  | 'getItemType'
> & {
  /** Transcript rows in chronological order (`[oldest, ..., newest]`). */
  data: ChatDisplayMessage[];
  preview: RoomSendPreview;
  extraContentPadding?: SharedValue<number>;
  keyboardOffset?: number;
  keyboardPinThreshold?: number;
  onVisibleHeightChange?: (height: number) => void;
  renderItem?: RenderItemFn | null;
  /** Keep short transcripts anchored at the visual top (threads with a lead block, detached jump windows). */
  headAligned?: boolean;
  /** Returns true when synchronous layout commits should keep the viewport pinned to the newest tail. */
  pinTailOnLayout?: () => boolean;
  /** True on the render before an opening unread or message-anchor landing registers. */
  openingLandingPending?: boolean;
  /** Chronological index to land on frame 1 (e.g. first unread row or message anchor). */
  initialScrollTargetIndex?: number | null;
  /** Notifies the scroll controller after FlashList commits a layout pass. */
  onLayoutCommitted?: () => void;
  /** Forwarded from ListPad; applied as chronological top/bottom/horizontal padding. */
  contentContainerStyle?: StyleProp<ViewStyle>;
  /** Accepted from ListPad for API compatibility; chronological flexGrow already fills empty state. */
  emptyContentContainerStyle?: StyleProp<ViewStyle>;
  /** Called when the reader reaches the oldest (visual top) end of loaded history. */
  onStartReached?: (() => void) | null;
  onScroll?: ((event: ListScrollEvent, meta?: RoomSendListScrollMeta) => void) | null;
  onViewableItemsChanged?: ((info: {
    viewableItems: ViewToken<ChatDisplayMessage>[];
    changed: ViewToken<ChatDisplayMessage>[];
  }) => void) | null;
  /** Web wheel/touch handlers forwarded onto the underlying ScrollView. */
  onWheel?: (event: unknown) => void;
  onTouchMove?: (event: unknown) => void;
};

const separators = { highlight() {}, unhighlight() {}, updateProps() {} };

const MVCP_CONFIG = {
  disabled: false,
  startRenderingFromBottom: false,
} as const;

// Push FlashList's initial index scroll past the bottom of even a multi-screen
// newest message so the ScrollView clamps cleanly to the visual tail instead of
// stopping at the top edge of a tall last item.
const INITIAL_TAIL_SCROLL_PARAMS = { viewOffset: 100_000 } as const;

function renderSlot(
  slot: React.ComponentType<any> | React.ReactElement | null | undefined,
): React.ReactElement | null {
  if (!slot) return null;
  return React.isValidElement(slot) ? slot : React.createElement(slot);
}

/**
 * Single-pass, non-inverted, bottom-anchored phone transcript engine backed by
 * `@shopify/flash-list` v2.
 *
 * Rows, offsets, row layouts, and slots operate in chronological coordinates
 * end-to-end (`0` = oldest/top, `maxOffset` = newest/bottom). Native keyboard
 * and composer chrome deltas are owned by `KeyboardChatScrollView`, while a
 * single synchronous `onCommitLayoutEffect` handles tail pinning and list-level
 * collapse anchor preservation.
 */
export const RoomSendList = forwardRef<RoomSendListRef, Props>(function RoomSendList(
  {
    data,
    preview,
    extraContentPadding,
    onVisibleHeightChange,
    keyboardOffset,
    keyboardPinThreshold,
    keyExtractor,
    renderItem,
    headAligned = false,
    pinTailOnLayout,
    openingLandingPending = false,
    initialScrollTargetIndex,
    onLayoutCommitted,
    ListHeaderComponent,
    ListFooterComponent,
    ListEmptyComponent,
    contentContainerStyle,
    emptyContentContainerStyle: _emptyContentContainerStyle,
    onLayout,
    onContentSizeChange,
    onScroll,
    onScrollBeginDrag,
    onScrollEndDrag,
    onMomentumScrollEnd,
    onViewableItemsChanged,
    onStartReached,
    onStartReachedThreshold,
    onWheel,
    onTouchMove,
    ...props
  },
  ref,
) {
  const flashListRef = useRef<FlashListRef<ChatDisplayMessage>>(null);
  const pending = useSyncExternalStore(preview.subscribe, preview.snapshot, preview.snapshot);

  const ids = useMemo(() => new Set(data.map((message) => message.id)), [data]);

  // Chronological order: index 0 is oldest, last index is newest (plus an
  // uncommitted optimistic send appended directly in its final tail slot).
  const chronologicalData = useMemo(() => {
    if (pending && !ids.has(pending.message.id)) return [...data, pending.message];
    return data;
  }, [data, ids, pending]);

  const itemTypesByKeyRef = useRef(new Map<string, TranscriptItemType>());
  const measuredRowHeightsRef = useRef(new Map<string, number>());

  const resolveKey = useCallback(
    (item: ChatDisplayMessage, index: number) =>
      keyExtractor?.({ ...item, id: preview.key(item.id) }, index) ?? preview.key(item.id),
    [keyExtractor, preview],
  );

  // Blank space under the newest row that stands in for an in-place collapse
  // (e.g. closing an open pill) near the tail, so the shorter content does not
  // clamp the scroll offset and pull everything above the collapse down. It
  // trims smoothly as the reader scrolls away from the tail, strictly from
  // below the viewport.
  const [tailSlack, setTailSlack] = useState(0);
  const tailSlackRef = useRef(0);
  tailSlackRef.current = tailSlack;
  // When FlashList shrinks its child container before our commit-time spacer
  // mounts, the host ScrollView can clamp scrollY downward in commit 1 before
  // commit 2 mounts tailSlack. Restore the exact pre-collapse scrollY
  // synchronously before paint and ignore any stale clamped scroll echo.
  const pendingCollapseRestoreYRef = useRef<number | null>(null);
  const collapseRestoreGuardRef = useRef<{ restoreY: number; clampedY: number; expiresAt: number } | null>(null);

  const [initialScrollCancelled, setInitialScrollCancelled] = useState(false);
  const [openingScrollGuard] = useState(() => new OpeningScrollGuard());
  const scrollFlashToOffset = useCallback(
    (params: Parameters<FlashListRef<ChatDisplayMessage>['scrollToOffset']>[0]) => {
      openingScrollGuard.runAppScroll(() => {
        flashListRef.current?.scrollToOffset(params);
      });
    },
    [openingScrollGuard],
  );
  useEffect(() => () => openingScrollGuard.dispose(), [openingScrollGuard]);
  useEffect(() => {
    if (initialScrollCancelled) {
      openingScrollGuard.drainAfterPropCleared();
    }
  }, [initialScrollCancelled, openingScrollGuard]);

  const rowSignature = `${chronologicalData.length}:${chronologicalData[0]?.id ?? ''}:${chronologicalData.at(-1)?.id ?? ''}`;
  const prevRowSignatureRef = useRef(rowSignature);

  useLayoutEffect(() => {
    const restoreY = pendingCollapseRestoreYRef.current;
    if (restoreY === null) return;
    pendingCollapseRestoreYRef.current = null;
    if (tailSlack > 0) {
      scrollFlashToOffset({ offset: restoreY, animated: false, skipFirstItemOffset: true });
    }
  }, [scrollFlashToOffset, tailSlack]);

  useLayoutEffect(() => {
    const current = preview.snapshot();
    if (current && ids.has(current.message.id)) preview.remove(current.message.id);
    preview.retainKeys(ids);

    const activeKeys = new Set<string>();
    for (let i = 0; i < chronologicalData.length; i += 1) {
      activeKeys.add(resolveKey(chronologicalData[i]!, i));
    }
    for (const key of itemTypesByKeyRef.current.keys()) {
      if (!activeKeys.has(key)) itemTypesByKeyRef.current.delete(key);
    }
    for (const key of measuredRowHeightsRef.current.keys()) {
      if (!activeKeys.has(key)) measuredRowHeightsRef.current.delete(key);
    }
    if (prevRowSignatureRef.current !== rowSignature) {
      prevRowSignatureRef.current = rowSignature;
      pendingCollapseRestoreYRef.current = null;
      collapseRestoreGuardRef.current = null;
      if (tailSlackRef.current > 0) {
        tailSlackRef.current = 0;
        setTailSlack(0);
      }
    }
  }, [chronologicalData, ids, preview, resolveKey, rowSignature]);

  const { container, tailPad } = useMemo(
    () => normalizeContentContainerStyle(contentContainerStyle, headAligned),
    [contentContainerStyle, headAligned],
  );

  // Capture the mount-time tail index once so opening a populated read room
  // engages the newest viewport immediately on first layout.
  const initialTailIndexRef = useRef<number | undefined>(
    chronologicalData.length > 0 ? chronologicalData.length - 1 : undefined,
  );
  if (initialTailIndexRef.current === undefined && chronologicalData.length > 0) {
    initialTailIndexRef.current = chronologicalData.length - 1;
  }

  const bottomInset = useRef(0);
  const insetAtLastScroll = useRef(0);
  const [readingHistory, setReadingHistory] = useState(false);
  const viewportHeightRef = useRef(0);
  const contentHeightRef = useRef(0);
  const footerHeightRef = useRef(0);
  const nativeScrollYRef = useRef(0);
  const mvcpShiftPendingRef = useRef(false);
  const userGesturingRef = useRef(false);
  const committedContentHeightRef = useRef(0);
  const committedChildHeightRef = useRef(0);
  const committedRowSignatureRef = useRef(rowSignature);
  const tailPadRef = useRef(tailPad);
  tailPadRef.current = tailPad;

  const chronDataRef = useRef(chronologicalData);
  chronDataRef.current = chronologicalData;
  const rowSignatureRef = useRef(rowSignature);
  rowSignatureRef.current = rowSignature;

  const callbacksRef = useRef({
    onVisibleHeightChange,
    pinTailOnLayout,
    onLayoutCommitted,
    onLayout,
    onContentSizeChange,
    onScroll,
    onScrollBeginDrag,
    onScrollEndDrag,
    onMomentumScrollEnd,
    onViewableItemsChanged,
    onStartReached,
    onWheel,
    onTouchMove,
  });
  callbacksRef.current = {
    onVisibleHeightChange,
    pinTailOnLayout,
    onLayoutCommitted,
    onLayout,
    onContentSizeChange,
    onScroll,
    onScrollBeginDrag,
    onScrollEndDrag,
    onMomentumScrollEnd,
    onViewableItemsChanged,
    onStartReached,
    onWheel,
    onTouchMove,
  };

  const getViewportHeight = useCallback(() => {
    // Prefer the live ScrollView layout/scroll viewport height over FlashList's
    // cached window size so viewport shrinks (e.g. thinking bar or keyboard)
    // immediately compute the exact bottom offset.
    const height = viewportHeightRef.current || flashListRef.current?.getWindowSize?.()?.height || 0;
    return Math.max(0, height - bottomInset.current);
  }, []);

  // FlashList measures its entire host. Rows behind floating chrome are outside
  // the reader's viewport even when FlashList includes them in its candidates.
  type Token = ViewToken<ChatDisplayMessage>;
  const candidates = useRef<Token[]>([]);
  const visible = useRef(new Map<string, Token>());
  const publishVisible = useCallback(() => {
    const list = flashListRef.current;
    if (!list || !callbacksRef.current.onViewableItemsChanged) return;
    const top = nativeScrollYRef.current;
    const bottom = top + getViewportHeight();
    const first = list.getFirstItemOffset?.() ?? 0;
    const next = new Map<string, Token>();
    for (const token of candidates.current) {
      const row = token.index == null ? undefined : list.getLayout(token.index);
      if (row && first + row.y < bottom && first + row.y + row.height > top) next.set(token.key, token);
    }
    const changed = [...next.values()].filter(token => !visible.current.has(token.key));
    for (const [key, token] of visible.current) {
      if (!next.has(key)) changed.push({ ...token, isViewable: false });
    }
    visible.current = next;
    if (changed.length) callbacksRef.current.onViewableItemsChanged({ changed, viewableItems: [...next.values()] });
  }, [getViewportHeight]);

  const onContentInsetChange = useCallback((insets: { bottom: number }) => {
    bottomInset.current = insets.bottom;
    callbacksRef.current.onVisibleHeightChange?.(getViewportHeight());
    publishVisible();
  }, [getViewportHeight, publishVisible]);

  /** FlashList's measured content height excluding temporary collapse slack. */
  const getBaseContentHeight = useCallback(() => {
    const list = flashListRef.current;
    if (list && chronDataRef.current.length > 0) {
      const dims = list.getChildContainerDimensions?.();
      const firstOffset = list.getFirstItemOffset?.() ?? 0;
      if (dims && dims.height > 0) {
        return firstOffset + dims.height + footerHeightRef.current + tailPadRef.current;
      }
    }
    return Math.max(0, contentHeightRef.current - tailSlackRef.current);
  }, []);

  /**
   * Return FlashList's measured `computed` height directly whenever children
   * are measured (never clamping upward with `Math.max(contentHeightRef, computed)`),
   * so shrinking pills settle synchronously without a stale-height bounce.
   */
  const getContentHeight = useCallback(() => {
    const list = flashListRef.current;
    if (list && chronDataRef.current.length > 0) {
      const dims = list.getChildContainerDimensions?.();
      const firstOffset = list.getFirstItemOffset?.() ?? 0;
      if (dims && dims.height > 0) {
        return firstOffset + dims.height + footerHeightRef.current + tailSlackRef.current + tailPadRef.current;
      }
    }
    return contentHeightRef.current;
  }, []);

  const scrollToBottomSync = useCallback(
    (animated = false) => {
      const list = flashListRef.current;
      if (!list) return;
      const contentH = getContentHeight();
      const viewportH = getViewportHeight();
      const target = Math.max(0, contentH - viewportH);
      if (target <= 0 && nativeScrollYRef.current <= 0.5) return;
      if (!animated && Math.abs(target - nativeScrollYRef.current) <= 0.5) return;
      scrollFlashToOffset({ offset: target, animated, skipFirstItemOffset: true });
    },
    [getContentHeight, getViewportHeight, scrollFlashToOffset],
  );

  // Trim collapse slack strictly from below the viewport as the reader scrolls up.
  const trimTailSlack = useCallback((nativeY: number, baseContentH: number, viewportH: number) => {
    const current = tailSlackRef.current;
    if (current <= 0 || baseContentH <= 0 || viewportH <= 0) return;
    const visibleSlack = nativeY + viewportH - baseContentH;
    const next = visibleSlack < 0.5 ? 0 : Math.min(current, visibleSlack);
    if (current - next < 0.5 && next > 0) return;
    tailSlackRef.current = next;
    setTailSlack(next);
  }, []);

  const getRowLayout = useCallback(
    (rowId: string): RoomSendListRowLayout | undefined => {
      const list = flashListRef.current;
      if (!list) return undefined;
      const rows = chronDataRef.current;
      const chronIndex = rows.findIndex((row) => row.id === rowId);
      if (chronIndex < 0) return undefined;
      const layout = list.getLayout?.(chronIndex);
      if (!layout || !layout.isHeightMeasured) return undefined;
      const firstOffset = list.getFirstItemOffset?.() ?? 0;
      return {
        y: firstOffset + layout.y,
        height: layout.height,
      };
    },
    [],
  );

  useImperativeHandle(
    ref,
    () => ({
      scrollToOffset({ offset, animated = false }) {
        const list = flashListRef.current;
        if (!list) return;
        const maxOffset = Math.max(0, getContentHeight() - getViewportHeight());
        const target = Math.max(0, Math.min(offset, maxOffset));
        if (!animated && Math.abs(target - nativeScrollYRef.current) <= 0.5) return;
        scrollFlashToOffset({ offset: target, animated, skipFirstItemOffset: true });
      },
      scrollToIndex({ index, viewPosition = 0, animated = false }) {
        // Use a single synchronous cancellable scrollToOffset from FlashList's
        // layout estimate instead of FlashList's uncancellable 5-step async
        // scrollToIndex loop, so any reader drag/wheel/touch immediately wins.
        const list = flashListRef.current;
        const rows = chronDataRef.current;
        if (!list || rows.length === 0) return;
        const chronIndex = Math.max(0, Math.min(rows.length - 1, index));
        const contentH = getContentHeight();
        const viewportH = getViewportHeight();
        if (contentH <= 0 || viewportH <= 0) return;
        const maxOffset = Math.max(0, contentH - viewportH);
        const layout = list.getLayout?.(chronIndex);
        let target: number;
        if (layout) {
          const firstOffset = list.getFirstItemOffset?.() ?? 0;
          const clampedPosition = Math.max(0, Math.min(1, viewPosition));
          const raw = firstOffset + layout.y - (viewportH - layout.height) * clampedPosition;
          target = Math.max(0, Math.min(raw, maxOffset));
        } else {
          target =
            rows.length > 1
              ? Math.max(0, Math.min((chronIndex / (rows.length - 1)) * maxOffset, maxOffset))
              : 0;
        }
        scrollFlashToOffset({ offset: target, animated, skipFirstItemOffset: true });
      },
      scrollToEnd(params) {
        scrollToBottomSync(Boolean(params?.animated));
      },
      getRowLayout,
      isRowMeasured(rowId: string) {
        return getRowLayout(rowId) !== undefined;
      },
      getViewportHeight,
      getContentHeight,
    }),
    [getContentHeight, getRowLayout, getViewportHeight, scrollFlashToOffset, scrollToBottomSync],
  );

  const normalizeScrollEvent = useCallback(
    (
      event: ListScrollEvent,
      preservePinnedGrowth: boolean,
    ): { mapped: ListScrollEvent; layoutLag: boolean; rawTailDistance: number } => {
      const native = event.nativeEvent;
      const nativeY = native.contentOffset?.y ?? 0;
      const prevContentH = contentHeightRef.current;
      const contentH = native.contentSize?.height || prevContentH;
      if (Platform.OS === 'ios' && native.contentInset) bottomInset.current = native.contentInset.bottom;
      const viewportH = Math.max(0, (native.layoutMeasurement?.height || viewportHeightRef.current) - bottomInset.current);
      const insetChanged = insetAtLastScroll.current !== bottomInset.current;
      insetAtLastScroll.current = bottomInset.current;
      const prevNativeY = nativeScrollYRef.current;
      nativeScrollYRef.current = nativeY;
      if (native.contentSize?.height) contentHeightRef.current = native.contentSize.height;
      if (native.layoutMeasurement?.height) viewportHeightRef.current = native.layoutMeasurement.height;
      const maxOffset = Math.max(0, contentH - viewportH);
      const rawTailDistance = Math.max(0, maxOffset - nativeY);
      const contentChanged = Boolean(
        native.contentSize?.height &&
        prevContentH > 0 &&
        Math.abs(native.contentSize.height - prevContentH) > 0.5,
      );
      if (!preservePinnedGrowth || rawTailDistance <= 0.5) {
        mvcpShiftPendingRef.current = false;
      }
      // On a chronological list, cold-open settle, bottom content growth, or
      // IME inset frames increase maxOffset without the reader scrolling up.
      // Report that lag as metadata instead of falsely unpinning or issuing a
      // competing scroll command from onScroll.
      const layoutShiftActive = mvcpShiftPendingRef.current || contentChanged;
      const layoutLag =
        preservePinnedGrowth &&
        rawTailDistance > 0.5 &&
        !userGesturingRef.current &&
        (insetChanged || nativeY >= prevNativeY - 0.5 || layoutShiftActive) &&
        Boolean(callbacksRef.current.pinTailOnLayout?.());
      if (layoutLag && nativeY < prevNativeY - 0.5 && !contentChanged) {
        mvcpShiftPendingRef.current = false;
      }
      return {
        layoutLag,
        rawTailDistance,
        mapped: {
          ...event,
          nativeEvent: {
            ...native,
            contentOffset: {
              ...native.contentOffset,
              y: nativeY,
            },
            contentSize: native.contentSize ?? { width: 0, height: contentH },
            layoutMeasurement: { width: native.layoutMeasurement?.width ?? 0, height: viewportH },
          },
        } as ListScrollEvent,
      };
    },
    [],
  );

  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      viewportHeightRef.current = event.nativeEvent.layout.height;
      callbacksRef.current.onVisibleHeightChange?.(getViewportHeight());
      callbacksRef.current.onLayout?.(event);
    },
    [getViewportHeight],
  );

  const handleContentSizeChange = useCallback(
    (width: number, height: number) => {
      const prevHeight = contentHeightRef.current;
      contentHeightRef.current = height;
      if (height > 0 && Math.abs(height - prevHeight) > 0.5 && callbacksRef.current.pinTailOnLayout?.()) {
        mvcpShiftPendingRef.current = true;
      }
      callbacksRef.current.onContentSizeChange?.(width, height);
    },
    [],
  );

  const handleScroll = useCallback(
    (event: ListScrollEvent) => {
      const { mapped, layoutLag, rawTailDistance } = normalizeScrollEvent(event, true);
      const scrollY = mapped.nativeEvent.contentOffset.y;
      const guard = collapseRestoreGuardRef.current;
      let skipSlackTrim = false;
      if (guard !== null) {
        if (
          scrollY >= guard.restoreY - 1 ||
          userGesturingRef.current ||
          Date.now() > guard.expiresAt
        ) {
          collapseRestoreGuardRef.current = null;
        } else if (Math.abs(scrollY - guard.clampedY) <= 4) {
          // One-shot stale clamped scroll event queued from the shrink commit
          // before our synchronous pre-paint scrollToOffset(restoreY) landed.
          collapseRestoreGuardRef.current = null;
          skipSlackTrim = true;
          scrollFlashToOffset({ offset: guard.restoreY, animated: false, skipFirstItemOffset: true });
        } else {
          collapseRestoreGuardRef.current = null;
        }
      }
      if (!skipSlackTrim) {
        trimTailSlack(
          scrollY,
          getBaseContentHeight(),
          mapped.nativeEvent.layoutMeasurement.height,
        );
      }
      callbacksRef.current.onScroll?.(mapped, { layoutLag: layoutLag || skipSlackTrim });
      if (extraContentPadding) {
        if (keyboardPinThreshold !== undefined) {
          setReadingHistory(!layoutLag && !skipSlackTrim && rawTailDistance > keyboardPinThreshold);
        }
        publishVisible();
      }
    },
    [
      extraContentPadding,
      getBaseContentHeight,
      keyboardPinThreshold,
      normalizeScrollEvent,
      publishVisible,
      scrollFlashToOffset,
      trimTailSlack,
    ],
  );

  const cancelOpeningScroll = useCallback(() => {
    if (openingScrollGuard.cancel(flashListRef.current?.getNativeScrollRef?.())) {
      setInitialScrollCancelled(true);
    }
  }, [openingScrollGuard]);

  const handleScrollBeginDrag = useCallback((event: ListScrollEvent) => {
    userGesturingRef.current = true;
    mvcpShiftPendingRef.current = false;
    collapseRestoreGuardRef.current = null;
    cancelOpeningScroll();
    callbacksRef.current.onScrollBeginDrag?.(event);
  }, [cancelOpeningScroll]);

  const handleScrollEndDrag = useCallback(
    (event: ListScrollEvent) => {
      const velocity = event.nativeEvent.velocity?.y;
      if (velocity !== undefined && Math.abs(velocity) <= 0.01) {
        userGesturingRef.current = false;
      }
      const { mapped } = normalizeScrollEvent(event, false);
      callbacksRef.current.onScrollEndDrag?.(mapped);
    },
    [normalizeScrollEvent],
  );

  const handleMomentumScrollEnd = useCallback(
    (event: ListScrollEvent) => {
      userGesturingRef.current = false;
      const { mapped } = normalizeScrollEvent(event, false);
      callbacksRef.current.onMomentumScrollEnd?.(mapped);
    },
    [normalizeScrollEvent],
  );

  const handleWheel = useCallback((event: unknown) => {
    mvcpShiftPendingRef.current = false;
    collapseRestoreGuardRef.current = null;
    cancelOpeningScroll();
    callbacksRef.current.onWheel?.(event);
  }, [cancelOpeningScroll]);

  const handleTouchMove = useCallback((event: unknown) => {
    mvcpShiftPendingRef.current = false;
    collapseRestoreGuardRef.current = null;
    cancelOpeningScroll();
    callbacksRef.current.onTouchMove?.(event);
  }, [cancelOpeningScroll]);

  const handleStartReached = useCallback(() => {
    callbacksRef.current.onStartReached?.();
  }, []);

  const handleCommitLayoutEffect = useCallback(() => {
    const list = flashListRef.current;
    const rows = chronDataRef.current;
    const dims = list?.getChildContainerDimensions?.();
    const childHeight = dims?.height ?? 0;
    openingScrollGuard.attach(list?.getNativeScrollRef?.());
    if (rows.length > 0 && childHeight > 0) {
      openingScrollGuard.markFirstLayoutCommitted();
    }
    const prevChildHeight = committedChildHeightRef.current;
    const currentSignature = rowSignatureRef.current;
    const sameRows = currentSignature === committedRowSignatureRef.current && rows.length > 0;

    // Detect whether an already-measured row shrank in place (e.g. a pill
    // collapsing) rather than an unmeasured row finishing cold-open estimation.
    const hadMeasuredRows = measuredRowHeightsRef.current.size > 0;
    let measuredRowShrank = false;
    if (list && rows.length > 0) {
      for (let i = 0; i < rows.length; i += 1) {
        const layout = list.getLayout?.(i);
        if (!layout || !layout.isHeightMeasured) continue;
        const key = resolveKey(rows[i]!, i);
        const prevHeight = measuredRowHeightsRef.current.get(key);
        if (prevHeight !== undefined && layout.height < prevHeight - 0.5) {
          measuredRowShrank = true;
        }
        measuredRowHeightsRef.current.set(key, layout.height);
      }
    }

    let absorbedShrink = false;
    const baseContentHeight = getBaseContentHeight();
    if (sameRows && prevChildHeight > 0 && childHeight > 0) {
      const delta = childHeight - prevChildHeight;
      if (delta < -0.5 && (measuredRowShrank || !hadMeasuredRows)) {
        const viewportH = getViewportHeight();
        const scrollY = nativeScrollYRef.current;
        const neededSlack =
          scrollY <= 0.5 || viewportH <= 0
            ? 0
            : Math.max(0, scrollY + viewportH - baseContentHeight);
        if (neededSlack > tailSlackRef.current + 0.5) {
          tailSlackRef.current = neededSlack;
          pendingCollapseRestoreYRef.current = scrollY;
          collapseRestoreGuardRef.current = {
            restoreY: scrollY,
            clampedY: Math.max(0, baseContentHeight - viewportH),
            expiresAt: Date.now() + 150,
          };
          setTailSlack(neededSlack);
          absorbedShrink = true;
        }
      } else if (delta > 0.5 && tailSlackRef.current > 0) {
        // Expanding a row consumes active collapse slack before pushing the tail.
        const remainingSlack = tailSlackRef.current - delta;
        const nextSlack = remainingSlack < 0.5 ? 0 : remainingSlack;
        if (nextSlack !== tailSlackRef.current) {
          tailSlackRef.current = nextSlack;
          setTailSlack(nextSlack);
        }
      }
    }

    committedChildHeightRef.current = childHeight;
    committedRowSignatureRef.current = currentSignature;

    callbacksRef.current.onLayoutCommitted?.();

    const contentHeight = getContentHeight();
    const changed = Math.abs(committedContentHeightRef.current - contentHeight) > 0.5;
    committedContentHeightRef.current = contentHeight;
    if (
      !absorbedShrink &&
      (!extraContentPadding || changed) &&
      callbacksRef.current.pinTailOnLayout?.()
    ) {
      if (changed) mvcpShiftPendingRef.current = true;
      scrollToBottomSync(false);
    }
  }, [
    extraContentPadding,
    getBaseContentHeight,
    getContentHeight,
    getViewportHeight,
    openingScrollGuard,
    resolveKey,
    scrollToBottomSync,
  ]);

  const handleViewableItemsChanged = useCallback(
    (info: {
      viewableItems: ViewToken<ChatDisplayMessage>[];
      changed: ViewToken<ChatDisplayMessage>[];
    }) => {
      if (extraContentPadding) {
        candidates.current = info.viewableItems;
        publishVisible();
      } else {
        callbacksRef.current.onViewableItemsChanged?.(info);
      }
    },
    [extraContentPadding, publishVisible],
  );

  const getItemType = useCallback(
    (item: ChatDisplayMessage, index: number): TranscriptItemType => {
      const key = resolveKey(item, index);
      const cached = itemTypesByKeyRef.current.get(key);
      if (cached) return cached;
      const type = transcriptItemType(item);
      itemTypesByKeyRef.current.set(key, type);
      return type;
    },
    [resolveKey],
  );

  const flashRenderItem = useCallback<NonNullable<FlashListProps<ChatDisplayMessage>['renderItem']>>(
    ({ item, index }) => {
      if (!renderItem) return null;
      return renderItem({ item, index, separators });
    },
    [renderItem],
  );

  const handleFooterLayout = useCallback(
    (event: { nativeEvent: { layout: { height: number } } }) => {
      footerHeightRef.current = event.nativeEvent.layout.height;
    },
    [],
  );

  const visualTailFooter = useMemo(() => {
    const content = renderSlot(ListFooterComponent);
    if (!content && tailSlack === 0) {
      footerHeightRef.current = 0;
      return null;
    }
    return (
      <YStack>
        {content ? <YStack onLayout={handleFooterLayout}>{content}</YStack> : null}
        {tailSlack > 0 ? <YStack height={tailSlack} testID="transcript-collapse-slack" /> : null}
      </YStack>
    );
  }, [ListFooterComponent, handleFooterLayout, tailSlack]);

  const nativeChrome = Platform.OS === 'android' && hasAndroidChatChrome && !!extraContentPadding;
  const hasInitialTarget =
    initialScrollTargetIndex != null &&
    initialScrollTargetIndex >= 0 &&
    initialScrollTargetIndex < chronologicalData.length;
  const initialScrollIndex = initialScrollCancelled
    ? undefined
    : hasInitialTarget
      ? initialScrollTargetIndex
      : openingLandingPending || (pinTailOnLayout && !pinTailOnLayout())
        ? undefined
        : initialTailIndexRef.current;
  const initialScrollIndexParams =
    !initialScrollCancelled && !hasInitialTarget && initialScrollIndex !== undefined
      ? INITIAL_TAIL_SCROLL_PARAMS
      : undefined;
  if (initialScrollIndex !== undefined) openingScrollGuard.arm();
  useLayoutEffect(() => {
    if (initialScrollIndex !== undefined) {
      openingScrollGuard.attach(flashListRef.current?.getNativeScrollRef?.());
    }
  }, [initialScrollIndex, openingScrollGuard]);

  return (
    <ContainedList
      list={FlashList<ChatDisplayMessage>}
      container={container}
      {...props}
      {...(Platform.OS !== 'web' && {
        renderScrollComponent: KeyboardChatScrollView,
        ...(Platform.OS === 'android' && { ScrollViewComponent: AndroidChatScrollView, chromePadding: extraContentPadding }),
        ...(Platform.OS === 'ios' && extraContentPadding && {
          ScrollViewComponent: IOSChatScrollView, chromePadding: extraContentPadding, keyboardOffset, readingHistory,
        }),
        keyboardLiftBehavior: readingHistory ? 'never' : 'whenAtEnd',
        inverted: false,
        offset: keyboardOffset,
        extraContentPadding,
        ...(nativeChrome ? {
          freeze: true,
          chromePinThreshold: keyboardPinThreshold,
          onNativeChromeInset: onContentInsetChange,
        } : { onContentInsetChange }),
      })}
      ref={flashListRef}
      data={chronologicalData}
      keyExtractor={resolveKey}
      getItemType={getItemType}
      renderItem={flashRenderItem}
      initialScrollIndex={initialScrollIndex}
      initialScrollIndexParams={initialScrollIndexParams}
      maintainVisibleContentPosition={MVCP_CONFIG}
      ListHeaderComponent={ListHeaderComponent}
      ListFooterComponent={visualTailFooter}
      ListEmptyComponent={chronologicalData.length === 0 ? ListEmptyComponent : null}
      onStartReached={handleStartReached}
      onStartReachedThreshold={onStartReachedThreshold}
      onCommitLayoutEffect={handleCommitLayoutEffect}
      onLayout={handleLayout}
      onContentSizeChange={handleContentSizeChange}
      onScroll={handleScroll}
      onScrollBeginDrag={handleScrollBeginDrag}
      onScrollEndDrag={handleScrollEndDrag}
      onMomentumScrollEnd={handleMomentumScrollEnd}
      onViewableItemsChanged={handleViewableItemsChanged}
      {...(Platform.OS === 'web' || onWheel ? { onWheel: handleWheel } : null)}
      {...(Platform.OS === 'web' || onTouchMove ? { onTouchMove: handleTouchMove } : null)}
    />
  );
});
